// A small client for Winston's hub API.
//
// The hub makes a new secret every time it starts and leaves it in
// `<winstonDir>/hub-token`, so the token is read from disk on every call and
// once more after a 401 (the hub may have restarted). It is never logged or
// shown to the model.
//
// Two things are built on one authenticated transport:
//   - `createHubClient`: READ ONLY (GET). This is all the model's tools ever receive.
//   - `createHeatingWriter` (heating-write.ts): the few approved writes, which only the
//     approval path can reach.
// `HubTransport` can make any call, so it is exported for the writers, never given to tools.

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

export interface HubTransport {
  request<T = unknown>(method: "GET" | "POST", route: string, body?: unknown): Promise<T>;
}

export function createHubTransport(
  config: Pick<Config, "hubUrl" | "winstonDir">,
  fetchImpl: typeof fetch = fetch,
): HubTransport {
  async function readToken(): Promise<string> {
    try {
      return (await readFile(path.join(config.winstonDir, "hub-token"), "utf8")).trim();
    } catch {
      throw new HubError(
        "Winston doesn't seem to be running (no hub-token found). Start Winston and try again.",
      );
    }
  }

  async function call(method: string, route: string, body: unknown, token: string): Promise<Response> {
    const headers: Record<string, string> = { Authorization: `Bearer ${token}` };
    if (body !== undefined) headers["Content-Type"] = "application/json";
    try {
      return await fetchImpl(config.hubUrl + route, {
        method,
        headers,
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(15_000),
      });
    } catch {
      throw new HubError("Couldn't reach the Winston hub. Is Winston running?");
    }
  }

  return {
    async request<T>(method: "GET" | "POST", route: string, body?: unknown): Promise<T> {
      let res = await call(method, route, body, await readToken());
      if (res.status === 401) {
        // The hub restarted and made a new token: read it again, once. A 401 means the
        // request was refused, not run, so repeating even a write is safe.
        res = await call(method, route, body, await readToken());
      }
      if (!res.ok) {
        let detail = "";
        try {
          const failure = (await res.json()) as { error?: string };
          detail = failure.error ?? "";
        } catch {
          // not JSON: ignore
        }
        throw new HubError(`Winston hub answered ${res.status}${detail ? `: ${detail}` : ""}`, res.status);
      }
      return (await res.json()) as T;
    },
  };
}

export function createHubClient(
  config: Pick<Config, "hubUrl" | "winstonDir">,
  fetchImpl: typeof fetch = fetch,
): HubClient {
  const transport = createHubTransport(config, fetchImpl);
  return {
    get<T>(route: string): Promise<T> {
      return transport.request<T>("GET", route);
    },
  };
}
