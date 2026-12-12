// The tool registry. The model sees `toolDefinitions` (plus the write tools when changes are
// switched on); `runTool` validates what it sent, runs the tool and turns every outcome
// (including failure) into text the model can read.

import type Anthropic from "@anthropic-ai/sdk";
import { z } from "zod";
import { HubError } from "../hub.js";
import { getGithub } from "./github.js";
import { getHeating, getHeatingHistory, getHeatingWeek } from "./heating.js";
import { getOverview } from "./overview.js";
import { proposeHeatingBoost, proposeHeatingMode, proposeHeatingTarget } from "./propose.js";
import { ToolRefusal, type Tool, type ToolContext } from "./types.js";
import { capText } from "./util.js";
import { getWebsites } from "./websites.js";

/** Read-only tools: always available. */
export const readTools: Tool[] = [
  getOverview,
  getHeating,
  getHeatingHistory,
  getHeatingWeek,
  getWebsites,
  getGithub,
];

/**
 * Tools that propose a change for the user to approve. They never change anything themselves,
 * and are offered and runnable only when the context has a pending store (writes switched on).
 */
export const writeTools: Tool[] = [proposeHeatingTarget, proposeHeatingBoost, proposeHeatingMode];

const readByName = new Map(readTools.map((t) => [t.name, t]));
const writeByName = new Map(writeTools.map((t) => [t.name, t]));

function inputSchema(tool: Tool): Anthropic.Beta.BetaTool.InputSchema {
  const { $schema: _ignored, ...schema } = z.toJSONSchema(tool.schema, { io: "input" }) as Record<string, unknown>;
  return schema as Anthropic.Beta.BetaTool.InputSchema;
}

const define = (t: Tool): Anthropic.Beta.BetaTool => ({
  name: t.name,
  description: t.description,
  input_schema: inputSchema(t),
});

/** The read-only definitions. */
export const toolDefinitions: Anthropic.Beta.BetaTool[] = readTools.map(define);
const writeDefinitions: Anthropic.Beta.BetaTool[] = writeTools.map(define);

/** What to offer the model for this context: the write tools appear only if writes are on. */
export function definitionsFor(ctx: Pick<ToolContext, "pending">): Anthropic.Beta.BetaTool[] {
  return ctx.pending ? [...toolDefinitions, ...writeDefinitions] : toolDefinitions;
}

export interface ToolOutcome {
  content: string;
  isError: boolean;
}

export async function runTool(name: string, rawInput: unknown, ctx: ToolContext): Promise<ToolOutcome> {
  const tool = readByName.get(name) ?? (ctx.pending ? writeByName.get(name) : undefined);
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
    const message = err instanceof HubError || err instanceof ToolRefusal ? err.message : "The tool failed unexpectedly.";
    return { content: `Error: ${message}`, isError: true };
  }
}
