// Entry point for the Winston add-on (see addon-briefing/). Prints ONE JSON object to
// standard output and nothing else, which is what Winston expects from an add-on.

import { createModelClient } from "./agent.js";
import { Budget } from "./budget.js";
import { makeBriefing, type Card } from "./briefing.js";
import { loadConfig } from "./config.js";
import { createHubClient } from "./hub.js";
import { createLogger } from "./log.js";

function print(card: Card | { headline: string; detail: string; level: "warn" }): void {
  process.stdout.write(JSON.stringify(card) + "\n");
}

try {
  const config = loadConfig();
  const card = await makeBriefing({
    config,
    model: createModelClient(),
    tools: { hub: createHubClient(config), now: () => Math.floor(Date.now() / 1000) },
    budget: new Budget(config.agentDir, config.dailyTokenCap),
    log: createLogger(config.agentDir),
    action: process.env.WINSTON_ACTION || undefined,
    refreshHours: process.env.WINSTON_SETTING_REFRESH_HOURS || undefined,
  });
  print(card);
} catch (err) {
  // makeBriefing handles its own failures; this is the last resort so the add-on
  // still prints valid JSON.
  print({ headline: "Briefing unavailable", detail: err instanceof Error ? err.message : "Unexpected error", level: "warn" });
}
