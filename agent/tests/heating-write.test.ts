import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  checkDeviceId,
  checkTarget,
  createHeatingWriter,
  createHeatingWriterFor,
  TARGET_MAX,
  TARGET_MIN,
} from "../src/heating-write.js";
import { createHubTransport, HubError, type HubTransport } from "../src/hub.js";

interface Call {
  method: string;
  route: string;
  body?: unknown;
}

/** A transport that records every call and answers from a function. */
function fakeTransport(answer: (c: Call) => unknown): HubTransport & { calls: Call[] } {
  const calls: Call[] = [];
  return {
    calls,
    async request<T>(method: "GET" | "POST", route: string, body?: unknown): Promise<T> {
      const call = { method, route, body };
      calls.push(call);
      const result = answer(call);
      if (result instanceof Error) throw result;
      return result as T;
    },
  };
}

const house = (target: number) => ({ devices: [{ id: "dev-1", name: "Office", target, mode: "MANUAL" }] });

describe("checkTarget", () => {
  it("accepts the allowed range and rounds to half a degree like the hub", () => {
    expect(checkTarget(20)).toEqual({ ok: true, target: 20 });
    expect(checkTarget(20.3)).toEqual({ ok: true, target: 20.5 });
    expect(checkTarget(20.2)).toEqual({ ok: true, target: 20 });
    expect(checkTarget(TARGET_MIN)).toEqual({ ok: true, target: 5 });
    expect(checkTarget(TARGET_MAX)).toEqual({ ok: true, target: 25 });
  });

  it("refuses anything outside 5 to 25, even where the hub itself would allow it", () => {
    expect(checkTarget(4.7)).toMatchObject({ ok: false });
    expect(checkTarget(25.3)).toMatchObject({ ok: false });
    expect(checkTarget(30)).toMatchObject({ ok: false }); // the hub allows up to 32
    expect(checkTarget(32)).toMatchObject({ ok: false });
  });

  it("refuses things that are not numbers", () => {
    for (const bad of ["20", null, undefined, NaN, Infinity, -Infinity, {}, [20], true]) {
      expect(checkTarget(bad)).toMatchObject({ ok: false });
    }
  });
});

describe("checkDeviceId", () => {
  it("accepts Hive and demo style ids", () => {
    expect(checkDeviceId("demo-office")).toBe(true);
    expect(checkDeviceId("3f2b8c1e-9a4d-4e0b-8c55-1a2b3c4d5e6f")).toBe(true);
  });

  it("refuses anything that could change the route", () => {
    for (const bad of ["", "../login", "a/b", "a b", "x?y=1", "x#y", "%2e%2e", "a\nb", ".hidden", "-x", "a".repeat(81), 5, null, undefined]) {
      expect(checkDeviceId(bad)).toBe(false);
    }
  });
});

