import Anthropic from "@anthropic-ai/sdk";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ask, Conversation, explainError, type ModelClient } from "../src/agent.js";
import { Budget } from "../src/budget.js";
import type { Config } from "../src/config.js";
import { ctxWith } from "./helpers.js";

type Params = Parameters<ModelClient["create"]>[0];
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
  refusalFallback: true,
};

function reply(content: unknown[], stop: string, tokens = 100): Reply {
  return {
    id: "msg",
    type: "message",
    role: "assistant",
    model: "test-model",
    content,
    stop_reason: stop,
    usage: { input_tokens: tokens, output_tokens: 10 },
  } as unknown as Reply;
}

const text = (t: string) => ({ type: "text", text: t });
const toolUse = (id: string, name: string, input: unknown = {}) => ({ type: "tool_use", id, name, input });

/** A model that plays back a script and records what it was sent. */
function scripted(...steps: (Reply | Error)[]): ModelClient & { requests: Params[]; snapshots: string[] } {
  const requests: Params[] = [];
  const snapshots: string[] = [];
  let i = 0;
  return {
    requests,
    snapshots,
    async create(params) {
      requests.push(params);
      snapshots.push(JSON.stringify(params.messages)); // messages are mutated later, so keep a copy
      const step = steps[i++];
      if (!step) throw new Error("script ran out");
      if (step instanceof Error) throw step;
      return step;
    },
  };
}

