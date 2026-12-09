// Terminal chat with the Winston agent (milestone 1: read-only).
//
//   npm start                    chat; /new starts over, /usage shows today's tokens, /exit quits
//   npm start -- "is the heating on?"   ask one question and exit
//   npm start -- --model claude-haiku-5-5 "..."   use another model for this run

import { createInterface } from "node:readline/promises";
import { Conversation, ask, createModelClient, type AgentEvent } from "./agent.js";
import { Budget } from "./budget.js";
import { loadConfig } from "./config.js";
import { createHubClient } from "./hub.js";
import { createLogger } from "./log.js";

const dim = (s: string) => `\x1b[2m${s}\x1b[0m`;
const k = (n: number) => (n >= 1000 ? `${(n / 1000).toFixed(1)}k` : String(n));

function parseArgs(argv: string[]): { model?: string; question?: string } {
  const out: { model?: string; question?: string } = {};
  const rest: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === "--model") out.model = argv[++i];
    else rest.push(arg);
  }
  if (rest.length) out.question = rest.join(" ");
  return out;
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  const config = loadConfig();
  if (args.model) config.model = args.model;

  const budget = new Budget(config.agentDir, config.dailyTokenCap);
  const log = createLogger(config.agentDir);
  const model = createModelClient();
  const hub = createHubClient(config);
  const tools = { hub, now: () => Math.floor(Date.now() / 1000) };

  const onEvent = (e: AgentEvent) => {
    if (e.type === "tool") {
      const input = JSON.stringify(e.input);
      console.log(dim(`  · ${e.name}${input === "{}" ? "" : " " + input}${e.isError ? "  (failed)" : ""}`));
    }
  };

  const conv = new Conversation();

  async function one(question: string): Promise<void> {
    const result = await ask(conv, question, { model, config, tools, budget, log, onEvent });
    console.log("\n" + result.text + "\n");
    const used = await budget.usedToday();
    console.log(
      dim(
        `(${result.modelCalls} model ${result.modelCalls === 1 ? "call" : "calls"}, ${k(result.tokens)} tokens · ` +
          `${k(used)} of ${k(budget.cap)} today)`,
      ),
    );
    if (result.lastInputTokens > 40_000) {
      console.log(dim("This conversation is getting long and costs more each turn. Type /new to start fresh."));
    }
  }

  if (args.question) {
    await one(args.question);
    return;
  }

  console.log(`Winston agent · ${config.model} · read-only · /new, /usage, /exit`);
  console.log(dim(`hub ${config.hubUrl} · daily cap ${k(config.dailyTokenCap)} tokens\n`));
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  for (;;) {
    let line: string;
    try {
      line = (await rl.question("you> ")).trim();
    } catch {
      break; // input closed
    }
    if (!line) continue;
    if (line === "/exit" || line === "/quit") break;
    if (line === "/new") {
      conv.messages = [];
      console.log(dim("Started a new conversation.\n"));
      continue;
    }
    if (line === "/usage") {
      console.log(dim(`${k(await budget.usedToday())} of ${k(budget.cap)} tokens used today\n`));
      continue;
    }
    await one(line);
  }
  rl.close();
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : err);
  process.exitCode = 1;
});
