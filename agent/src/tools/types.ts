import type { z } from "zod";
import type { HubClient } from "../hub.js";

export interface ToolContext {
  hub: HubClient;
  /** Current time in unix seconds. Injected so tests are repeatable. */
  now: () => number;
  /** Winston areas (summary ids) to hide from get_overview, e.g. the briefing's own card. */
  excludeModules?: string[];
}

/** A tool the model may call. Milestone 1 has read-only tools only. */
export interface Tool<S extends z.ZodObject = z.ZodObject> {
  name: string;
  /** Says when to use the tool and what it returns. */
  description: string;
  schema: S;
  run(input: z.infer<S>, ctx: ToolContext): Promise<unknown>;
}

/**
 * Define a tool with its input type taken from its own schema, then store it in
 * the shared (type-erased) form the registry uses.
 */
export function defineTool<S extends z.ZodObject>(tool: Tool<S>): Tool {
  return tool as unknown as Tool;
}
