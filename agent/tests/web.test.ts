import http from "node:http";
import { mkdtemp, rm } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { ModelClient } from "../src/agent.js";
import { Budget } from "../src/budget.js";
import type { Config } from "../src/config.js";
import { createWebServer } from "../src/web/server.js";
import { ctxWith } from "./helpers.js";

type Reply = Awaited<ReturnType<ModelClient["create"]>>;

const config: Config = {
  hubUrl: "http://hub",
  winstonDir: "x",
  agentDir: "x",
  model: "test-model",
  maxOutputTokens: 1000,
  maxTurns: 4,
  perRequestTokenCap: 10_000,
  dailyTokenCap: 100_000,
  effort: "medium",
  refusalFallback: false,
};

const reply = (content: unknown[], stop: string): Reply =>
  ({ id: "m", type: "message", role: "assistant", model: "t", content, stop_reason: stop, usage: { input_tokens: 100, output_tokens: 10 } }) as unknown as Reply;

/** A model that plays a script, streams text pieces when asked, and can be held up. */
function fakeModel(steps: Reply[], gate?: Promise<void>) {
  let i = 0;
  const seen: string[] = [];
  const model: ModelClient = {
    async create(params, onText) {
      seen.push(JSON.stringify(params.messages));
      if (gate) await gate;
      const step = steps[i++];
      if (!step) throw new Error("script ran out");
      for (const b of step.content as { type: string; text?: string }[]) {
        if (b.type === "text" && onText) {
          onText(b.text!.slice(0, 3));
          onText(b.text!.slice(3));
        }
      }
      return step;
    },
  };
  return { model, seen };
}

const routes = { "/api/summary": { demo: true, modules: [] } };
const ID = "conversation-1";

let dir: string;
let server: ReturnType<typeof createWebServer>;
let port: number;
let TOKEN: string;

