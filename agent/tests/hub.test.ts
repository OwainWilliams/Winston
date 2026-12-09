import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createHubClient, HubError } from "../src/hub.js";

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(path.join(os.tmpdir(), "winston-hub-test-"));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

const authOf = (init?: RequestInit) => (init?.headers as Record<string, string>).Authorization;

describe("hub client", () => {
  it("sends the token from the hub-token file as a bearer header", async () => {
    await writeFile(path.join(dir, "hub-token"), "abc123\n");
    const seen: string[] = [];
    const hub = createHubClient({ hubUrl: "http://hub", winstonDir: dir }, async (url, init) => {
      seen.push(String(url), authOf(init)!);
      return json({ ok: true });
    });
    expect(await hub.get("/api/summary")).toEqual({ ok: true });
    expect(seen).toEqual(["http://hub/api/summary", "Bearer abc123"]);
  });

  it("re-reads the token after a 401, because the hub makes a new one each start", async () => {
    await writeFile(path.join(dir, "hub-token"), "old");
    let calls = 0;
    const hub = createHubClient({ hubUrl: "http://hub", winstonDir: dir }, async (_url, init) => {
      calls++;
      if (authOf(init) === "Bearer old") {
        await writeFile(path.join(dir, "hub-token"), "new"); // the hub restarted meanwhile
        return json({ error: "missing or wrong hub token" }, 401);
      }
      return json({ fine: true });
    });
    expect(await hub.get("/api/x")).toEqual({ fine: true });
    expect(calls).toBe(2);
  });

  it("does not retry forever on a persistent 401", async () => {
    await writeFile(path.join(dir, "hub-token"), "t");
    let calls = 0;
    const hub = createHubClient({ hubUrl: "http://hub", winstonDir: dir }, async () => {
      calls++;
      return json({ error: "nope" }, 401);
    });
    await expect(hub.get("/api/x")).rejects.toThrow(HubError);
    expect(calls).toBe(2);
  });

  it("explains a missing token file as Winston not running", async () => {
    const hub = createHubClient({ hubUrl: "http://hub", winstonDir: dir }, async () => json({}));
    await expect(hub.get("/api/x")).rejects.toThrow(/doesn't seem to be running/);
  });

  it("explains an unreachable hub", async () => {
    await writeFile(path.join(dir, "hub-token"), "t");
    const hub = createHubClient({ hubUrl: "http://hub", winstonDir: dir }, async () => {
      throw new TypeError("fetch failed");
    });
    await expect(hub.get("/api/x")).rejects.toThrow(/Couldn't reach the Winston hub/);
  });

  it("includes the hub's error text and status", async () => {
    await writeFile(path.join(dir, "hub-token"), "t");
    const hub = createHubClient({ hubUrl: "http://hub", winstonDir: dir }, async () => json({ error: "boom" }, 500));
    await expect(hub.get("/api/x")).rejects.toThrow("Winston hub answered 500: boom");
  });

  it("never puts the token in an error message", async () => {
    await writeFile(path.join(dir, "hub-token"), "super-secret-token");
    const hub = createHubClient({ hubUrl: "http://hub", winstonDir: dir }, async () => json({ error: "x" }, 403));
    const err = await hub.get("/api/x").catch((e: Error) => e);
    expect(String((err as Error).message)).not.toContain("super-secret-token");
  });
});
