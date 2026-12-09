import type { HubClient } from "../src/hub.js";
import type { ToolContext } from "../src/tools/types.js";

/** A hub that answers from a table of canned replies. Unknown routes throw like a 404. */
export function fakeHub(routes: Record<string, unknown>): HubClient & { calls: string[] } {
  const calls: string[] = [];
  return {
    calls,
    async get<T>(route: string): Promise<T> {
      calls.push(route);
      if (!(route in routes)) throw new Error(`unexpected route ${route}`);
      return routes[route] as T;
    },
  };
}

export const NOW = 1_800_000_000; // a fixed "now" in unix seconds

export function ctxWith(routes: Record<string, unknown>): ToolContext & { hub: ReturnType<typeof fakeHub> } {
  return { hub: fakeHub(routes), now: () => NOW };
}
