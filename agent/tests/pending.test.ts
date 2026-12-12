import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Logger } from "../src/log.js";
import { PendingStore, type Card, type PendingOptions, type ProposeInput } from "../src/pending.js";

let dir: string;
let t: number;
beforeEach(async () => {
  dir = await mkdtemp(path.join(os.tmpdir(), "winston-pending-test-"));
  t = new Date(2026, 11, 12, 10, 0).getTime();
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

const card: Card = { title: "Change Office target", lines: ["Office radiator", "20 -> 22 °C"], warnings: [] };
const input = (target = 22, device = "office"): ProposeInput => ({
  kind: "heating.target",
  params: { device, target },
  before: { target: 20, mode: "SCHEDULE" },
  card,
});

function store(extra: Partial<PendingOptions> = {}) {
  return new PendingStore({ dir, now: () => t, ...extra });
}

async function proposed(s: PendingStore, i = input()) {
  const r = await s.propose(i);
  if (!r.ok) throw new Error("expected the proposal to be stored");
  return r.action;
}

describe("proposing", () => {
  it("stores a proposal and gives it an unguessable id and an expiry, and executes nothing", async () => {
    const s = store();
    const a = await proposed(s);
    expect(a.id).toMatch(/^[0-9a-f-]{36}$/);
    expect(a.expiresAt - a.createdAt).toBe(10 * 60 * 1000);
    expect(a.kind).toBe("heating.target");
    expect(s.list()).toHaveLength(1);
    expect(await s.writesToday()).toBe(0); // proposing never counts as a write
  });

  it("keeps what was proposed even if the caller changes its object afterwards", async () => {
    const s = store();
    const i = input();
    const a = await proposed(s, i);
    (i.params as { target: number }).target = 32;
    i.card.lines.push("something else");
    expect(a.params).toEqual({ device: "office", target: 22 });
    expect(a.card.lines).toEqual(["Office radiator", "20 -> 22 °C"]);
  });

  it("cannot be altered once stored", async () => {
    const a = await proposed(store());
    expect(() => {
      (a.params as { target: number }).target = 32;
    }).toThrow();
    expect(() => {
      a.card.lines.push("x");
    }).toThrow();
  });

  it("returns the same card for the same proposal while one is waiting", async () => {
    const s = store();
    const first = await proposed(s);
    const again = await s.propose(input());
    expect(again).toMatchObject({ ok: true, duplicate: true });
    expect(again.ok && again.action.id).toBe(first.id);
    expect(s.list()).toHaveLength(1);
    await proposed(s, input(23)); // a different value is a different proposal
    expect(s.list()).toHaveLength(2);
  });

  it("refuses new proposals once too many are waiting", async () => {
    const s = store({ maxPending: 2 });
    await proposed(s, input(20));
    await proposed(s, input(21));
    const r = await s.propose(input(22));
    expect(r).toMatchObject({ ok: false, reason: "too_many_pending" });
  });

  it("lets old proposals lapse to make room", async () => {
    const s = store({ maxPending: 1 });
    await proposed(s, input(20));
    t += 11 * 60 * 1000;
    expect((await s.propose(input(21))).ok).toBe(true);
  });
});

describe("what the page may see", () => {
  it("lists cards and expiry, but not the params or the before state", async () => {
    const s = store();
    const a = await proposed(s);
    const [v] = s.list();
    expect(v).toEqual({ id: a.id, kind: "heating.target", card, expiresAt: a.expiresAt });
    expect(JSON.stringify(v)).not.toContain("SCHEDULE");
    expect(Object.keys(v!)).not.toContain("params");
  });
});

describe("approving (take)", () => {
  it("hands over the action once, and a second approval does nothing", async () => {
    const s = store();
    const a = await proposed(s);
    const first = await s.take(a.id);
    expect(first.ok && first.action.params).toEqual({ device: "office", target: 22 });
    const second = await s.take(a.id);
    expect(second).toMatchObject({ ok: false, reason: "used" });
    expect(s.list()).toHaveLength(0);
  });

  it("counts an approval as a write, and the count survives a restart", async () => {
    const s = store();
    await s.take((await proposed(s)).id);
    expect(await s.writesToday()).toBe(1);
    expect(JSON.parse(await readFile(path.join(dir, "writes.json"), "utf8"))).toEqual({ date: "2026-12-12", count: 1 });
    expect(await store().writesToday()).toBe(1);
  });

  it("refuses an id it has never seen", async () => {
    const r = await store().take("00000000-0000-0000-0000-000000000000");
    expect(r).toMatchObject({ ok: false, reason: "unknown" });
  });

  it("refuses an expired action, and does not count it", async () => {
    const s = store();
    const a = await proposed(s);
    t += 10 * 60 * 1000; // exactly the lifetime
    expect(await s.take(a.id)).toMatchObject({ ok: false, reason: "unknown" });
    expect(await s.writesToday()).toBe(0);
  });

  it("still works just before expiry", async () => {
    const s = store();
    const a = await proposed(s);
    t += 10 * 60 * 1000 - 1;
    expect((await s.take(a.id)).ok).toBe(true);
  });

  it("is spent even though the caller may then fail to execute it", async () => {
    const s = store();
    const a = await proposed(s);
    await s.take(a.id);
    expect(await s.take(a.id)).toMatchObject({ ok: false });
    expect(s.peek(a.id)).toBeUndefined();
  });

  it("refuses two racing approvals of the same action: only one wins", async () => {
    const s = store();
    const a = await proposed(s);
    const results = await Promise.all([s.take(a.id), s.take(a.id)]);
    expect(results.filter((r) => r.ok)).toHaveLength(1);
    expect(await s.writesToday()).toBe(1);
  });
});

describe("racing approvals at the limit", () => {
  it("lets only the allowed number of different actions through when approved at once", async () => {
    const s = store({ dailyCap: 2 });
    const ids = [];
    for (const target of [20, 21, 22, 23, 24]) ids.push((await proposed(s, input(target))).id);
    const results = await Promise.all(ids.map((id) => s.take(id)));
    expect(results.filter((r) => r.ok)).toHaveLength(2);
    expect(await s.writesToday()).toBe(2);
    expect(JSON.parse(await readFile(path.join(dir, "writes.json"), "utf8")).count).toBe(2);
  });
});

describe("rejecting", () => {
  it("removes the action and it can no longer be approved", async () => {
    const s = store();
    const a = await proposed(s);
    expect(await s.reject(a.id)).toBe(true);
    expect(await s.take(a.id)).toMatchObject({ ok: false, reason: "rejected" });
    expect(await s.reject(a.id)).toBe(false);
    expect(await s.writesToday()).toBe(0);
  });
});

describe("the daily limit", () => {
  it("allows the cap, then refuses new proposals", async () => {
    const s = store({ dailyCap: 2 });
    await s.take((await proposed(s, input(20))).id);
    await s.take((await proposed(s, input(21))).id);
    const r = await s.propose(input(22));
    expect(r).toMatchObject({ ok: false, reason: "daily_cap" });
    expect(!r.ok && r.message).toMatch(/limit of 2/);
  });

  it("refuses an approval that would pass the cap, even if it was proposed earlier", async () => {
    const s = store({ dailyCap: 1 });
    const a = await proposed(s, input(20));
    const b = await proposed(s, input(21));
    expect((await s.take(a.id)).ok).toBe(true);
    expect(await s.take(b.id)).toMatchObject({ ok: false, reason: "daily_cap" });
    expect(await s.writesToday()).toBe(1);
  });

  it("starts again on a new day", async () => {
    const s = store({ dailyCap: 1 });
    await s.take((await proposed(s, input(20))).id);
    expect((await s.propose(input(21))).ok).toBe(false);
    t = new Date(2026, 11, 13, 0, 5).getTime();
    expect((await s.propose(input(21))).ok).toBe(true);
    expect(await s.writesToday()).toBe(0);
  });

  it("copes with a corrupt counter file by starting from zero", async () => {
    await writeFile(path.join(dir, "writes.json"), "{nope");
    expect(await store().writesToday()).toBe(0);
  });

  it("defaults to 10 a day", () => {
    expect(store().cap).toBe(10);
  });
});

describe("housekeeping", () => {
  it("clear drops everything waiting", async () => {
    const s = store();
    await proposed(s);
    s.clear();
    expect(s.list()).toHaveLength(0);
  });

  it("logs the whole life of an action, with no card text or tokens", async () => {
    const events: { event: string; data?: Record<string, unknown> }[] = [];
    const log: Logger = { async log(event, data) { events.push({ event, data }); } };
    const s = store({ log, dailyCap: 1 });
    const a = await proposed(s);
    await s.take(a.id);
    await s.propose(input(30)); // refused: cap
    expect(events.map((e) => e.event)).toEqual(["write_proposed", "write_approved", "write_refused"]);
    expect(events[0]!.data).toMatchObject({ id: a.id, kind: "heating.target", params: { device: "office", target: 22 } });
  });
});
