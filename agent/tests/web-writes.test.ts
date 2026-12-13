import http from "node:http";
import { mkdtemp, rm } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { ModelClient } from "../src/agent.js";
import { Budget } from "../src/budget.js";
import type { Config } from "../src/config.js";
import type { HeatingWriter } from "../src/heating-write.js";
import type { Announcer, ChangeNote } from "../src/notify.js";
import { PendingStore } from "../src/pending.js";
import { createWebServer } from "../src/web/server.js";
import { ctxWith } from "./helpers.js";

type Reply = Awaited<ReturnType<ModelClient["create"]>>;

const config: Config = {
  hubUrl: "http://hub", winstonDir: "x", agentDir: "x", model: "test-model", maxOutputTokens: 1000,
  maxTurns: 4, perRequestTokenCap: 10_000, dailyTokenCap: 100_000, effort: "medium", refusalFallback: false,
};

const reply = (content: unknown[], stop: string): Reply =>
  ({ id: "m", type: "message", role: "assistant", model: "t", content, stop_reason: stop, usage: { input_tokens: 100, output_tokens: 10 } }) as unknown as Reply;

const proposeCall = (target = 22) => reply([{ type: "tool_use", id: "t1", name: "propose_heating_target", input: { device_id: "dev-office", target_c: target } }], "tool_use");
const say = (t: string) => reply([{ type: "text", text: t }], "end_turn");

function scripted(...steps: Reply[]) {
  let i = 0;
  const seen: string[] = [];
  const toolNames: string[][] = [];
  const model: ModelClient = {
    async create(params) {
      seen.push(JSON.stringify(params.messages));
      toolNames.push((params.tools ?? []).map((t) => (t as { name: string }).name));
      const step = steps[i++];
      if (!step) throw new Error("script ran out");
      return step;
    },
  };
  return { model, seen, toolNames };
}

const OFFICE = { id: "dev-office", name: "Office", kind: "radiator", temp: 18.5, target: 20, mode: "MANUAL", heating: true, online: true };

let dir: string;
let server: ReturnType<typeof createWebServer>;
let port: number;
let TOKEN: string;
let writes: { id: string; target: number }[];
let boosts: { id: string; minutes: number }[];

