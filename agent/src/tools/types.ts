import type { z } from "zod";
import type { HubClient } from "../hub.js";
import type { PendingStore } from "../pending.js";

export interface ToolContext {
  hub: HubClient;
  /** Current time in unix seconds. Injected so tests are repeatable. */
  now: () => number;
  /** Winston areas (summary ids) to hide from get_overview, e.g. the briefing's own card. */
  excludeModules?: string[];
  /**
   * Where proposed changes wait for the user's approval. Present only when writes are switched
   * on: without it the write tools are neither offered to the model nor runnable.
   */
  pending?: PendingStore;
}

/** A tool that says no in words the model can act on (bad input, nothing to do, limit reached). */
export class ToolRefusal extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ToolRefusal";
  }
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
