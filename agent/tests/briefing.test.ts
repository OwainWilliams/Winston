import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { ModelClient } from "../src/agent.js";
import { Budget } from "../src/budget.js";
import { BRIEFING_MODEL, makeBriefing, plain, type BriefingDeps } from "../src/briefing.js";
import type { Config } from "../src/config.js";
import { HubError } from "../src/hub.js";
import { ctxWith, NOW } from "./helpers.js";

type Reply = Awaited<ReturnType<ModelClient["create"]>>;

const reply = (content: unknown[], stop: string): Reply =>
  ({ id: "m", type: "message", role: "assistant", model: "t", content, stop_reason: stop, usage: { input_tokens: 100, output_tokens: 10 } }) as unknown as Reply;

const text = (t: string) => ({ type: "text", text: t });
const toolUse = (id: string) => ({ type: "tool_use", id, name: "get_overview", input: {} });

function scripted(...steps: (Reply | Error)[]) {
  const requests: Parameters<ModelClient["create"]>[0][] = [];
  let i = 0;
  const model: ModelClient = {
    async create(params) {
      requests.push(params);
      const step = steps[i++];
      if (!step) throw new Error("script ran out");
      if (step instanceof Error) throw step;
      return step;
    },
  };
  return { model, requests };
}

const summary = (levels: string[]) => ({
  demo: false,
  modules: levels.map((level, i) => ({ id: `m${i}`, level, headline: "h", detail: "d" })),
});

