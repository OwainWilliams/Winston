// The tool registry. The model sees `toolDefinitions`; `runTool` validates what it
// sent, runs the tool and turns every outcome (including failure) into text the
// model can read.

import type Anthropic from "@anthropic-ai/sdk";
import { z } from "zod";
import { HubError } from "../hub.js";
import { getGithub } from "./github.js";
import { getHeating, getHeatingHistory, getHeatingWeek } from "./heating.js";
import { getOverview } from "./overview.js";
import type { Tool, ToolContext } from "./types.js";
import { capText } from "./util.js";
import { getWebsites } from "./websites.js";

/** Read-only tools. Milestone 3 adds approval-gated write tools in a separate list. */
export const readTools: Tool[] = [
  getOverview,
  getHeating,
  getHeatingHistory,
  getHeatingWeek,
  getWebsites,
  getGithub,
];

const byName = new Map(readTools.map((t) => [t.name, t]));

function inputSchema(tool: Tool): Anthropic.Beta.BetaTool.InputSchema {
  const { $schema: _ignored, ...schema } = z.toJSONSchema(tool.schema, { io: "input" }) as Record<string, unknown>;
  return schema as Anthropic.Beta.BetaTool.InputSchema;
}

export const toolDefinitions: Anthropic.Beta.BetaTool[] = readTools.map((t) => ({
  name: t.name,
  description: t.description,
  input_schema: inputSchema(t),
}));

export interface ToolOutcome {
  content: string;
  isError: boolean;
}

export async function runTool(name: string, rawInput: unknown, ctx: ToolContext): Promise<ToolOutcome> {
  const tool = byName.get(name);
  if (!tool) {
    return { content: `Error: there is no tool called "${name}".`, isError: true };
  }
  const parsed = tool.schema.safeParse(rawInput ?? {});
  if (!parsed.success) {
    const problems = parsed.error.issues.map((i) => `${i.path.join(".") || "input"}: ${i.message}`).join("; ");
    return { content: `Error: invalid input for ${name} (${problems}).`, isError: true };
  }
  try {
    const result = await tool.run(parsed.data, ctx);
    return { content: capText(JSON.stringify(result)), isError: false };
  } catch (err) {
    const message = err instanceof HubError ? err.message : "The tool failed unexpectedly.";
    return { content: `Error: ${message}`, isError: true };
  }
}
