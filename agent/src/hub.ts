// A small client for Winston's hub API.
//
// The hub makes a new secret every time it starts and leaves it in
// `<winstonDir>/hub-token`, so the token is read from disk on every call and
// once more after a 401 (the hub may have restarted). It is never logged or
// shown to the model.

import { readFile } from "node:fs/promises";
import path from "node:path";
import type { Config } from "./config.js";

export class HubError extends Error {
  constructor(
    message: string,
    readonly status?: number,
  ) {
    super(message);
    this.name = "HubError";
  }
}

export interface HubClient {
  get<T = unknown>(route: string): Promise<T>;
}

export function createHubClient(
  config: Pick<Config, "hubUrl" | "winstonDir">,
  fetchImpl: typeof fetch = fetch,
): HubClient {
  async function readToken(): Promise<string> {
    try {
      return (await readFile(path.join(config.winstonDir, "hub-token"), "utf8")).trim();
    } catch {
      throw new HubError(
        "Winston doesn't seem to be running (no hub-token found). Start Winston and try again.",
      );
    }
  }

  async function call(route: string, token: string): Promise<Response> {
    try {
      return await fetchImpl(config.hubUrl + route, {
        headers: { Authorization: `Bearer ${token}` },
        signal: AbortSignal.timeout(15_000),
      });
    } catch {
      throw new HubError("Couldn't reach the Winston hub. Is Winston running?");
    }
  }

  return {
    async get<T>(route: string): Promise<T> {
      let res = await call(route, await readToken());
      if (res.status === 401) {
        // The hub restarted and made a new token: read it again, once.
        res = await call(route, await readToken());
      }
      if (!res.ok) {
        let detail = "";
        try {
          const body = (await res.json()) as { error?: string };
          detail = body.error ?? "";
        } catch {
          // not JSON: ignore
        }
        throw new HubError(`Winston hub answered ${res.status}${detail ? `: ${detail}` : ""}`, res.status);
      }
      return (await res.json()) as T;
    },
  };
}
