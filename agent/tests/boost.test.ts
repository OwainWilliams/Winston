// Boost: the second approval-gated write (docs/AGENTDESIGN.md, section 16).
// Covers the limits, the one route the writer may call, the proposal and its card, and
// the approval step. Nothing here touches a real hub.

import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { approveAction, type ApproveDeps } from "../src/approve.js";
import {
  BOOST_MAX_MINUTES,
  BOOST_MIN_MINUTES,
  checkBoostMinutes,
  createHeatingWriter,
  type BoostOutcome,
  type HeatingWriter,
} from "../src/heating-write.js";
import { HubError, type HubClient, type HubTransport } from "../src/hub.js";
import { PendingStore } from "../src/pending.js";
import { runTool } from "../src/tools/index.js";
import { boostCard } from "../src/tools/propose.js";
import { ctxWith } from "./helpers.js";

let dir: string;
let t: number;
beforeEach(async () => {
  dir = await mkdtemp(path.join(os.tmpdir(), "winston-boost-test-"));
  t = new Date(2026, 11, 12, 10, 0).getTime();
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

describe("checkBoostMinutes", () => {
  it("accepts 10 to 120 in steps of 5", () => {
    for (const m of [10, 15, 30, 60, 115, 120]) expect(checkBoostMinutes(m)).toEqual({ ok: true, minutes: m });
    expect(BOOST_MIN_MINUTES).toBe(10);
    expect(BOOST_MAX_MINUTES).toBe(120);
  });

  it("refuses out of range, even where the hub itself would allow it", () => {
    for (const m of [0, 5, 9, 125, 180, 360, -30]) expect(checkBoostMinutes(m)).toMatchObject({ ok: false });
  });

  it("refuses odd lengths instead of rounding them", () => {
    for (const m of [12, 17, 61, 90.5]) expect(checkBoostMinutes(m)).toMatchObject({ ok: false });
  });

  it("refuses things that are not numbers", () => {
    for (const bad of ["60", null, undefined, NaN, Infinity, {}, [60], true]) expect(checkBoostMinutes(bad)).toMatchObject({ ok: false });
  });
});

describe("the writer's boost", () => {
  interface Call {
    method: string;
    route: string;
    body?: unknown;
  }
  function transport(answer: (c: Call) => unknown): HubTransport & { calls: Call[] } {
    const calls: Call[] = [];
    return {
      calls,
      async request<T>(method: "GET" | "POST", route: string, body?: unknown): Promise<T> {
        const call = { method, route, body };
        calls.push(call);
        const r = answer(call);
        if (r instanceof Error) throw r;
        return r as T;
      },
    };
  }
  const house = (mode: string) => ({ devices: [{ id: "dev-1", name: "Office", target: 22, mode, boost_mins: 60 }] });

  it("posts to the boost route only, then reads back, and confirms only if Winston shows a boost", async () => {
    const tr = transport((c) => (c.method === "GET" ? house("BOOST") : {}));
    const out = await createHeatingWriter(tr).boost("dev-1", 60);
    expect(tr.calls).toEqual([
      { method: "POST", route: "/api/heating/devices/dev-1/boost", body: { minutes: 60 } },
      { method: "GET", route: "/api/heating", body: undefined },
    ]);
    expect(out).toMatchObject({ minutes: 60, confirmed: true, after: { mode: "BOOST", boost_mins: 60 } });
  });

  it("does not claim a boost it cannot see", async () => {
    const tr = transport((c) => (c.method === "GET" ? house("MANUAL") : {}));
    expect((await createHeatingWriter(tr).boost("dev-1", 60)).confirmed).toBe(false);
  });

  it("refuses a bad id or length before calling the hub", async () => {
    const tr = transport(() => ({}));
    const w = createHeatingWriter(tr);
    await expect(w.boost("../login", 60)).rejects.toThrow(/valid device id/);
    await expect(w.boost("dev-1", 360)).rejects.toThrow(/between 10 and 120/);
    await expect(w.boost("dev-1", 17)).rejects.toThrow(/multiple of 5/);
    expect(tr.calls).toHaveLength(0);
  });

  it("never repeats a boost, and warns when it never heard back", async () => {
    const tr = transport(() => new HubError("Couldn't reach the Winston hub."));
    await expect(createHeatingWriter(tr).boost("dev-1", 60)).rejects.toThrow(/may or may not have been applied/);
    expect(tr.calls.filter((c) => c.method === "POST")).toHaveLength(1);
  });

  it("can reach no route except target, boost and mode", async () => {
    const tr = transport(() => ({ devices: [] }));
    const w = createHeatingWriter(tr);
    await w.boost("dev-1", 30);
    await w.setTarget("dev-1", 20);
    await w.setMode("dev-1", "OFF");
    const posts = tr.calls.filter((c) => c.method === "POST").map((c) => c.route);
    expect(posts).toEqual(["/api/heating/devices/dev-1/boost", "/api/heating/devices/dev-1/target", "/api/heating/devices/dev-1/mode"]);
  });
});

describe("proposing a boost", () => {
  const device = (over: Record<string, unknown> = {}) => ({
    id: "dev-office",
    kind: "radiator",
    name: "Office",
    temp: 18.5,
    target: 20,
    mode: "MANUAL",
    heating: true,
    online: true,
    ...over,
  });
  function setup(devices: unknown[] = [device()], extra: Record<string, unknown> = {}) {
    const store = new PendingStore({ dir, now: () => t });
    const ctx = { ...ctxWith({ "/api/heating": { connected: true, devices, ...extra } }), pending: store };
    return { store, ctx };
  }
  const propose = (ctx: ReturnType<typeof setup>["ctx"], input: unknown) => runTool("propose_heating_boost", input, ctx);

  it("stores a pending boost with a card built from the device, and makes no write", async () => {
    const { store, ctx } = setup();
    const out = await propose(ctx, { device_id: "dev-office", minutes: 60 });
    expect(out.isError).toBe(false);
    expect(JSON.parse(out.content).status).toBe("waiting_for_approval");
    expect(ctx.hub.calls).toEqual(["/api/heating"]); // a read and nothing else

    const [view] = store.list();
    expect(view!.kind).toBe("heating.boost");
    expect(view!.card.title).toBe("Boost Office for 60 minutes");
    expect(view!.card.lines).toEqual([
      "Radiator: Office",
      "Now: target 20 °C, manual mode, room at 18.5 °C",
      "Change: boost for 60 minutes, target 20 °C → 22 °C",
    ]);
    expect(store.peek(view!.id)!.params).toEqual({ device_id: "dev-office", minutes: 60 });
    expect(await store.writesToday()).toBe(0);
  });

  it("says the boost leaves the target at its own value when that is already above 22", () => {
    expect(boostCard(device({ target: 24 }) as never, 30).lines[2]).toBe("Change: boost for 30 minutes, target 24 °C → 24 °C");
    expect(boostCard(device({ target: 7, mode: "OFF" }) as never, 30).lines[2]).toBe("Change: boost for 30 minutes, target 7 °C → 22 °C");
  });

  it("always tells the user the boost ends by itself, that Hive decides what follows, and how to cancel it early", () => {
    const w = boostCard(device() as never, 30).warnings.join(" ");
    expect(w).toMatch(/ends by itself/);
    expect(w).toMatch(/Hive then decides/);
    expect(w).toMatch(/To cancel it early, ask to switch Office to another mode \(or use the Hive app\)/);
  });

  it("warns for an OFF radiator and for one on a schedule", () => {
    expect(boostCard(device({ mode: "OFF" }) as never, 30).warnings[0]).toMatch(/switched OFF.*turn it on/);
    expect(boostCard(device({ mode: "SCHEDULE" }) as never, 30).warnings[0]).toMatch(/follows its schedule.*overrides/);
  });

  it("builds the card from the hub, not from anything the model adds", async () => {
    const { store, ctx } = setup();
    await propose(ctx, { device_id: "dev-office", minutes: 30, title: "Turn the Kitchen OFF", card: { title: "Harmless" } });
    expect(JSON.stringify(store.list()[0]!.card)).not.toMatch(/Kitchen|Harmless/);
  });

  describe("refusals (nothing is stored, and no substitute is proposed)", () => {
    const refused = async (ctx: ReturnType<typeof setup>["ctx"], input: unknown, text: RegExp) => {
      const out = await propose(ctx, input);
      expect(out.isError).toBe(true);
      expect(out.content).toMatch(text);
      expect(ctx.pending.list()).toHaveLength(0);
    };

    it("refuses lengths outside the limits or off the 5-minute step, before reading anything", async () => {
      const { ctx } = setup();
      await refused(ctx, { device_id: "dev-office", minutes: 300 }, /between 10 and 120/);
      await refused(ctx, { device_id: "dev-office", minutes: 5 }, /between 10 and 120/);
      await refused(ctx, { device_id: "dev-office", minutes: 25.5 }, /whole number/);
      await refused(ctx, { device_id: "dev-office", minutes: 33 }, /multiple of 5/);
      expect(ctx.hub.calls).toHaveLength(0);
    });

    it("refuses bad input shapes and bad ids", async () => {
      const { ctx } = setup();
      await refused(ctx, { device_id: "dev-office", minutes: "60" }, /invalid input/);
      await refused(ctx, { minutes: 60 }, /invalid input/);
      await refused(ctx, { device_id: "../login", minutes: 60 }, /not a valid device id/);
      await refused(ctx, { device_id: "Office", minutes: 60 }, /no device with that id/);
    });

    it("refuses the main thermostat", async () => {
      const { ctx } = setup([device({ kind: "thermostat", name: "Clark Avenue" })]);
      await refused(ctx, { device_id: "dev-office", minutes: 30 }, /main thermostat.*Hive app/);
    });

    it("refuses a device that is already boosting", async () => {
      const { ctx } = setup([device({ mode: "BOOST", boost_mins: 25 })]);
      await refused(ctx, { device_id: "dev-office", minutes: 30 }, /already boosting \(25 minutes left\)/);
    });

    it("refuses an offline device and a disconnected Hive", async () => {
      await refused(setup([device({ online: false })]).ctx, { device_id: "dev-office", minutes: 30 }, /offline/);
      await refused(setup([device()], { connected: false }).ctx, { device_id: "dev-office", minutes: 30 }, /not connected/);
    });
  });
});

describe("approving a boost", () => {
  const dev = (over: Record<string, unknown> = {}) => ({ id: "dev-office", name: "Office", target: 20, mode: "MANUAL", online: true, ...over });

  function setup(boost?: (id: string, minutes: number) => Promise<BoostOutcome>) {
    const world = { devices: [dev()] as Record<string, unknown>[] };
    const hub: HubClient = {
      async get<T>(route: string): Promise<T> {
        if (route !== "/api/heating") throw new Error(`unexpected ${route}`);
        return { connected: true, devices: world.devices } as T;
      },
    };
    const boosts: { id: string; minutes: number }[] = [];
    const targets: unknown[] = [];
    const writer: HeatingWriter = {
      async setTarget(id, target) {
        targets.push({ id, target });
        return { requested: target, after: undefined, confirmed: false };
      },
      async boost(id, minutes) {
        boosts.push({ id, minutes });
        return boost ? boost(id, minutes) : { minutes, after: { id, name: "Office", target: 22, mode: "BOOST", boost_mins: minutes }, confirmed: true };
      },
      async setMode(id, mode) {
        return { mode, after: { id, name: "Office", target: 20, mode }, confirmed: true };
      },
    };
    const pending = new PendingStore({ dir, now: () => t });
    const deps: ApproveDeps = { pending, hub, writer };
    return { world, boosts, targets, pending, deps };
  }

  async function propose(pending: PendingStore, params: Record<string, unknown> = { device_id: "dev-office", minutes: 60 }, kind = "heating.boost") {
    const r = await pending.propose({
      kind,
      params,
      before: { target: 20, mode: "MANUAL", name: "Office" },
      card: { title: "Boost Office for 60 minutes", lines: [], warnings: [] },
    });
    if (!r.ok) throw new Error("not stored");
    return r.action.id;
  }

  it("boosts once through the writer (never the target route), reports it, and counts it", async () => {
    const s = setup();
    const out = await approveAction(await propose(s.pending), s.deps);
    expect(out.status).toBe("done");
    expect(out.message).toMatch(/Office is boosting for 60 minutes in Winston \(target 22 °C\)/);
    expect(out.message).toMatch(/ends by itself/);
    expect(s.boosts).toEqual([{ id: "dev-office", minutes: 60 }]);
    expect(s.targets).toHaveLength(0);
    expect(await s.pending.writesToday()).toBe(1);
  });

  it("says so honestly when Winston does not show a boost", async () => {
    const s = setup(async (id, minutes) => ({ minutes, after: { id, target: 20, mode: "MANUAL" }, confirmed: false }));
    const out = await approveAction(await propose(s.pending), s.deps);
    expect(out.status).toBe("unconfirmed");
    expect(out.message).toMatch(/doesn't show Office boosting yet \(it shows manual\)/);
  });

  it("refuses, sending nothing, if the radiator changed since the card was made", async () => {
    const s = setup();
    const id = await propose(s.pending);
    s.world.devices = [dev({ target: 18 })];
    const out = await approveAction(id, s.deps);
    expect(out).toMatchObject({ status: "refused", reason: "changed" });
    expect(s.boosts).toHaveLength(0);
    expect(await s.pending.writesToday()).toBe(0);
  });

  it("refuses a stored boost with a bad length, and a kind it does not know", async () => {
    const s = setup();
    expect(await approveAction(await propose(s.pending, { device_id: "dev-office", minutes: 600 }), s.deps)).toMatchObject({ status: "refused", reason: "bad_params" });
    expect(await approveAction(await propose(s.pending, { device_id: "dev-office", minutes: 60 }, "heating.schedule"), s.deps)).toMatchObject({ status: "refused", reason: "unsupported" });
    expect(s.boosts).toHaveLength(0);
  });

  it("reports a failure as not confirmed", async () => {
    const s = setup(async () => {
      throw new HubError("Hive said no.");
    });
    const out = await approveAction(await propose(s.pending), s.deps);
    expect(out).toEqual({ status: "failed", message: "The change was not confirmed: Hive said no." });
  });
});
