// Starts the web chat: `npm run web`, then open http://localhost:7375
//
// Listens on this PC only. The port can be changed with WINSTON_AGENT_PORT.
//
// Read-only by default. To let the agent PROPOSE heating changes (which you then approve or
// reject on a card in the page), start it with WINSTON_AGENT_WRITES=on. Nothing is ever
// changed without your click. WINSTON_AGENT_WRITE_CAP sets the daily limit (default 10).
//
// Kill switch: while a file called `writes-paused` exists in the agent folder, no change can be
// proposed or approved (the page's Pause button creates it; the add-on's Resume button deletes it).
// Every attempted change is recorded in `changes.json` and shown as a Windows notification
// (WINSTON_AGENT_NOTIFY=off turns the notification off).

import { createModelClient } from "./agent.js";
import { Budget } from "./budget.js";
import { loadConfig } from "./config.js";
import { createHeatingWriterFor } from "./heating-write.js";
import { createHubClient } from "./hub.js";
import { createLogger } from "./log.js";
import { createAnnouncer } from "./notify.js";
import { DEFAULT_WRITE_CAP, PendingStore } from "./pending.js";
import { createWebServer } from "./web/server.js";

const config = loadConfig();
const port = Number(process.env.WINSTON_AGENT_PORT) || 7375;
const log = createLogger(config.agentDir);
const writes = process.env.WINSTON_AGENT_WRITES === "on";
const writeCap = Number(process.env.WINSTON_AGENT_WRITE_CAP);

const server = createWebServer({
  config,
  model: createModelClient(),
  tools: {
    hub: createHubClient(config),
    now: () => Math.floor(Date.now() / 1000),
    ...(writes
      ? { pending: new PendingStore({ dir: config.agentDir, dailyCap: writeCap > 0 ? writeCap : DEFAULT_WRITE_CAP, log }) }
      : {}),
  },
  budget: new Budget(config.agentDir, config.dailyTokenCap),
  log,
  ...(writes ? { writer: createHeatingWriterFor(config), announcer: createAnnouncer({ dir: config.agentDir }) } : {}),
});

server.on("error", (err: NodeJS.ErrnoException) => {
  if (err.code === "EADDRINUSE") {
    console.error(`Port ${port} is already in use. Is the Winston agent already running? Use WINSTON_AGENT_PORT to pick another.`);
  } else {
    console.error(err.message);
  }
  process.exit(1);
});

server.listen(port, "127.0.0.1", () => {
  console.log(`Winston agent (${writes ? "can propose heating changes: you approve each one" : "read-only"}) · ${config.model}`);
  console.log(`Open http://localhost:${port}   (this PC only; Ctrl+C to stop)`);
  console.log(`Hub ${config.hubUrl} · daily cap ${config.dailyTokenCap.toLocaleString("en-GB")} tokens`);
});
