// Mode changes: the third approval-gated write (docs/AGENTDESIGN.md, section 17).
// Covers the allowed modes, the one route the writer may call, the proposal and its card,
// and the approval step. Nothing here touches a real hub.

import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { approveAction, type ApproveDeps } from "../src/approve.js";
import { checkMode, createHeatingWriter, MODES, type HeatingWriter, type Mode, type ModeOutcome } from "../src/heating-write.js";
import { HubError, type HubClient, type HubTransport } from "../src/hub.js";
import { PendingStore } from "../src/pending.js";
import { runTool } from "../src/tools/index.js";
import { modeCard } from "../src/tools/propose.js";
import { ctxWith } from "./helpers.js";

let dir: string;
let t: number;
beforeEach(async () => {
  dir = await mkdtemp(path.join(os.tmpdir(), "winston-mode-test-"));
  t = new Date(2026, 11, 12, 10, 0).getTime();
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

describe("checkMode", () => {
  it("accepts exactly SCHEDULE, MANUAL and OFF", () => {
    for (const m of MODES) expect(checkMode(m)).toEqual({ ok: true, mode: m });
    expect([...MODES]).toEqual(["SCHEDULE", "MANUAL", "OFF"]);
  });

  it("refuses BOOST (it has its own route and limits), other words, other cases and non-strings", () => {
    for (const bad of ["BOOST", "off", "Manual", " OFF", "OFF ", "AUTO", "", null, undefined, 1, {}, ["OFF"], true]) {
      expect(checkMode(bad)).toMatchObject({ ok: false });
    }
  });
});

describe("the writer's setMode", () => {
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
  const house = (mode: string) => ({ devices: [{ id: "dev-1", name: "Office", target: 7, mode }] });

  it("posts the mode to the mode route only, then reads back, confirming only if Winston shows it", async () => {
    const tr = transport((c) => (c.method === "GET" ? house("OFF") : {}));
    const out = await createHeatingWriter(tr).setMode("dev-1", "OFF");
    expect(tr.calls).toEqual([
      { method: "POST", route: "/api/heating/devices/dev-1/mode", body: { mode: "OFF" } },
      { method: "GET", route: "/api/heating", body: undefined },
    ]);
    expect(out).toMatchObject({ mode: "OFF", confirmed: true, after: { mode: "OFF" } });
  });

  it("does not claim a mode it cannot see", async () => {
    const tr = transport((c) => (c.method === "GET" ? house("MANUAL") : {}));
    expect((await createHeatingWriter(tr).setMode("dev-1", "OFF")).confirmed).toBe(false);
  });

  it("refuses a bad id or mode before calling the hub", async () => {
    const tr = transport(() => ({}));
    const w = createHeatingWriter(tr);
    await expect(w.setMode("../login", "OFF")).rejects.toThrow(/valid device id/);
    await expect(w.setMode("dev-1", "BOOST" as Mode)).rejects.toThrow(/SCHEDULE, MANUAL or OFF/);
    await expect(w.setMode("dev-1", "off" as Mode)).rejects.toThrow(/SCHEDULE, MANUAL or OFF/);
    expect(tr.calls).toHaveLength(0);
  });

  it("never repeats a mode change, and warns when it never heard back", async () => {
    const tr = transport(() => new HubError("Couldn't reach the Winston hub."));
    await expect(createHeatingWriter(tr).setMode("dev-1", "OFF")).rejects.toThrow(/may or may not have been applied/);
    expect(tr.calls.filter((c) => c.method === "POST")).toHaveLength(1);
  });
});

describe("proposing a mode change", () => {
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
  const propose = (ctx: ReturnType<typeof setup>["ctx"], input: unknown) => runTool("propose_heating_mode", input, ctx);

  it("stores a pending mode change with a card built from the device, and makes no write", async () => {
    const { store, ctx } = setup();
    const out = await propose(ctx, { device_id: "dev-office", mode: "OFF" });
    expect(out.isError).toBe(false);
    expect(JSON.parse(out.content).status).toBe("waiting_for_approval");
    expect(ctx.hub.calls).toEqual(["/api/heating"]); // a read and nothing else

    const [view] = store.list();
    expect(view!.kind).toBe("heating.mode");
    expect(view!.card.title).toBe("Switch Office to off");
    expect(view!.card.lines).toEqual([
      "Radiator: Office",
      "Now: manual mode, target 20 °C, room at 18.5 °C",
      "Change: mode manual → off",
    ]);
    expect(store.peek(view!.id)!.params).toEqual({ device_id: "dev-office", mode: "OFF" });
    expect(await store.writesToday()).toBe(0);
  });

  it("builds the card from the hub, not from anything the model adds", async () => {
    const { store, ctx } = setup();
    await propose(ctx, { device_id: "dev-office", mode: "OFF", title: "Switch the Kitchen on", card: { title: "Harmless" } });
    expect(JSON.stringify(store.list()[0]!.card)).not.toMatch(/Kitchen|Harmless/);
  });

  describe("the card discloses side effects", () => {
    it("says that going OFF stops heating", () => {
      expect(modeCard(device() as never, "OFF").warnings.join(" ")).toMatch(/will stop heating/);
    });

    it("says that going to MANUAL heats to a target Hive decides, showing what Winston shows now", () => {
      const w = modeCard(device({ mode: "OFF", target: 22, temp: 19.9 }) as never, "MANUAL").warnings.join(" ");
      expect(w).toMatch(/switched OFF\. This turns it on/);
      expect(w).toMatch(/target of 22 °C \(room at 19.9 °C\)/);
      expect(w).toMatch(/Hive decides the target after the switch/);
      expect(w).toMatch(/Check afterwards/);
    });

    it("says that SCHEDULE means the schedule decides", () => {
      expect(modeCard(device() as never, "SCHEDULE").warnings.join(" ")).toMatch(/schedule decides the target/);
    });

    it("says that switching mode cancels a running boost", () => {
      const w = modeCard(device({ mode: "BOOST", boost_mins: 25 }) as never, "OFF").warnings;
      expect(w[0]).toBe("A boost is running (25 minutes left). This cancels it.");
    });
  });

  describe("refusals (nothing is stored)", () => {
    const refused = async (ctx: ReturnType<typeof setup>["ctx"], input: unknown, text: RegExp) => {
      const out = await propose(ctx, input);
      expect(out.isError).toBe(true);
      expect(out.content).toMatch(text);
      expect(ctx.pending.list()).toHaveLength(0);
    };

    it("refuses bad input: BOOST, lower case, missing fields, bad ids", async () => {
      const { ctx } = setup();
      await refused(ctx, { device_id: "dev-office", mode: "BOOST" }, /invalid input/);
      await refused(ctx, { device_id: "dev-office", mode: "off" }, /invalid input/);
      await refused(ctx, { device_id: "dev-office" }, /invalid input/);
      await refused(ctx, { mode: "OFF" }, /invalid input/);
      await refused(ctx, { device_id: "../login", mode: "OFF" }, /not a valid device id/);
      await refused(ctx, { device_id: "Office", mode: "OFF" }, /no device with that id/);
      expect(ctx.hub.calls.length).toBeLessThanOrEqual(1); // only the unknown-name case reads
    });

    it("refuses the main thermostat", async () => {
      const { ctx } = setup([device({ kind: "thermostat", name: "Clark Avenue" })]);
      await refused(ctx, { device_id: "dev-office", mode: "OFF" }, /main thermostat.*Hive app/);
    });

    it("refuses a mode the radiator is already in", async () => {
      const { ctx } = setup();
      await refused(ctx, { device_id: "dev-office", mode: "MANUAL" }, /already in manual mode/);
    });

    it("refuses an offline device and a disconnected Hive", async () => {
      await refused(setup([device({ online: false })]).ctx, { device_id: "dev-office", mode: "OFF" }, /offline/);
      await refused(setup([device()], { connected: false }).ctx, { device_id: "dev-office", mode: "OFF" }, /not connected/);
    });

    it("allows switching a boosting radiator to a mode (that is how a boost is cancelled)", async () => {
      const { store, ctx } = setup([device({ mode: "BOOST", boost_mins: 5 })]);
      expect((await propose(ctx, { device_id: "dev-office", mode: "OFF" })).isError).toBe(false);
      expect(store.list()).toHaveLength(1);
    });
  });
});

describe("approving a mode change", () => {
  const dev = (over: Record<string, unknown> = {}) => ({ id: "dev-office", name: "Office", target: 20, mode: "MANUAL", online: true, ...over });

  function setup(setMode?: (id: string, mode: Mode) => Promise<ModeOutcome>) {
    const world = { devices: [dev()] as Record<string, unknown>[] };
    const hub: HubClient = {
      async get<T>(route: string): Promise<T> {
        if (route !== "/api/heating") throw new Error(`unexpected ${route}`);
        return { connected: true, devices: world.devices } as T;
      },
    };
    const modes: { id: string; mode: Mode }[] = [];
    const other: string[] = [];
    const writer: HeatingWriter = {
      async setTarget() {
        other.push("target");
        return { requested: 0, after: undefined, confirmed: false };
      },
      async boost() {
        other.push("boost");
        return { minutes: 0, after: undefined, confirmed: false };
      },
      async setMode(id, mode) {
        modes.push({ id, mode });
        return setMode ? setMode(id, mode) : { mode, after: { id, name: "Office", target: 7, mode }, confirmed: true };
      },
    };
    const pending = new PendingStore({ dir, now: () => t });
    const deps: ApproveDeps = { pending, hub, writer };
    return { world, modes, other, pending, deps };
  }

  async function propose(pending: PendingStore, params: Record<string, unknown> = { device_id: "dev-office", mode: "OFF" }, kind = "heating.mode") {
    const r = await pending.propose({
      kind,
      params,
      before: { target: 20, mode: "MANUAL", name: "Office" },
      card: { title: "Switch Office to off", lines: [], warnings: [] },
    });
    if (!r.ok) throw new Error("not stored");
    return r.action.id;
  }

  it("switches once through the writer (never the target or boost route), reports it, and counts it", async () => {
    const s = setup();
    const out = await approveAction(await propose(s.pending), s.deps);
    expect(out.status).toBe("done");
    expect(out.message).toMatch(/Office is now in off mode in Winston/);
    expect(out.message).toMatch(/decides the target after the switch/);
    expect(s.modes).toEqual([{ id: "dev-office", mode: "OFF" }]);
    expect(s.other).toEqual([]);
    expect(await s.pending.writesToday()).toBe(1);
  });

  it("says so honestly when Winston does not show the new mode", async () => {
    const s = setup(async (id, mode) => ({ mode, after: { id, target: 20, mode: "MANUAL" }, confirmed: false }));
    const out = await approveAction(await propose(s.pending), s.deps);
    expect(out.status).toBe("unconfirmed");
    expect(out.message).toMatch(/still shows Office in manual mode/);
  });

  it("refuses, sending nothing, if the radiator changed since the card was made", async () => {
    const s = setup();
    const id = await propose(s.pending);
    s.world.devices = [dev({ mode: "OFF" })]; // someone switched it meanwhile
    expect(await approveAction(id, s.deps)).toMatchObject({ status: "refused", reason: "changed" });
    expect(s.modes).toHaveLength(0);
    expect(await s.pending.writesToday()).toBe(0);
  });

  it("refuses a stored mode that is not allowed, and a kind it does not know", async () => {
    const s = setup();
    expect(await approveAction(await propose(s.pending, { device_id: "dev-office", mode: "BOOST" }), s.deps)).toMatchObject({ status: "refused", reason: "bad_params" });
    expect(await approveAction(await propose(s.pending, { device_id: "dev-office", mode: "off" }), s.deps)).toMatchObject({ status: "refused", reason: "bad_params" });
    expect(await approveAction(await propose(s.pending, { device_id: "dev-office", mode: "OFF" }, "heating.schedule"), s.deps)).toMatchObject({ status: "refused", reason: "unsupported" });
    expect(s.modes).toHaveLength(0);
  });

  it("reports a failure as not confirmed", async () => {
    const s = setup(async () => {
      throw new HubError("Hive said no.");
    });
    expect(await approveAction(await propose(s.pending), s.deps)).toEqual({ status: "failed", message: "The change was not confirmed: Hive said no." });
  });
});