let dir: string;
let budget: Budget;
beforeEach(async () => {
  dir = await mkdtemp(path.join(os.tmpdir(), "winston-agent-test-"));
  budget = new Budget(dir, config.dailyTokenCap);
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

const routes = { "/api/summary": { demo: true, modules: [{ id: "heating", level: "ok", headline: "20°", detail: "fine" }] } };
const deps = (model: ModelClient, overrides: Partial<Config> = {}) => ({
  model,
  config: { ...config, ...overrides },
  tools: ctxWith(routes),
  budget,
  clockText: () => "Wed 9 Dec 2026, 14:00",
});

describe("ask", () => {
  it("answers directly when no tool is needed", async () => {
    const model = scripted(reply([text("Hello.")], "end_turn"));
    const conv = new Conversation();
    const result = await ask(conv, "hi", deps(model));
    expect(result).toMatchObject({ status: "done", text: "Hello.", modelCalls: 1, toolCalls: 0 });
    expect(conv.messages).toHaveLength(2);
  });

  it("runs a tool, returns its result in one user message, then answers", async () => {
    const model = scripted(
      reply([text("Checking."), toolUse("t1", "get_overview"), toolUse("t2", "get_overview")], "tool_use"),
      reply([text("All fine.")], "end_turn"),
    );
    const conv = new Conversation();
    const result = await ask(conv, "anything wrong?", deps(model));
    expect(result).toMatchObject({ status: "done", text: "All fine.", modelCalls: 2, toolCalls: 2 });

    const second = JSON.parse(model.snapshots[1]!) as { role: string; content: unknown }[];
    const last = second[second.length - 1]!;
    expect(last.role).toBe("user");
    const blocks = last.content as { type: string; tool_use_id: string }[];
    expect(blocks.map((b) => b.type)).toEqual(["tool_result", "tool_result"]); // both together
    expect(blocks.map((b) => b.tool_use_id)).toEqual(["t1", "t2"]);
  });

  it("sends the time with the question, a stable system prompt, and only read-only tools", async () => {
    const model = scripted(reply([text("ok")], "end_turn"));
    await ask(new Conversation(), "what time is it?", deps(model));
    const req = model.requests[0]!;
    expect(JSON.stringify(req.messages[0])).toContain("Wed 9 Dec 2026, 14:00");
    expect(JSON.stringify(req.system)).not.toContain("2026"); // no date: keeps the cache valid
    expect(req.tools!.map((t) => (t as { name?: string }).name)).not.toContain("set_heating_target");
    expect(req.betas).toContain("server-side-fallback-2026-07-01");
    expect(req.fallbacks).toBe("default");
  });

  it("can turn the refusal fallback off", async () => {
    const model = scripted(reply([text("ok")], "end_turn"));
    await ask(new Conversation(), "hi", deps(model, { refusalFallback: false }));
    expect(model.requests[0]!.betas).toBeUndefined();
    expect(model.requests[0]!.fallbacks).toBeUndefined();
  });

  it("gives the model a tool error it can recover from", async () => {
    const model = scripted(reply([toolUse("t1", "get_heating_history", { device_id: "a", hours: 0 })], "tool_use"), reply([text("Sorry.")], "end_turn"));
    const conv = new Conversation();
    const result = await ask(conv, "history", deps(model));
    expect(result.status).toBe("done");
    expect(model.snapshots[1]).toContain("is_error");
  });

  it("stops at the turn cap and forgets the failed request", async () => {
    const model = scripted(...Array.from({ length: 10 }, (_, i) => reply([toolUse(`t${i}`, "get_overview")], "tool_use")));
    const conv = new Conversation();
    const result = await ask(conv, "loop forever", deps(model, { maxTurns: 3 }));
    expect(result.status).toBe("turn_cap");
    expect(result.modelCalls).toBe(3);
    expect(conv.messages).toEqual([]); // history stays valid for the next question
  });

  it("stops before calling the model once the per-request cap is reached", async () => {
    const model = scripted(
      reply([toolUse("t1", "get_overview")], "tool_use", 9_000),
      reply([text("never")], "end_turn"),
    );
    const result = await ask(new Conversation(), "big", deps(model, { perRequestTokenCap: 5_000 }));
    expect(result.status).toBe("request_cap");
    expect(model.requests).toHaveLength(1);
  });

  it("does not call the model at all when the daily budget is spent", async () => {
    await budget.record(config.dailyTokenCap);
    const model = scripted(reply([text("never")], "end_turn"));
    const conv = new Conversation();
    const result = await ask(conv, "hi", deps(model));
    expect(result.status).toBe("daily_cap");
    expect(model.requests).toHaveLength(0);
    expect(conv.messages).toEqual([]);
  });

  it("records every call's tokens against the daily budget", async () => {
    const model = scripted(reply([toolUse("t1", "get_overview")], "tool_use", 200), reply([text("ok")], "end_turn", 300));
    await ask(new Conversation(), "x", deps(model));
    expect(await budget.usedToday()).toBe(200 + 10 + 300 + 10);
  });

  it("handles a refusal without leaving it in the history", async () => {
    const model = scripted(reply([], "refusal"));
    const conv = new Conversation();
    const result = await ask(conv, "x", deps(model));
    expect(result.status).toBe("refused");
    expect(conv.messages).toEqual([]);
  });

  it("flags an answer that was cut off by the output limit", async () => {
    const model = scripted(reply([text("Part one")], "max_tokens"));
    const result = await ask(new Conversation(), "x", deps(model));
    expect(result.status).toBe("cut_off");
    expect(result.text).toContain("cut off");
  });

  it("turns an API failure into advice and rolls the history back", async () => {
    const authError = new Anthropic.AuthenticationError(401, { error: { message: "bad" } }, "bad", new Headers());
    const model = scripted(authError);
    const conv = new Conversation();
    const result = await ask(conv, "x", deps(model));
    expect(result.status).toBe("error");
    expect(result.text).toContain("ant auth login");
    expect(conv.messages).toEqual([]);
  });

  it("keeps earlier questions so follow-ups have context", async () => {
    const model = scripted(reply([text("A.")], "end_turn"), reply([text("B.")], "end_turn"));
    const conv = new Conversation();
    await ask(conv, "first", deps(model));
    await ask(conv, "second", deps(model));
    expect(conv.messages).toHaveLength(4);
    expect(model.snapshots[1]).toContain("first");
  });
});

describe("explainError", () => {
  it("shows the API's own message for credit problems", () => {
    const err = new Anthropic.BadRequestError(400, { error: { message: "Your credit balance is too low" } }, "Your credit balance is too low", new Headers());
    expect(explainError(err)).toContain("credit balance is too low");
  });

  it("points at sign-in when no credential is found", () => {
    expect(explainError(new Error("Could not resolve authentication method"))).toContain("ant auth login");
  });
});
