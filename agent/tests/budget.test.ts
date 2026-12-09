import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { Budget, totalTokens } from "../src/budget.js";

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(path.join(os.tmpdir(), "winston-budget-test-"));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

describe("totalTokens", () => {
  it("counts fresh, cached and output tokens", () => {
    expect(
      totalTokens({ input_tokens: 100, output_tokens: 50, cache_creation_input_tokens: 10, cache_read_input_tokens: 5 }),
    ).toBe(165);
    expect(totalTokens({})).toBe(0);
    expect(totalTokens({ input_tokens: null, output_tokens: 7 })).toBe(7);
  });
});

describe("Budget", () => {
  it("accumulates usage and persists it across instances", async () => {
    const a = new Budget(dir, 1000);
    await a.record(300);
    await a.record(200);
    expect(await a.usedToday()).toBe(500);
    expect(await a.remaining()).toBe(500);

    const b = new Budget(dir, 1000); // a restart
    expect(await b.usedToday()).toBe(500);
  });

  it("never reports a negative remainder", async () => {
    const b = new Budget(dir, 100);
    await b.record(250);
    expect(await b.remaining()).toBe(0);
  });

  it("starts again at zero on a new day", async () => {
    let now = new Date(2026, 11, 9, 23, 59);
    const b = new Budget(dir, 1000, () => now);
    await b.record(900);
    expect(await b.remaining()).toBe(100);
    now = new Date(2026, 11, 10, 0, 1);
    expect(await b.usedToday()).toBe(0);
    await b.record(10);
    const saved = JSON.parse(await readFile(path.join(dir, "usage.json"), "utf8"));
    expect(saved).toEqual({ date: "2026-12-10", tokens: 10 });
  });

  it("recovers from a corrupt usage file", async () => {
    await writeFile(path.join(dir, "usage.json"), "{not json");
    const b = new Budget(dir, 1000);
    expect(await b.usedToday()).toBe(0);
  });
});
