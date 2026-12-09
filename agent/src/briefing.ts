// The briefing: a short summary of the house, sites and GitHub for a Winston home
// card. Winston runs add-ons on a timer, so this MUST NOT call the model every time:
// the last briefing is kept on disk and only replaced when it is old, or when the
// user presses "Refresh now". Running with a fresh briefing costs nothing.
//
// Everything the add-on prints is built here as one object (see docs/ADDONS.md for
// the format Winston reads).

import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { ask, Conversation, type ModelClient } from "./agent.js";
import type { Budget } from "./budget.js";
import type { Config } from "./config.js";
import { HubError } from "./hub.js";
import { nullLogger, type Logger } from "./log.js";
import type { ToolContext } from "./tools/types.js";

export type Level = "ok" | "warn" | "bad";

export interface Card {
  headline: string;
  detail: string;
  level: Level;
  actions: { id: string; label: string }[];
  blocks: { type: "text"; title: string; text: string }[];
}

interface Saved {
  generated: number; // unix seconds
  text: string;
  level: Level;
  headline: string;
}

export interface BriefingDeps {
  config: Config;
  model: ModelClient;
  tools: ToolContext;
  budget: Budget;
  log?: Logger;
  /** What Winston passed in: the pressed button (if any) and the "hours between briefings" setting. */
  action?: string;
  refreshHours?: string;
}

export const DEFAULT_REFRESH_HOURS = 6;
export const BRIEFING_MODEL = "claude-haiku-5-5";

const QUESTION =
  "Write my briefing for the Winston home screen. Use get_overview first, then look closer at any " +
  "area that is warn or bad. Plain text only: no markdown, no asterisks, no headings. At most 5 " +
  "lines, each starting with '- '. Problems first. If everything is fine, say so in one line. No greeting.";

function hoursFrom(setting: string | undefined): number {
  const n = Number(setting);
  return Number.isFinite(n) && n >= 1 ? Math.min(n, 48) : DEFAULT_REFRESH_HOURS;
}

const timeOf = (unix: number) =>
  new Date(unix * 1000).toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit", hour12: false });

/** Winston draws text blocks as plain text, so strip any markdown the model slipped in. */
export function plain(text: string): string {
  return text
    .replace(/\*\*([^*]+)\*\*/g, "$1")
    .replace(/`([^`]+)`/g, "$1")
    .replace(/^\s*[*•]\s+/gm, "- ")
    .replace(/^#+\s*/gm, "")
    .trim();
}

function card(saved: Saved, detail: string, level: Level = saved.level): Card {
  return {
    headline: saved.headline,
    detail,
    level,
    actions: [{ id: "refresh", label: "Refresh now" }],
    blocks: [{ type: "text", title: "Briefing", text: saved.text }],
  };
}

/** A card for when there is nothing good to show. */
function problem(headline: string, detail: string): Card {
  return { headline, detail, level: "warn", actions: [{ id: "refresh", label: "Try again" }], blocks: [] };
}

async function load(file: string): Promise<Saved | undefined> {
  try {
    const s = JSON.parse(await readFile(file, "utf8")) as Partial<Saved>;
    if (typeof s.generated === "number" && typeof s.text === "string" && typeof s.headline === "string" && (s.level === "ok" || s.level === "warn" || s.level === "bad")) {
      return s as Saved;
    }
  } catch {
    // none yet, or unreadable: treat as no briefing
  }
  return undefined;
}

interface Summary {
  modules?: { id: string; level: string }[];
}

/**
 * This add-on's own card in Winston's summary. It must be left out of the status and out of
 * what the model sees, or the briefing counts itself ("3 things need attention" when there
 * are 2) and then talks about itself.
 */
export const OWN_MODULE_ID = "addon-briefing";

/** Level and headline come straight from Winston's own status, not from the model. */
export function statusFrom(summary: Summary): { level: Level; headline: string } {
  const levels = (summary.modules ?? []).filter((m) => m.id !== OWN_MODULE_ID).map((m) => m.level);
  const bad = levels.filter((l) => l === "bad").length;
  const warn = levels.filter((l) => l === "warn").length;
  const n = bad + warn;
  return {
    level: bad ? "bad" : warn ? "warn" : "ok",
    headline: n === 0 ? "All clear" : `${n} ${n === 1 ? "thing needs" : "things need"} attention`,
  };
}

export async function makeBriefing(deps: BriefingDeps): Promise<Card> {
  const { config, tools } = deps;
  const log = deps.log ?? nullLogger;
  const file = path.join(config.agentDir, "briefing.json");
  const now = tools.now();
  const saved = await load(file);
  const maxAge = hoursFrom(deps.refreshHours) * 3600;

  if (saved && deps.action !== "refresh" && now - saved.generated < maxAge) {
    return card(saved, `Updated ${timeOf(saved.generated)}`);
  }

  // Needs a new briefing. If anything goes wrong, show the last good one with a warning.
  const fallback = (why: string): Card =>
    saved
      ? card(saved, `Couldn't refresh (${why}). Showing the briefing from ${timeOf(saved.generated)}.`, saved.level === "bad" ? "bad" : "warn")
      : problem("Briefing unavailable", why);

  let status: { level: Level; headline: string };
  try {
    status = statusFrom(await tools.hub.get<Summary>("/api/summary"));
  } catch (err) {
    return fallback(err instanceof HubError ? err.message : "Winston didn't answer");
  }

  const result = await ask(
    new Conversation(),
    QUESTION,
    {
      model: deps.model,
      config: { ...config, model: BRIEFING_MODEL, effort: "low", maxTurns: 6, perRequestTokenCap: 30_000 },
      tools: { ...tools, excludeModules: [OWN_MODULE_ID] },
      budget: deps.budget,
      log,
    },
  );
  await log.log("briefing", { status: result.status, tokens: result.tokens });
  if (result.status !== "done") return fallback(result.text);

  const fresh: Saved = { generated: now, text: plain(result.text), level: status.level, headline: status.headline };
  try {
    await mkdir(config.agentDir, { recursive: true });
    await writeFile(file, JSON.stringify(fresh), "utf8");
  } catch {
    // Not being able to save only means the next run asks again.
  }
  return card(fresh, `Updated ${timeOf(now)}`);
}
