import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { approveAction, rejectAction, type ApproveDeps } from "../src/approve.js";
import type { BoostOutcome, HeatingWriter, WriteOutcome } from "../src/heating-write.js";
import { HubError, type HubClient } from "../src/hub.js";
import type { Logger } from "../src/log.js";
import { PendingStore } from "../src/pending.js";

let dir: string;
let t: number;
beforeEach(async () => {
  dir = await mkdtemp(path.join(os.tmpdir(), "winston-approve-test-"));
  t = new Date(2026, 11, 12, 10, 0).getTime();
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

const dev = (over: Record<string, unknown> = {}) => ({ id: "dev-office", name: "Office", target: 20, mode: "MANUAL", online: true, ...over });

interface World {
  devices: Record<string, unknown>[];
  connected: boolean;
  failRead: boolean;
}

function setup(
  opts: {
    cap?: number;
    write?: (id: string, target: number) => Promise<WriteOutcome>;
    boost?: (id: string, minutes: number) => Promise<BoostOutcome>;
  } = {},
) {
  const world: World = { devices: [dev()], connected: true, failRead: false };
  const hub: HubClient = {
    async get<T>(route: string): Promise<T> {
      if (route !== "/api/heating") throw new Error(`unexpected ${route}`);
      if (world.failRead) throw new HubError("Couldn't reach the Winston hub. Is Winston running?");
      return { connected: world.connected, devices: world.devices } as T;
    },
  };
  const writes: { id: string; target: number }[] = [];
  const boosts: { id: string; minutes: number }[] = [];
  const writer: HeatingWriter = {
    async setTarget(id, target) {
      writes.push({ id, target });
      if (opts.write) return opts.write(id, target);
      return { requested: target, after: { id, name: "Office", target, mode: "MANUAL" }, confirmed: true };
    },
    async boost(id, minutes) {
      boosts.push({ id, minutes });
      if (opts.boost) return opts.boost(id, minutes);
      return { minutes, after: { id, name: "Office", target: 22, mode: "BOOST", boost_mins: minutes }, confirmed: true };
    },
    async setMode(id, mode) {
      return { mode, after: { id, name: "Office", target: 20, mode }, confirmed: true };
    },
  };
  const events: { event: string; data?: Record<string, unknown> }[] = [];
  const log: Logger = { async log(event, data) { events.push({ event, data }); } };
  const pending = new PendingStore({ dir, now: () => t, dailyCap: opts.cap, log });
  const deps: ApproveDeps = { pending, hub, writer, log };
  return { world, writes, boosts, events, pending, deps };
}

async function propose(pending: PendingStore, over: Record<string, unknown> = {}, kind = "heating.target") {
  const r = await pending.propose({
    kind,
    params: { device_id: "dev-office", target: 22, ...over },
    before: { target: 20, mode: "MANUAL", name: "Office" },
    card: { title: "Set Office to 22 °C", lines: [], warnings: [] },
  });
  if (!r.ok) throw new Error("not stored");
  return r.action.id;
}

describe("a normal approval", () => {
  it("writes once through the writer, reports the real result, and counts it", async () => {
    const s = setup();
    const id = await propose(s.pending);
    const out = await approveAction(id, s.deps);
    expect(out).toEqual({ status: "done", message: "Sent: Office is now set to 22 °C in Winston. Hive can take a minute to show it on the radiator and in the Hive app." });
    expect(s.writes).toEqual([{ id: "dev-office", target: 22 }]);
    expect(await s.pending.writesToday()).toBe(1);
    expect(s.pending.list()).toHaveLength(0);
    expect(s.events.map((e) => e.event)).toEqual(["write_proposed", "write_approved", "write_executed"]);
  });

  it("says so honestly when Winston does not show the new target", async () => {
    const s = setup({ write: async (id, target) => ({ requested: target, after: { id, target: 20, mode: "MANUAL" }, confirmed: false }) });
    const out = await approveAction(await propose(s.pending), s.deps);
    expect(out.status).toBe("unconfirmed");
    expect(out.message).toMatch(/still shows Office at 20 °C/);
  });

  it("says so when the result could not be read back", async () => {
    const s = setup({ write: async (_id, target) => ({ requested: target, after: undefined, confirmed: false }) });
    const out = await approveAction(await propose(s.pending), s.deps);
    expect(out).toMatchObject({ status: "unconfirmed" });
    expect(out.message).toMatch(/couldn't check the result/);
  });
});

describe("the device changed after the card was made", () => {
  it("refuses if the target changed, writes nothing, and spends the action without counting it", async () => {
    const s = setup();
    const id = await propose(s.pending);
    s.world.devices = [dev({ target: 18 })]; // someone changed it meanwhile
    const out = await approveAction(id, s.deps);
    expect(out).toMatchObject({ status: "refused", reason: "changed" });
    expect(out.message).toMatch(/was changed since this card was made.*18 °C/);
    expect(s.writes).toHaveLength(0);
    expect(await s.pending.writesToday()).toBe(0);
    expect(await approveAction(id, s.deps)).toMatchObject({ status: "refused" }); // and it can't be retried
  });

  it("refuses if the mode changed", async () => {
    const s = setup();
    const id = await propose(s.pending);
    s.world.devices = [dev({ mode: "OFF" })];
    expect(await approveAction(id, s.deps)).toMatchObject({ status: "refused", reason: "changed" });
    expect(s.writes).toHaveLength(0);
  });

  it("refuses if the device vanished or went offline", async () => {
    const s = setup();
    const a = await propose(s.pending);
    s.world.devices = [];
    expect(await approveAction(a, s.deps)).toMatchObject({ status: "refused" });
    const b = await propose(s.pending, { target: 23 });
    s.world.devices = [dev({ online: false })];
    expect(await approveAction(b, s.deps)).toMatchObject({ status: "refused" });
    expect(s.writes).toHaveLength(0);
  });
});

describe("when Winston cannot be checked", () => {
  it("changes nothing and leaves the action waiting so it can be tried again", async () => {
    const s = setup();
    const id = await propose(s.pending);
    s.world.failRead = true;
    const out = await approveAction(id, s.deps);
    expect(out).toMatchObject({ status: "refused", reason: "check_failed" });
    expect(s.writes).toHaveLength(0);
    expect(await s.pending.writesToday()).toBe(0);
    expect(s.pending.peek(id)).toBeDefined();

    s.world.failRead = false;
    expect((await approveAction(id, s.deps)).status).toBe("done");
  });

  it("treats Hive not being connected the same way", async () => {
    const s = setup();
    const id = await propose(s.pending);
    s.world.connected = false;
    expect(await approveAction(id, s.deps)).toMatchObject({ status: "refused", reason: "check_failed" });
    expect(s.writes).toHaveLength(0);
  });
});

describe("ids that cannot run", () => {
  it("does nothing for unknown, expired, already approved or rejected ids", async () => {
    const s = setup();
    expect(await approveAction("00000000-0000-0000-0000-000000000000", s.deps)).toMatchObject({ status: "refused", reason: "unknown" });

    const expired = await propose(s.pending);
    t += 11 * 60 * 1000;
    expect(await approveAction(expired, s.deps)).toMatchObject({ status: "refused" });

    const used = await propose(s.pending, { target: 21 });
    await approveAction(used, s.deps);
    expect(await approveAction(used, s.deps)).toMatchObject({ status: "refused", reason: "used" });

    const rejected = await propose(s.pending, { target: 19 });
    await s.pending.reject(rejected);
    expect(await approveAction(rejected, s.deps)).toMatchObject({ status: "refused", reason: "rejected" });

    expect(s.writes).toHaveLength(1); // only the one genuine approval
  });

  it("runs only once when approved twice at the same moment", async () => {
    const s = setup();
    const id = await propose(s.pending);
    const results = await Promise.all([approveAction(id, s.deps), approveAction(id, s.deps), approveAction(id, s.deps)]);
    expect(results.filter((r) => r.status === "done")).toHaveLength(1);
    expect(s.writes).toHaveLength(1);
    expect(await s.pending.writesToday()).toBe(1);
  });
});

describe("only known changes run", () => {
  it("refuses a kind it does not support, even though it is in the store", async () => {
    const s = setup();
    const id = await propose(s.pending, {}, "heating.logout");
    expect(await approveAction(id, s.deps)).toMatchObject({ status: "refused", reason: "unsupported" });
    expect(s.writes).toHaveLength(0);
  });

  it("refuses stored parameters that fail validation", async () => {
    const s = setup();
    for (const over of [{ target: 99 }, { target: "22" }, { device_id: "../login" }, { device_id: 5 }]) {
      const id = await propose(s.pending, over);
      expect(await approveAction(id, s.deps)).toMatchObject({ status: "refused", reason: "bad_params" });
    }
    expect(s.writes).toHaveLength(0);
  });
});

describe("limits and failures", () => {
  it("refuses once the daily limit is reached, and writes nothing", async () => {
    const s = setup({ cap: 1 });
    expect((await approveAction(await propose(s.pending, { target: 21 }), s.deps)).status).toBe("done");
    s.world.devices = [dev({ target: 21 })];
    // a second action proposed before the cap was hit
    const s2id = await s.pending.propose({
      kind: "heating.target",
      params: { device_id: "dev-office", target: 23 },
      before: { target: 21, mode: "MANUAL", name: "Office" },
      card: { title: "t", lines: [], warnings: [] },
    });
    // the store refuses to even propose now; approving something else is also refused
    expect(s2id.ok).toBe(false);
    expect(s.writes).toHaveLength(1);
  });

  it("reports a failed write, and the action stays spent and counted", async () => {
    const s = setup({
      write: async () => {
        throw new HubError("Winston hub answered 502: Hive said no", 502);
      },
    });
    const id = await propose(s.pending);
    const out = await approveAction(id, s.deps);
    expect(out).toEqual({ status: "failed", message: "The change was not confirmed: Winston hub answered 502: Hive said no" });
    expect(await s.pending.writesToday()).toBe(1);
    expect(await approveAction(id, s.deps)).toMatchObject({ status: "refused" });
    expect(s.events.map((e) => e.event)).toContain("write_failed");
  });

  it("does not leak unexpected error text", async () => {
    const s = setup({
      write: async () => {
        throw new Error("secret stack detail");
      },
    });
    const out = await approveAction(await propose(s.pending), s.deps);
    expect(out.message).not.toContain("secret");
  });
});

describe("rejecting", () => {
  it("removes the action without writing", async () => {
    const s = setup();
    const id = await propose(s.pending);
    expect(await rejectAction(id, s.pending)).toEqual({ ok: true, message: "Rejected. Nothing was changed." });
    expect(await rejectAction(id, s.pending)).toMatchObject({ ok: false });
    expect(s.writes).toHaveLength(0);
  });
});
