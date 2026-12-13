import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CHANGES_FILE, createAnnouncer, readChanges, recordChange, showToast, TOAST_COMMAND, toastTitle } from "../src/notify.js";

const spawned: { command: string; args: string[]; options: Record<string, unknown> }[] = [];
vi.mock("node:child_process", () => ({
  spawn: (command: string, args: string[], options: Record<string, unknown>) => {
    spawned.push({ command, args, options });
    return { on: () => undefined, unref: () => undefined };
  },
}));

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(path.join(os.tmpdir(), "winston-notify-test-"));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

describe("the change record", () => {
  it("starts empty, and an unreadable file is treated as empty rather than failing", async () => {
    expect(await readChanges(dir)).toEqual([]);
    await writeFile(path.join(dir, CHANGES_FILE), "{not json", "utf8");
    expect(await readChanges(dir)).toEqual([]);
    await writeFile(path.join(dir, CHANGES_FILE), '{"a":1}', "utf8"); // valid JSON, wrong shape
    expect(await readChanges(dir)).toEqual([]);
  });

  it("keeps the newest first, with the time", async () => {
    await recordChange(dir, { status: "done", summary: "first" }, () => new Date("2026-12-13T10:00:00Z"));
    await recordChange(dir, { status: "failed", summary: "second" }, () => new Date("2026-12-13T11:00:00Z"));
    expect(await readChanges(dir)).toEqual([
      { time: "2026-12-13T11:00:00.000Z", status: "failed", summary: "second" },
      { time: "2026-12-13T10:00:00.000Z", status: "done", summary: "first" },
    ]);
  });

  it("keeps only the latest 20", async () => {
    for (let i = 0; i < 25; i++) await recordChange(dir, { status: "done", summary: `change ${i}` });
    const all = await readChanges(dir);
    expect(all).toHaveLength(20);
    expect(all[0]!.summary).toBe("change 24");
    expect(all[19]!.summary).toBe("change 5");
  });
});

describe("the announcer", () => {
  it("records the change and shows a notification with a fixed title", async () => {
    const shown: [string, string][] = [];
    const a = createAnnouncer({ dir, toast: true, show: async (t, b) => void shown.push([t, b]) });
    await a.announce({ status: "done", summary: "Office: target 22 °C" });
    expect(shown).toEqual([[toastTitle("done"), "Office: target 22 °C"]]);
    expect((await readChanges(dir))[0]).toMatchObject({ status: "done", summary: "Office: target 22 °C" });
  });

  it("says unconfirmed and failed changes differently from done ones", () => {
    expect(new Set([toastTitle("done"), toastTitle("unconfirmed"), toastTitle("failed")]).size).toBe(3);
    expect(toastTitle("failed")).toMatch(/failed/);
    expect(toastTitle("unconfirmed")).toMatch(/not yet confirmed/);
  });

  it("records but does not notify when notifications are off", async () => {
    const shown: string[] = [];
    const a = createAnnouncer({ dir, toast: false, show: async (t) => void shown.push(t) });
    await a.announce({ status: "done", summary: "x" });
    expect(shown).toEqual([]);
    expect(await readChanges(dir)).toHaveLength(1);
  });

  it("still notifies if the record cannot be written", async () => {
    const shown: string[] = [];
    const notAFolder = path.join(dir, "file.txt");
    await writeFile(notAFolder, "x", "utf8");
    const a = createAnnouncer({ dir: notAFolder, toast: true, show: async (t) => void shown.push(t) });
    await expect(a.announce({ status: "done", summary: "x" })).resolves.toBeUndefined();
    expect(shown).toHaveLength(1);
  });

  it("never throws if the notification fails", async () => {
    const a = createAnnouncer({ dir, toast: true, show: async () => { throw new Error("no toast for you"); } });
    await expect(a.announce({ status: "done", summary: "x" })).resolves.toBeUndefined();
    expect(await readChanges(dir)).toHaveLength(1);
  });
});

describe("the notification program", () => {
  const script = Buffer.from(TOAST_COMMAND, "base64").toString("utf16le");

  it("is a fixed script: the words come from environment variables and are added as text nodes", () => {
    expect(script).toContain("$env:WINSTON_TOAST_TITLE");
    expect(script).toContain("$env:WINSTON_TOAST_BODY");
    expect(script).toContain("CreateTextNode");
    expect(script).not.toMatch(/Invoke-Expression|iex\b/i);
  });

  it("does not embed any change text, so hostile text cannot become code", () => {
    expect(script).not.toContain("Office");
  });
});

describe("starting the notification program", () => {
  const realPlatform = process.platform;
  afterEach(() => {
    Object.defineProperty(process, "platform", { value: realPlatform });
    spawned.length = 0;
  });

  it("is NOT detached: a detached PowerShell has no console and its notification never reaches Windows", async () => {
    Object.defineProperty(process, "platform", { value: "win32" });
    await showToast("Title", "Body");
    expect(spawned).toHaveLength(1);
    expect(spawned[0]!.options.detached).toBe(false);
    expect(spawned[0]!.options.windowsHide).toBe(true);
  });

  it("passes the words in the environment, not in the arguments, and cuts them to a safe length", async () => {
    Object.defineProperty(process, "platform", { value: "win32" });
    await showToast("T".repeat(500), "B".repeat(500));
    const { args, options } = spawned[0]!;
    expect(args.join(" ")).not.toContain("TTTT");
    expect(args).toContain(TOAST_COMMAND);
    const env = options.env as Record<string, string>;
    expect(env.WINSTON_TOAST_TITLE).toHaveLength(120);
    expect(env.WINSTON_TOAST_BODY).toHaveLength(240);
  });

  it("starts nothing off Windows", async () => {
    Object.defineProperty(process, "platform", { value: "linux" });
    await showToast("Title", "Body");
    expect(spawned).toHaveLength(0);
  });
});