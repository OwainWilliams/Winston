// Starts the web chat: `npm run web`, then open http://localhost:7375
//
// Listens on this PC only. The port can be changed with WINSTON_AGENT_PORT.

import { createModelClient } from "./agent.js";
import { Budget } from "./budget.js";
import { loadConfig } from "./config.js";
import { createHubClient } from "./hub.js";
import { createLogger } from "./log.js";
import { createWebServer } from "./web/server.js";

const config = loadConfig();
const port = Number(process.env.WINSTON_AGENT_PORT) || 7375;

const server = createWebServer({
  config,
  model: createModelClient(),
  tools: { hub: createHubClient(config), now: () => Math.floor(Date.now() / 1000) },
  budget: new Budget(config.agentDir, config.dailyTokenCap),
  log: createLogger(config.agentDir),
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
  console.log(`Winston agent (read-only) · ${config.model}`);
  console.log(`Open http://localhost:${port}   (this PC only; Ctrl+C to stop)`);
  console.log(`Hub ${config.hubUrl} · daily cap ${config.dailyTokenCap.toLocaleString("en-GB")} tokens`);
});