async function start(model: ModelClient) {
  server = createWebServer({
    config,
    model,
    tools: ctxWith(routes),
    budget: new Budget(dir, config.dailyTokenCap),
    token: "test-token",
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  port = (server.address() as AddressInfo).port;
  TOKEN = server.token;
}

beforeEach(async () => {
  dir = await mkdtemp(path.join(os.tmpdir(), "winston-web-test-"));
});
afterEach(async () => {
  server?.closeAllConnections();
  await new Promise((r) => server?.close(r));
  await rm(dir, { recursive: true, force: true });
});

/** A raw request, so tests can set Host, Origin and friends exactly. */
function raw(method: string, urlPath: string, headers: Record<string, string> = {}, body?: string) {
  return new Promise<{ status: number; headers: http.IncomingHttpHeaders; body: string }>((resolve, reject) => {
    const req = http.request({ host: "127.0.0.1", port, method, path: urlPath, headers }, (res) => {
      let data = "";
      res.on("data", (c) => (data += c));
      res.on("end", () => resolve({ status: res.statusCode!, headers: res.headers, body: data }));
    });
    req.on("error", reject);
    if (body) req.write(body);
    req.end();
  });
}

const api = (extra: Record<string, string> = {}) => ({ "X-Agent-Token": TOKEN, "Content-Type": "application/json", ...extra });
const chat = (message: string, id = ID, headers = api()) => raw("POST", "/api/chat", headers, JSON.stringify({ conversationId: id, message }));

function events(body: string): Record<string, unknown>[] {
  return body
    .split("\n\n")
    .filter((c) => c.startsWith("data: "))
    .map((c) => JSON.parse(c.slice(6)));
}

describe("page", () => {
  it("serves the page with the token and tight security headers", async () => {
    await start(fakeModel([]).model);
    const res = await raw("GET", "/", { Host: `localhost:${port}` });
    expect(res.status).toBe(200);
    expect(res.body).toContain('content="test-token"');
    expect(res.body).not.toContain("__AGENT_TOKEN__");
    expect(res.headers["content-security-policy"]).toContain("default-src 'none'");
    expect(res.headers["content-security-policy"]).toContain("connect-src 'self'");
    expect(res.headers["cache-control"]).toBe("no-store");
  });
});

describe("who may talk to it", () => {
  beforeEach(async () => {
    await start(fakeModel([]).model);
  });

  it("refuses a request addressed to any other name (DNS rebinding)", async () => {
    const res = await raw("GET", "/", { Host: "evil.example.com" });
    expect(res.status).toBe(403);
  });

  it("refuses the right name on the wrong port", async () => {
    const res = await raw("GET", "/", { Host: "localhost:1234" });
    expect(res.status).toBe(403);
  });

  it("refuses requests that come from another website", async () => {
    const cross = await raw("POST", "/api/chat", api({ Host: `localhost:${port}`, Origin: "https://evil.example.com" }), "{}");
    expect(cross.status).toBe(403);
    const fetchSite = await raw("GET", "/", { Host: `localhost:${port}`, "Sec-Fetch-Site": "cross-site" });
    expect(fetchSite.status).toBe(403);
  });

  describe("clicking a link to the chat from another page (Winston's card)", () => {
    const nav = (site: string, extra: Record<string, string> = {}) => ({
      Host: `localhost:${port}`,
      "Sec-Fetch-Site": site,
      "Sec-Fetch-Mode": "navigate",
      "Sec-Fetch-Dest": "document",
      ...extra,
    });

    it("opens the page from a same-site or cross-site link", async () => {
      expect((await raw("GET", "/", nav("same-site"))).status).toBe(200);
      expect((await raw("GET", "/", nav("cross-site"))).status).toBe(200);
    });

    it("allows only GET: a navigation cannot be a POST", async () => {
      expect((await raw("POST", "/api/approve", nav("cross-site", { "Content-Type": "application/json" }), "{}")).status).toBe(403);
    });

    it("still gives a link nothing but the page: the API needs the token, which a link cannot send", async () => {
      expect((await raw("GET", "/api/state", nav("cross-site"))).status).toBe(401);
      expect((await raw("POST", "/api/chat", nav("cross-site", { "Content-Type": "application/json" }), "{}")).status).toBe(403);
    });

    it("refuses a navigation that names another website as its origin, or another host name", async () => {
      expect((await raw("GET", "/", nav("cross-site", { Origin: "https://evil.example.com" }))).status).toBe(403);
      expect((await raw("GET", "/", nav("cross-site", { Host: "evil.example.com" }))).status).toBe(403);
    });

    it("refuses a script on another page (mode cors, not a navigation) and an embedded frame", async () => {
      expect((await raw("GET", "/", nav("cross-site", { "Sec-Fetch-Mode": "cors", "Sec-Fetch-Dest": "empty" }))).status).toBe(403);
      expect((await raw("GET", "/", nav("cross-site", { "Sec-Fetch-Dest": "iframe" }))).status).toBe(403);
    });
  });

  it("accepts the page's own origin", async () => {
    const res = await raw("GET", "/api/state", api({ Host: `localhost:${port}`, Origin: `http://localhost:${port}`, "Sec-Fetch-Site": "same-origin" }));
    expect(res.status).toBe(200);
  });

  it("needs the page token for every API call", async () => {
    const none = await raw("GET", "/api/state", { Host: `localhost:${port}` });
    expect(none.status).toBe(401);
    const wrong = await raw("GET", "/api/state", { Host: `localhost:${port}`, "X-Agent-Token": "nope" });
    expect(wrong.status).toBe(401);
  });

  it("only accepts JSON for chat, and sane input", async () => {
    const form = await raw("POST", "/api/chat", { "X-Agent-Token": TOKEN, "Content-Type": "text/plain" }, "{}");
    expect(form.status).toBe(415);
    expect((await chat("hi", "short")).status).toBe(400); // bad conversation id
    expect((await chat("   ")).status).toBe(400);
    expect((await chat("x".repeat(2001))).status).toBe(400);
    const notJson = await raw("POST", "/api/chat", api(), "{broken");
    expect(notJson.status).toBe(400);
    const huge = await raw("POST", "/api/chat", api(), JSON.stringify({ message: "x".repeat(20_000) }));
    expect(huge.status).toBe(413);
  });

  it("answers 404 for anything else", async () => {
    expect((await raw("GET", "/api/nothing", api())).status).toBe(404);
    expect((await raw("GET", "/secret.txt", {})).status).toBe(404);
  });
});

describe("chat", () => {
  it("streams text and tool events, then a final result", async () => {
    const { model } = fakeModel([
      reply([{ type: "text", text: "Let me check." }, { type: "tool_use", id: "t1", name: "get_overview", input: {} }], "tool_use"),
      reply([{ type: "text", text: "All fine." }], "end_turn"),
    ]);
    await start(model);
    const res = await chat("anything wrong?");
    expect(res.status).toBe(200);
    expect(res.headers["content-type"]).toContain("text/event-stream");
    const evs = events(res.body);
    expect(evs.map((e) => e.type)).toEqual(["text", "text", "tool", "text", "text", "done"]);
    expect(evs.filter((e) => e.type === "text").map((e) => e.delta).join("")).toBe("Let me check.All fine.");
    expect(evs[2]).toEqual({ type: "tool", name: "get_overview", isError: false });
    const done = evs[evs.length - 1]!;
    expect(done).toMatchObject({ status: "done", text: "All fine.", modelCalls: 2, cap: 100_000 });
    expect(done.usedToday).toBe(220);
  });

  it("never sends tool inputs or results to the page", async () => {
    const { model } = fakeModel([
      reply([{ type: "tool_use", id: "t1", name: "get_overview", input: { secret: "hunter2" } }], "tool_use"),
      reply([{ type: "text", text: "ok" }], "end_turn"),
    ]);
    await start(model);
    const res = await chat("x");
    expect(res.body).not.toContain("hunter2");
    expect(res.body).not.toContain('"demo"');
  });

  it("keeps the conversation between questions, and forgets it on /api/new", async () => {
    const { model, seen } = fakeModel([reply([{ type: "text", text: "A" }], "end_turn"), reply([{ type: "text", text: "B" }], "end_turn"), reply([{ type: "text", text: "C" }], "end_turn")]);
    await start(model);
    await chat("first question");
    await chat("second question");
    expect(seen[1]).toContain("first question");
    const reset = await raw("POST", "/api/new", api(), JSON.stringify({ conversationId: ID }));
    expect(reset.status).toBe(200);
    await chat("third question");
    expect(seen[2]).not.toContain("first question");
  });

  it("keeps separate conversations apart", async () => {
    const { model, seen } = fakeModel([reply([{ type: "text", text: "A" }], "end_turn"), reply([{ type: "text", text: "B" }], "end_turn")]);
    await start(model);
    await chat("one", "conversation-aaa");
    await chat("two", "conversation-bbb");
    expect(seen[1]).not.toContain("one");
  });

  it("refuses a second question while the first is still being answered", async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const { model } = fakeModel([reply([{ type: "text", text: "slow" }], "end_turn")], gate);
    await start(model);
    const first = chat("slow one");
    await new Promise((r) => setTimeout(r, 100));
    const second = await chat("impatient");
    expect(second.status).toBe(409);
    release();
    expect((await first).status).toBe(200);
  });

  it("reports the daily token state", async () => {
    await start(fakeModel([]).model);
    const res = await raw("GET", "/api/state", api());
    expect(JSON.parse(res.body)).toEqual({
      model: "test-model",
      usedToday: 0,
      cap: 100_000,
      writes: { enabled: false, usedToday: 0, cap: 0, paused: false }, // changes are off unless switched on
      pending: [],
    });
  });
});