let dir: string;
let config: Config;
let budget: Budget;
beforeEach(async () => {
  dir = await mkdtemp(path.join(os.tmpdir(), "winston-briefing-test-"));
  config = {
    hubUrl: "http://hub", winstonDir: dir, agentDir: dir, model: "chat-model", maxOutputTokens: 1000,
    maxTurns: 10, perRequestTokenCap: 60_000, dailyTokenCap: 100_000, effort: "high", refusalFallback: false,
  };
  budget = new Budget(dir, config.dailyTokenCap);
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

function deps(model: ModelClient, levels: string[], extra: Partial<BriefingDeps> = {}, now = NOW): BriefingDeps {
  const tools = ctxWith({ "/api/summary": summary(levels) });
  tools.now = () => now;
  return { config, model, tools, budget, ...extra };
}

const THREE_LINES = "- The portal is down.\n- A battery is low.\n- One PR waits for you.";

describe("makeBriefing", () => {
  it("writes a briefing when there is none, with level and headline from Winston's status", async () => {
    const { model, requests } = scripted(reply([toolUse("t1")], "tool_use"), reply([text(THREE_LINES)], "end_turn"));
    const card = await makeBriefing(deps(model, ["bad", "warn", "ok"]));
    expect(card.level).toBe("bad");
    expect(card.headline).toBe("2 things need attention");
    expect(card.blocks).toEqual([{ type: "text", title: "Briefing", text: THREE_LINES }]);
    expect(card.actions).toEqual([{ id: "refresh", label: "Refresh now" }]);
    expect(card.detail).toMatch(/^Updated \d\d:\d\d$/);
    expect(requests[0]!.model).toBe(BRIEFING_MODEL); // the cheap model, not the chat model
    expect(requests[0]!.output_config).toEqual({ effort: "low" });
  });

  it("says all clear when nothing needs attention", async () => {
    const { model } = scripted(reply([text("- Everything is fine.")], "end_turn"));
    const card = await makeBriefing(deps(model, ["ok", "ok", "off"]));
    expect(card).toMatchObject({ headline: "All clear", level: "ok" });
  });

  it("does not count its own card, and hides it from the model", async () => {
    const tools = ctxWith({
      "/api/summary": {
        demo: false,
        modules: [
          { id: "heating", title: "Heating", level: "warn", headline: "h", detail: "d" },
          { id: "addon-briefing", title: "Briefing", level: "warn", headline: "old", detail: "d" },
        ],
      },
    });
    tools.now = () => NOW;
    let seenByModel = "";
    const model: ModelClient = {
      async create(params) {
        seenByModel = JSON.stringify(params.messages);
        return params.messages.length === 1
          ? reply([toolUse("t1")], "tool_use")
          : reply([text("- ok")], "end_turn");
      },
    };
    const card = await makeBriefing({ config, model, tools, budget });
    expect(card.headline).toBe("1 thing needs attention");
    expect(seenByModel).toContain("heating");
    expect(seenByModel).not.toContain("addon-briefing");
  });

  it("uses singular for one thing", async () => {
    const { model } = scripted(reply([text("- x")], "end_turn"));
    expect((await makeBriefing(deps(model, ["warn", "ok"]))).headline).toBe("1 thing needs attention");
  });

  it("makes NO model call while the saved briefing is fresh", async () => {
    const first = scripted(reply([text(THREE_LINES)], "end_turn"));
    await makeBriefing(deps(first.model, ["warn"]));

    const second = scripted(); // would throw if called
    const card = await makeBriefing(deps(second.model, ["warn"], {}, NOW + 3600)); // an hour later
    expect(second.requests).toHaveLength(0);
    expect(card.blocks[0]!.text).toBe(THREE_LINES);
    expect(card.level).toBe("warn");
  });

  it("writes a new one once the saved one is older than the refresh setting", async () => {
    await makeBriefing(deps(scripted(reply([text("- old")], "end_turn")).model, ["ok"]));
    const next = scripted(reply([text("- new")], "end_turn"));
    const card = await makeBriefing(deps(next.model, ["ok"], { refreshHours: "2" }, NOW + 3 * 3600));
    expect(next.requests).toHaveLength(1);
    expect(card.blocks[0]!.text).toBe("- new");
  });

  it("falls back to 6 hours for a silly setting", async () => {
    await makeBriefing(deps(scripted(reply([text("- old")], "end_turn")).model, ["ok"]));
    const next = scripted();
    await makeBriefing(deps(next.model, ["ok"], { refreshHours: "banana" }, NOW + 5 * 3600));
    expect(next.requests).toHaveLength(0);
    const later = scripted(reply([text("- again")], "end_turn"));
    await makeBriefing(deps(later.model, ["ok"], { refreshHours: "0" }, NOW + 7 * 3600));
    expect(later.requests).toHaveLength(1);
  });

  it("refreshes straight away when the Refresh button is pressed", async () => {
    await makeBriefing(deps(scripted(reply([text("- old")], "end_turn")).model, ["ok"]));
    const next = scripted(reply([text("- fresh")], "end_turn"));
    const card = await makeBriefing(deps(next.model, ["ok"], { action: "refresh" }, NOW + 60));
    expect(next.requests).toHaveLength(1);
    expect(card.blocks[0]!.text).toBe("- fresh");
  });

  it("strips markdown the model slips in", async () => {
    const { model } = scripted(reply([text("**Portal** is `down`\n* battery low\n## Heading")], "end_turn"));
    const card = await makeBriefing(deps(model, ["bad"]));
    expect(card.blocks[0]!.text).toBe("Portal is down\n- battery low\nHeading");
    expect(plain("**a**")).toBe("a");
  });

  it("keeps the last briefing, with a warning, when a refresh fails", async () => {
    await makeBriefing(deps(scripted(reply([text("- old news")], "end_turn")).model, ["bad"]));
    const broken = scripted(new Error("boom"));
    const card = await makeBriefing(deps(broken.model, ["bad"], { action: "refresh" }, NOW + 60));
    expect(card.blocks[0]!.text).toBe("- old news");
    expect(card.detail).toMatch(/Couldn't refresh/);
    expect(card.level).toBe("bad");
  });

  it("explains when there is no briefing and the hub is down", async () => {
    const tools = ctxWith({});
    tools.hub.get = async () => {
      throw new HubError("Winston doesn't seem to be running (no hub-token found). Start Winston and try again.");
    };
    const card = await makeBriefing({ config, model: scripted().model, tools, budget });
    expect(card).toMatchObject({ headline: "Briefing unavailable", level: "warn", blocks: [] });
    expect(card.detail).toContain("Winston doesn't seem to be running");
  });

  it("does not write a briefing when the daily budget is spent", async () => {
    await budget.record(config.dailyTokenCap);
    const { model, requests } = scripted();
    const card = await makeBriefing(deps(model, ["ok"]));
    expect(requests).toHaveLength(0);
    expect(card.headline).toBe("Briefing unavailable");
    expect(card.detail).toMatch(/token limit/);
  });

  it("ignores a corrupt saved file", async () => {
    await writeFile(path.join(dir, "briefing.json"), "{nope");
    const { model } = scripted(reply([text("- ok")], "end_turn"));
    const card = await makeBriefing(deps(model, ["ok"]));
    expect(card.headline).toBe("All clear");
  });

  it("saves what it wrote so the next run can reuse it", async () => {
    const { model } = scripted(reply([text("- saved")], "end_turn"));
    await makeBriefing(deps(model, ["warn"]));
    const saved = JSON.parse(await readFile(path.join(dir, "briefing.json"), "utf8"));
    expect(saved).toMatchObject({ generated: NOW, text: "- saved", level: "warn", headline: "1 thing needs attention" });
  });

  it("always produces a card Winston can read: a headline and valid JSON", async () => {
    const { model } = scripted(reply([text("- x")], "end_turn"));
    const card = await makeBriefing(deps(model, ["ok"]));
    const roundTrip = JSON.parse(JSON.stringify(card));
    expect(typeof roundTrip.headline).toBe("string");
    expect(["ok", "warn", "bad"]).toContain(roundTrip.level);
  });
});