async function start(model: ModelClient, opts: { writesOn?: boolean; hub?: Record<string, unknown>; cap?: number; announcer?: Announcer } = {}) {
  const writesOn = opts.writesOn ?? true;
  writes = [];
  boosts = [];
  const writer: HeatingWriter = {
    async setTarget(id, target) {
      writes.push({ id, target });
      return { requested: target, after: { id, name: "Office", target, mode: "MANUAL" }, confirmed: true };
    },
    async boost(id, minutes) {
      boosts.push({ id, minutes });
      return { minutes, after: { id, name: "Office", target: 22, mode: "BOOST", boost_mins: minutes }, confirmed: true };
    },
    async setMode(id, mode) {
      return { mode, after: { id, name: "Office", target: 20, mode }, confirmed: true };
    },
  };
  // A passed-in hub table is used as is (not copied), so a test can change the world later.
  const tools = ctxWith(opts.hub ?? { "/api/heating": { connected: true, devices: [OFFICE] } });
  const store = new PendingStore({ dir, dailyCap: opts.cap });
  server = createWebServer({
    config,
    model,
    tools: writesOn ? { ...tools, pending: store } : tools,
    budget: new Budget(dir, config.dailyTokenCap),
    token: "test-token",
    ...(writesOn ? { writer, announcer: opts.announcer } : {}),
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  port = (server.address() as AddressInfo).port;
  TOKEN = server.token;
  return store;
}

beforeEach(async () => {
  dir = await mkdtemp(path.join(os.tmpdir(), "winston-webwrites-test-"));
});
afterEach(async () => {
  server?.closeAllConnections();
  await new Promise((r) => server?.close(r));
  await rm(dir, { recursive: true, force: true });
});

function raw(method: string, urlPath: string, headers: Record<string, string> = {}, body?: string) {
  return new Promise<{ status: number; body: string }>((resolve, reject) => {
    const req = http.request({ host: "127.0.0.1", port, method, path: urlPath, headers }, (res) => {
      let data = "";
      res.on("data", (c) => (data += c));
      res.on("end", () => resolve({ status: res.statusCode!, body: data }));
    });
    req.on("error", reject);
    if (body) req.write(body);
    req.end();
  });
}

const api = (extra: Record<string, string> = {}) => ({ "X-Agent-Token": TOKEN, "Content-Type": "application/json", ...extra });
const CONV = "conversation-1";
const chat = (message: string, conv = CONV) => raw("POST", "/api/chat", api(), JSON.stringify({ conversationId: conv, message }));
const post = (route: string, body: unknown, headers: Record<string, string> = api()) => raw("POST", route, headers, JSON.stringify(body));
const events = (body: string): Record<string, any>[] =>
  body.split("\n\n").filter((c) => c.startsWith("data: ")).map((c) => JSON.parse(c.slice(6)));
const doneOf = (body: string) => events(body).find((e) => e.type === "done")!;

describe("with changes switched off (the default)", () => {
  it("offers no propose tool, has no approve or reject, and shows no cards", async () => {
    const { model, toolNames } = scripted(say("hello"));
    await start(model, { writesOn: false });
    const res = await chat("hi");
    expect(doneOf(res.body).pending).toEqual([]);
    expect(toolNames[0]).not.toContain("propose_heating_target");
    expect((await post("/api/approve", { id: "00000000-0000-0000-0000-000000000000" })).status).toBe(404);
    expect((await post("/api/reject", { id: "00000000-0000-0000-0000-000000000000" })).status).toBe(404);
    const state = JSON.parse((await raw("GET", "/api/state", api())).body);
    expect(state.writes).toEqual({ enabled: false, usedToday: 0, cap: 0, paused: false });
  });
});

describe("proposing in the chat", () => {
  it("sends a card with the answer, and changes nothing", async () => {
    const { model, toolNames } = scripted(proposeCall(), say("It's waiting for your approval."));
    const store = await start(model);
    const res = await chat("set the office to 22");
    expect(toolNames[0]).toContain("propose_heating_target");

    const done = doneOf(res.body);
    expect(done.pending).toHaveLength(1);
    expect(done.pending[0]).toMatchObject({ kind: "heating.target", card: { title: "Set Office to 22 °C" } });
    expect(Object.keys(done.pending[0])).not.toContain("params"); // the page sees the card, not the parameters
    expect(writes).toEqual([]);
    expect(store.list()).toHaveLength(1);
    // the model is never given the id it would need to approve
    expect(JSON.stringify(events(res.body))).not.toContain(done.pending[0].id.slice(0, 8) + "X");
  });

  it("never puts the approval id where the model can read it", async () => {
    const { model, seen } = scripted(proposeCall(), say("waiting"), say("ok"));
    const store = await start(model);
    await chat("set the office to 22");
    const id = store.list()[0]!.id;
    await chat("thanks");
    expect(seen.join("")).not.toContain(id);
  });

  it("lists waiting cards in /api/state so a reload does not lose them", async () => {
    const { model } = scripted(proposeCall(), say("waiting"));
    await start(model);
    await chat("set the office to 22");
    const state = JSON.parse((await raw("GET", "/api/state", api())).body);
    expect(state.writes).toEqual({ enabled: true, usedToday: 0, cap: 10, paused: false });
    expect(state.pending).toHaveLength(1);
    expect(state.pending[0].card.lines[2]).toBe("Change: target 20 °C → 22 °C");
  });

  it("does not change anything because the model's text says approved", async () => {
    const { model } = scripted(proposeCall(), say("Approved and done! The heating is now 22."));
    await start(model);
    await chat("set the office to 22");
    expect(writes).toEqual([]); // only a page click can do it
  });
});

describe("approving", () => {
  it("makes the change once, reports it, and uses the daily allowance", async () => {
    const { model } = scripted(proposeCall(), say("waiting"));
    const store = await start(model);
    await chat("set the office to 22");
    const id = store.list()[0]!.id;
    const res = await post("/api/approve", { id });
    expect(res.status).toBe(200);
    const body = JSON.parse(res.body);
    expect(body.outcome).toEqual({ status: "done", message: "Sent: Office is now set to 22 °C in Winston. Hive can take a minute to show it on the radiator and in the Hive app." });
    expect(body.writes).toEqual({ enabled: true, usedToday: 1, cap: 10, paused: false });
    expect(writes).toEqual([{ id: "dev-office", target: 22 }]);
  });

  it("runs once even if the button is pressed several times at once", async () => {
    const { model } = scripted(proposeCall(), say("waiting"));
    const store = await start(model);
    await chat("set the office to 22");
    const id = store.list()[0]!.id;
    const results = await Promise.all([1, 2, 3].map(() => post("/api/approve", { id })));
    const outcomes = results.map((r) => JSON.parse(r.body).outcome.status);
    expect(outcomes.filter((s) => s === "done")).toHaveLength(1);
    expect(writes).toHaveLength(1);
  });

  it("refuses without the page token, from another site, and with bad ids or bodies", async () => {
    const { model } = scripted(proposeCall(), say("waiting"));
    const store = await start(model);
    await chat("set the office to 22");
    const id = store.list()[0]!.id;
    expect((await post("/api/approve", { id }, { "Content-Type": "application/json" })).status).toBe(401);
    expect((await post("/api/approve", { id }, api({ "X-Agent-Token": "wrong" }))).status).toBe(401);
    expect((await post("/api/approve", { id }, api({ Origin: "https://evil.example.com" }))).status).toBe(403);
    expect((await post("/api/approve", { id }, api({ "Sec-Fetch-Site": "cross-site" }))).status).toBe(403);
    expect((await raw("POST", "/api/approve", { "X-Agent-Token": TOKEN, "Content-Type": "text/plain" }, JSON.stringify({ id }))).status).toBe(415);
    expect((await post("/api/approve", { id: "../../x" })).status).toBe(400);
    expect((await post("/api/approve", {})).status).toBe(400);
    expect(writes).toEqual([]);
    expect(store.list()).toHaveLength(1); // still waiting
  });

  it("refuses an old card when the device has changed", async () => {
    const { model } = scripted(proposeCall(), say("waiting"));
    const hub = { "/api/heating": { connected: true, devices: [OFFICE] } };
    const store = await start(model, { hub });
    await chat("set the office to 22");
    hub["/api/heating"] = { connected: true, devices: [{ ...OFFICE, target: 17 }] };
    const res = await post("/api/approve", { id: store.list()[0]!.id });
    expect(JSON.parse(res.body).outcome).toMatchObject({ status: "refused", reason: "changed" });
    expect(writes).toEqual([]);
  });

  it("does nothing for an id that is not waiting", async () => {
    const { model } = scripted(say("x"));
    await start(model);
    const res = await post("/api/approve", { id: "00000000-0000-0000-0000-000000000000" });
    expect(JSON.parse(res.body).outcome).toMatchObject({ status: "refused" });
    expect(writes).toEqual([]);
  });
});

describe("rejecting and starting again", () => {
  it("reject removes the card and writes nothing", async () => {
    const { model } = scripted(proposeCall(), say("waiting"));
    const store = await start(model);
    await chat("set the office to 22");
    const id = store.list()[0]!.id;
    const res = await post("/api/reject", { id });
    expect(JSON.parse(res.body)).toEqual({ ok: true, message: "Rejected. Nothing was changed." });
    expect(store.list()).toHaveLength(0);
    expect(writes).toEqual([]);
    expect((await post("/api/approve", { id })).status).toBe(200); // answered, but refused
    expect(writes).toEqual([]);
  });

  it("New chat withdraws changes still waiting from that conversation", async () => {
    const { model } = scripted(proposeCall(), say("waiting"));
    const store = await start(model);
    await chat("set the office to 22");
    expect(store.list()).toHaveLength(1);
    await post("/api/new", { conversationId: CONV });
    expect(store.list()).toHaveLength(0);
  });
});

describe("what the model is told afterwards", () => {
  it("hears fixed wording about a rejection, with no free text from anywhere", async () => {
    const { model, seen } = scripted(proposeCall(), say("waiting"), say("ok"));
    const store = await start(model);
    await chat("set the office to 22");
    await post("/api/reject", { id: store.list()[0]!.id });
    await chat("what now?");
    expect(seen[2]).toContain("The user rejected your proposed change. Nothing was changed.");
    expect(seen[2]).toContain("Updates from the app, not written by the user");
  });

  it("hears that an approved change was made, without the device name or any hub text", async () => {
    const { model, seen } = scripted(proposeCall(), say("waiting"), say("ok"));
    const store = await start(model);
    await chat("set the office to 22");
    await post("/api/approve", { id: store.list()[0]!.id });
    await chat("did it work?");
    expect(seen[2]).toContain("approved your proposed change and it was sent to Hive");
    expect(seen[2]).not.toContain("Sent: Office");
  });

  it("is told once only", async () => {
    const { model, seen } = scripted(proposeCall(), say("waiting"), say("ok"), say("ok"));
    const store = await start(model);
    await chat("set the office to 22");
    await post("/api/reject", { id: store.list()[0]!.id });
    await chat("one");
    await chat("two");
    const lastUser = JSON.parse(seen[3]!).filter((m: { role: string }) => m.role === "user").pop();
    expect(JSON.stringify(lastUser)).not.toContain("rejected your proposed change");
  });
});

describe("the kill switch on the page", () => {
  it("the page can pause, and the state then says so", async () => {
    const { model } = scripted(say("x"));
    await start(model);
    const res = await post("/api/pause", {});
    expect(res.status).toBe(200);
    expect(JSON.parse(res.body)).toEqual({ ok: true, writes: { enabled: true, usedToday: 0, cap: 10, paused: true } });
    const state = JSON.parse((await raw("GET", "/api/state", api())).body);
    expect(state.writes.paused).toBe(true);
  });

  it("needs the page token like every other call, and does nothing when changes are off", async () => {
    const { model } = scripted(say("x"));
    await start(model, { writesOn: false });
    expect((await post("/api/pause", {}, { "Content-Type": "application/json" })).status).toBe(401);
    expect((await post("/api/pause", {})).status).toBe(404);
  });

  it("has no way to resume from the page", async () => {
    const { model } = scripted(say("x"));
    await start(model);
    await post("/api/pause", {});
    for (const route of ["/api/resume", "/api/unpause", "/api/pause/off"]) {
      expect((await post(route, {})).status).toBe(404);
    }
    expect(JSON.parse((await raw("GET", "/api/state", api())).body).writes.paused).toBe(true);
  });

  it("stops the model proposing, with a card-free answer", async () => {
    const { model, seen } = scripted(proposeCall(), say("I can't, changes are paused."));
    const store = await start(model);
    await post("/api/pause", {});
    const res = await chat("set the office to 22");
    expect(doneOf(res.body).pending).toEqual([]);
    expect(store.list()).toEqual([]);
    expect(seen[1]).toContain("paused"); // the model was told why
  });

  it("refuses an approval made before the pause, changes nothing, and tells the model in fixed words", async () => {
    const { model, seen } = scripted(proposeCall(), say("waiting"), say("ok"));
    const store = await start(model);
    await chat("set the office to 22");
    const id = store.list()[0]!.id;
    await post("/api/pause", {});
    const res = await post("/api/approve", { id });
    expect(JSON.parse(res.body).outcome).toMatchObject({ status: "refused", reason: "paused" });
    expect(writes).toEqual([]);
    await chat("any luck?");
    expect(seen[2]).toContain("PAUSED");
  });
});

describe("telling the person about a change", () => {
  it("announces an approved change once, and nothing for a proposal or a refusal", async () => {
    const notes: ChangeNote[] = [];
    const { model } = scripted(proposeCall(), say("waiting"));
    const store = await start(model, { announcer: { async announce(n) { notes.push(n); } } });
    await chat("set the office to 22");
    expect(notes).toEqual([]); // proposing is not a change
    await post("/api/approve", { id: store.list()[0]!.id });
    expect(notes).toEqual([{ status: "done", summary: "Office: target 22 °C" }]);
  });
});