describe("setTarget", () => {
  it("sends one POST to the target route, then reads the device back", async () => {
    const t = fakeTransport((c) => (c.method === "POST" ? { ok: true } : house(22)));
    const out = await createHeatingWriter(t).setTarget("dev-1", 22);
    expect(t.calls).toEqual([
      { method: "POST", route: "/api/heating/devices/dev-1/target", body: { target: 22 } },
      { method: "GET", route: "/api/heating", body: undefined },
    ]);
    expect(out).toEqual({ requested: 22, after: { id: "dev-1", name: "Office", target: 22, mode: "MANUAL" }, confirmed: true });
  });

  it("sends the rounded value, which is what the card will have shown", async () => {
    const t = fakeTransport((c) => (c.method === "POST" ? {} : house(20.5)));
    const out = await createHeatingWriter(t).setTarget("dev-1", 20.3);
    expect(t.calls[0]!.body).toEqual({ target: 20.5 });
    expect(out.requested).toBe(20.5);
  });

  it("says not confirmed when the device does not show the new target", async () => {
    const t = fakeTransport((c) => (c.method === "POST" ? {} : house(19)));
    const out = await createHeatingWriter(t).setTarget("dev-1", 22);
    expect(out.confirmed).toBe(false);
    expect(out.after?.target).toBe(19);
  });

  it("still reports success of the write if only the read-back fails", async () => {
    const t = fakeTransport((c) => (c.method === "POST" ? {} : new HubError("boom", 500)));
    const out = await createHeatingWriter(t).setTarget("dev-1", 22);
    expect(out).toEqual({ requested: 22, after: undefined, confirmed: false });
  });

  it("is not confirmed when the device is missing from the read-back", async () => {
    const t = fakeTransport((c) => (c.method === "POST" ? {} : { devices: [] }));
    expect((await createHeatingWriter(t).setTarget("dev-1", 22)).confirmed).toBe(false);
  });

  it("makes NO call at all for a bad target or a bad device id", async () => {
    const t = fakeTransport(() => ({}));
    const w = createHeatingWriter(t);
    await expect(w.setTarget("dev-1", 30)).rejects.toThrow(/between 5 and 25/);
    await expect(w.setTarget("dev-1", NaN)).rejects.toThrow(HubError);
    await expect(w.setTarget("../login", 20)).rejects.toThrow(/valid device id/);
    await expect(w.setTarget("a/b", 20)).rejects.toThrow(HubError);
    expect(t.calls).toHaveLength(0);
  });

  it("passes the hub's own refusal through", async () => {
    const t = fakeTransport(() => new HubError("Winston hub answered 502: Hive said no", 502));
    await expect(createHeatingWriter(t).setTarget("dev-1", 22)).rejects.toThrow("Hive said no");
  });

  it("warns that the change may have happened when the hub never answered", async () => {
    const t = fakeTransport(() => new HubError("Couldn't reach the Winston hub. Is Winston running?"));
    const err = await createHeatingWriter(t).setTarget("dev-1", 22).catch((e: Error) => e);
    expect((err as Error).message).toMatch(/may or may not have been applied/);
  });

  it("never touches any route other than target and the heating read-back", async () => {
    const t = fakeTransport((c) => (c.method === "POST" ? {} : house(22)));
    const w = createHeatingWriter(t);
    await w.setTarget("dev-1", 22);
    await w.setTarget("dev-2", 18);
    const routes = new Set(t.calls.map((c) => `${c.method} ${c.route.replace(/dev-\d/, "ID")}`));
    expect(routes).toEqual(new Set(["POST /api/heating/devices/ID/target", "GET /api/heating"]));
  });
});

describe("the real transport", () => {
  let dir: string;
  beforeEach(async () => {
    dir = await mkdtemp(path.join(os.tmpdir(), "winston-hubwrite-test-"));
    await writeFile(path.join(dir, "hub-token"), "tok");
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  const json = (body: unknown, status = 200) =>
    new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

  it("posts JSON with the bearer token and the right method", async () => {
    const seen: { url: string; init: RequestInit }[] = [];
    const w = createHeatingWriterFor({ hubUrl: "http://hub", winstonDir: dir }, async (url, init) => {
      seen.push({ url: String(url), init: init! });
      return init?.method === "POST" ? json({ ok: true }) : json(house(22));
    });
    await w.setTarget("dev-1", 22);
    const post = seen[0]!;
    expect(post.url).toBe("http://hub/api/heating/devices/dev-1/target");
    expect(post.init.method).toBe("POST");
    expect(post.init.body).toBe('{"target":22}');
    expect(post.init.headers).toEqual({ Authorization: "Bearer tok", "Content-Type": "application/json" });
    expect(seen[1]!.init.method).toBe("GET");
  });

  it("repeats a write only after a 401 (refused, so not run), with the fresh token", async () => {
    let posts = 0;
    const transport = createHubTransport({ hubUrl: "http://hub", winstonDir: dir }, async (_url, init) => {
      posts++;
      const auth = (init?.headers as Record<string, string>).Authorization;
      if (auth === "Bearer tok") {
        await writeFile(path.join(dir, "hub-token"), "fresh");
        return json({ error: "missing or wrong hub token" }, 401);
      }
      return json({ ok: true });
    });
    await transport.request("POST", "/x", { a: 1 });
    expect(posts).toBe(2);
  });

  it("does NOT repeat a write after a server error", async () => {
    let posts = 0;
    const transport = createHubTransport({ hubUrl: "http://hub", winstonDir: dir }, async () => {
      posts++;
      return json({ error: "Hive timed out" }, 502);
    });
    await expect(transport.request("POST", "/x", {})).rejects.toThrow("502: Hive timed out");
    expect(posts).toBe(1);
  });

  it("sends no body or content type on a read", async () => {
    let init: RequestInit | undefined;
    const transport = createHubTransport({ hubUrl: "http://hub", winstonDir: dir }, async (_u, i) => {
      init = i;
      return json({});
    });
    await transport.request("GET", "/api/summary");
    expect(init?.body).toBeUndefined();
    expect(init?.headers).toEqual({ Authorization: "Bearer tok" });
  });
});
