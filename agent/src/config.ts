// Settings for the agent. Everything has a safe default; environment variables
// override it so tests and the demo hub can point somewhere else.
//
// Nothing secret lives here. The Anthropic credential comes from `ant auth login`
// (picked up by the SDK), and the hub token is read from the hub's data folder.

import os from "node:os";
import path from "node:path";

export interface Config {
  /** Where the Winston hub listens. */
  hubUrl: string;
  /** Winston's data folder (holds `hub-token`). */
  winstonDir: string;
  /** The agent's own folder for logs and usage (inside the Winston data folder). */
  agentDir: string;
  /** Model used for chat. */
  model: string;
  /** Output cap for a single model call. */
  maxOutputTokens: number;
  /** Most model calls (turns) in one request. */
  maxTurns: number;
  /** Most tokens (input + output) one request may use. */
  perRequestTokenCap: number;
  /** Most tokens (input + output) per calendar day, across all requests. */
  dailyTokenCap: number;
  /** Thinking depth: lower is cheaper. */
  effort: "low" | "medium" | "high";
  /** Retry on a policy refusal with a fallback model, server side. */
  refusalFallback: boolean;
}

function intEnv(name: string, fallback: number): number {
  const raw = process.env[name];
  const n = raw === undefined ? NaN : Number(raw);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : fallback;
}

function defaultWinstonDir(): string {
  // The hub uses os.UserConfigDir()/Winston, which is %APPDATA%\Winston on Windows.
  const base =
    process.env.APPDATA ??
    (process.platform === "darwin"
      ? path.join(os.homedir(), "Library", "Application Support")
      : (process.env.XDG_CONFIG_HOME ?? path.join(os.homedir(), ".config")));
  return path.join(base, "Winston");
}

export function loadConfig(): Config {
  const winstonDir = process.env.WINSTON_DIR ?? defaultWinstonDir();
  const effort = process.env.WINSTON_AGENT_EFFORT;
  return {
    hubUrl: (process.env.WINSTON_HUB_URL ?? "http://127.0.0.1:7374").replace(/\/+$/, ""),
    winstonDir,
    agentDir: path.join(winstonDir, "agent"),
    model: process.env.WINSTON_AGENT_MODEL ?? "claude-sonnet-5-5",
    maxOutputTokens: intEnv("WINSTON_AGENT_MAX_OUTPUT", 4096),
    maxTurns: intEnv("WINSTON_AGENT_MAX_TURNS", 10),
    perRequestTokenCap: intEnv("WINSTON_AGENT_REQUEST_CAP", 60_000),
    dailyTokenCap: intEnv("WINSTON_AGENT_DAILY_CAP", 300_000),
    effort: effort === "low" || effort === "high" ? effort : "medium",
    refusalFallback: process.env.WINSTON_AGENT_FALLBACK !== "off",
  };
}
