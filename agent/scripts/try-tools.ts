// Calls each read tool directly against the hub and prints what the model would
// see. No model is involved, so it costs nothing. Use it to check the tools and
// their result sizes.
//
//   npm run demo-hub     (in another terminal)
//   $env:WINSTON_DIR = "$env:TEMP\winston-agent-demo\Winston"; $env:WINSTON_HUB_URL = "http://127.0.0.1:7384"
//   npx tsx scripts/try-tools.ts

import { loadConfig } from "../src/config.js";
import { createHubClient } from "../src/hub.js";
import { runTool } from "../src/tools/index.js";

const config = loadConfig();
const ctx = { hub: createHubClient(config), now: () => Math.floor(Date.now() / 1000) };

async function show(name: string, input: unknown = {}): Promise<unknown> {
  const out = await runTool(name, input, ctx);
  console.log(`\n=== ${name} ${JSON.stringify(input)}  (${out.content.length} chars${out.isError ? ", ERROR" : ""})`);
  console.log(out.content.length > 1500 ? out.content.slice(0, 1500) + " …" : out.content);
  return out.isError ? undefined : JSON.parse(out.content);
}

await show("get_overview");
const heating = (await show("get_heating")) as { devices?: { id: string }[] } | undefined;
const id = heating?.devices?.[0]?.id;
if (id) {
  await show("get_heating_history", { device_id: id, hours: 24 });
  await show("get_heating_week", { device_id: id });
}
await show("get_websites");
await show("get_github", { needs_my_review: true });
await show("get_github", { kind: "pr", limit: 2 });
await show("get_heating_history", { device_id: "x", hours: 99999 }); // should be rejected
await show("nope");
