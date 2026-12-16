// The local web chat server. It serves one page and one streaming chat endpoint.
//
// Winston has no login screen: its safety is that it only listens on this PC. This
// server keeps that promise, and adds checks because it can spend money:
//   - it only answers requests addressed to localhost / 127.0.0.1 / [::1] on its own port
//     (stops a hostile website using DNS tricks to reach it);
//   - a browser request from any other site (Origin / Sec-Fetch-Site) is refused, except a plain
//     page navigation (clicking a link to the chat, such as the one on Winston's card);
//   - every API call needs a secret made fresh at each start and given only to the page
//     this server serves, and must be JSON (which a cross-site form cannot send).

import { randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { readFile } from "node:fs/promises";
import http from "node:http";
import { ask, Conversation, type ModelClient } from "../agent.js";
import { approveAction, rejectAction, type ApprovalOutcome } from "../approve.js";
import type { Budget } from "../budget.js";
import type { Config } from "../config.js";
import type { HeatingWriter } from "../heating-write.js";
import { nullLogger, type Logger } from "../log.js";
import type { Announcer } from "../notify.js";
import type { ToolContext } from "../tools/types.js";

export interface WebOptions {
  config: Config;
  model: ModelClient;
  /** Give it a `pending` store (and a `writer`) to switch on approval-gated changes. */
  tools: ToolContext;
  budget: Budget;
  log?: Logger;
  /** The only way a change reaches the hub. Used only by the approve endpoint. */
  writer?: HeatingWriter;
  /** Told about every attempted change (recorded, and shown as a notification). */
  announcer?: Announcer;
  /** The secret the page must send. Made fresh if not given. */
  token?: string;
}

const MAX_BODY = 16 * 1024;
const MAX_MESSAGE = 2000;
const MAX_CONVERSATIONS = 20;
const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);
const pageUrl = new URL("./index.html", import.meta.url);

export type Verdict = { ok: true } | { ok: false; status: number; message: string };

/** Is this URL-ish value pointing at this server, on this PC? */
function isSelf(hostOrOrigin: string, localPort: number | undefined, withScheme: boolean): boolean {
  try {
    const url = new URL(withScheme ? hostOrOrigin : `http://${hostOrOrigin}`);
    return url.protocol === "http:" && LOCAL_HOSTS.has(url.hostname) && url.port === String(localPort);
  } catch {
    return false;
  }
}

/**
 * Someone clicking a link (for example the Open link on Winston's card, which lives on a different
 * port and so a different origin) makes the browser send `Sec-Fetch-Site: same-site` or
 * `cross-site`. Refusing that made the link show an error. A plain page navigation is safe to
 * allow: it is a GET for a document, the other site cannot read the answer (the browser
 * hides it from them), and everything that does something still needs the page's secret, a JSON
 * body and a same-origin request, none of which a link can supply.
 */
function isPageNavigation(req: http.IncomingMessage): boolean {
  return (
    req.method === "GET" &&
    req.headers["sec-fetch-mode"] === "navigate" &&
    req.headers["sec-fetch-dest"] === "document"
  );
}

/** The request-level checks that apply to every route. */
export function checkRequest(req: http.IncomingMessage): Verdict {
  const port = req.socket.localPort;
  if (!isSelf(req.headers.host ?? "", port, false)) {
    return { ok: false, status: 403, message: "This address is not allowed." };
  }
  const origin = req.headers.origin;
  if (origin !== undefined && !isSelf(origin, port, true)) {
    return { ok: false, status: 403, message: "Requests from other sites are not allowed." };
  }
  const site = req.headers["sec-fetch-site"];
  if (site !== undefined && site !== "same-origin" && site !== "none" && !isPageNavigation(req)) {
    return { ok: false, status: 403, message: "Requests from other sites are not allowed." };
  }
  return { ok: true };
}

function tokenMatches(given: string | string[] | undefined, expected: string): boolean {
  if (typeof given !== "string") return false;
  const a = Buffer.from(given);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

class HttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

async function readJson(req: http.IncomingMessage): Promise<Record<string, unknown>> {
  if (!/^application\/json\b/i.test(req.headers["content-type"] ?? "")) {
    throw new HttpError(415, "Send JSON.");
  }
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > MAX_BODY) throw new HttpError(413, "That request is too large.");
    chunks.push(chunk as Buffer);
  }
  try {
    const value: unknown = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    if (value && typeof value === "object" && !Array.isArray(value)) return value as Record<string, unknown>;
  } catch {
    // fall through
  }
  throw new HttpError(400, "That wasn't valid JSON.");
}

function sendJson(res: http.ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
  res.end(JSON.stringify(body));
}

const validId = (id: unknown): id is string => typeof id === "string" && /^[A-Za-z0-9-]{8,64}$/.test(id);
/** Pending action ids are UUIDs made by the pending store. */
const validPendingId = (id: unknown): id is string => typeof id === "string" && /^[0-9a-f-]{36}$/.test(id);

/**
 * What the model is told after the user decides. Fixed wording only: nothing from the hub or
 * the device (names and so on) is passed back to the model.
 */
function noteFor(outcome: ApprovalOutcome | "rejected"): string {
  if (outcome === "rejected") return "The user rejected your proposed change. Nothing was changed.";
  switch (outcome.status) {
    case "done":
      return "The user approved your proposed change and it was sent to Hive and Winston shows it. Hive can take a minute to show it on the radiator, so do not say the room has warmed up.";
    case "unconfirmed":
      return "The user approved your proposed change and it was sent, but it was not yet confirmed. Suggest checking the heating shortly.";
    case "refused":
      if (outcome.reason === "paused") return "The user approved your proposed change but heating changes are PAUSED, so it was NOT made. Nothing was changed. Do not propose changes again until they say they have resumed.";
      return "The user approved your proposed change but it was NOT made (the device had changed, or could not be checked). Nothing was changed.";
    case "failed":
      return "The user approved your proposed change but it failed. Nothing is confirmed as changed.";
  }
}

export function createWebServer(options: WebOptions): http.Server & { token: string } {
  const { config, model, tools, budget } = options;
  const log = options.log ?? nullLogger;
  const token = options.token ?? randomBytes(24).toString("hex");
  const pending = tools.pending;
  const writer = options.writer;
  // Changes are on only if there is both somewhere to hold proposals and a way to make them.
  const writesOn = Boolean(pending && writer);

  interface Entry {
    conv: Conversation;
    busy: boolean;
    /** Ids of changes proposed in this conversation. */
    proposed: Set<string>;
    /** Fixed-wording updates to give the model on the next question. */
    notes: string[];
  }
  const conversations = new Map<string, Entry>();
  function conversation(id: string): Entry {
    let entry = conversations.get(id);
    if (!entry) {
      if (conversations.size >= MAX_CONVERSATIONS) {
        const oldest = [...conversations.entries()].find(([, e]) => !e.busy);
        if (oldest) conversations.delete(oldest[0]);
      }
      entry = { conv: new Conversation(), busy: false, proposed: new Set(), notes: [] };
      conversations.set(id, entry);
    }
    return entry;
  }
  const ownerOf = (pendingId: string): Entry | undefined =>
    [...conversations.values()].find((e) => e.proposed.has(pendingId));

  async function writesState() {
    return {
      enabled: writesOn,
      usedToday: pending ? await pending.writesToday() : 0,
      cap: pending?.cap ?? 0,
      paused: pending ? await pending.isPaused() : false,
    };
  }

  /**
   * Pause all changes. The page can pause but cannot resume: resuming is the add-on's button or
   * deleting the pause file, so nothing reachable from this page can switch changes back on.
   */
  async function pause(req: http.IncomingMessage): Promise<{ ok: boolean; writes: Awaited<ReturnType<typeof writesState>> }> {
    if (!writesOn || !pending) throw new HttpError(404, "Changes are switched off.");
    await readJson(req);
    await pending.pause();
    return { ok: true, writes: await writesState() };
  }

  async function approve(req: http.IncomingMessage): Promise<{ outcome: ApprovalOutcome; writes: Awaited<ReturnType<typeof writesState>> }> {
    if (!writesOn || !pending || !writer) throw new HttpError(404, "Changes are switched off.");
    const body = await readJson(req);
    if (!validPendingId(body.id)) throw new HttpError(400, "Missing change id.");
    const outcome = await approveAction(body.id, { pending, hub: tools.hub, writer, log, announcer: options.announcer });
    ownerOf(body.id)?.notes.push(noteFor(outcome));
    return { outcome, writes: await writesState() };
  }

  async function reject(req: http.IncomingMessage): Promise<{ ok: boolean; message: string }> {
    if (!writesOn || !pending) throw new HttpError(404, "Changes are switched off.");
    const body = await readJson(req);
    if (!validPendingId(body.id)) throw new HttpError(400, "Missing change id.");
    const result = await rejectAction(body.id, pending);
    if (result.ok) ownerOf(body.id)?.notes.push(noteFor("rejected"));
    return result;
  }

  async function chat(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const body = await readJson(req);
    const message = typeof body.message === "string" ? body.message.trim() : "";
    if (!validId(body.conversationId)) throw new HttpError(400, "Missing conversation id.");
    if (!message) throw new HttpError(400, "Type a question first.");
    if (message.length > MAX_MESSAGE) throw new HttpError(400, `Keep questions under ${MAX_MESSAGE} characters.`);

    const entry = conversation(body.conversationId);
    if (entry.busy) throw new HttpError(409, "Still answering the last question.");
    entry.busy = true;

    res.writeHead(200, {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-store",
      "X-Accel-Buffering": "no",
    });
    let closed = false;
    res.on("close", () => {
      closed = true;
    });
    const send = (event: Record<string, unknown>) => {
      if (!closed) res.write(`data: ${JSON.stringify(event)}\n\n`);
    };

    // Tell the model, in fixed words, what happened to earlier proposals; then see what is new.
    const asked = entry.notes.length
      ? `[Updates from the app, not written by the user: ${entry.notes.join(" ")}]\n\n${message}`
      : message;
    entry.notes = [];
    const waitingBefore = new Set((pending?.list() ?? []).map((p) => p.id));

    try {
      const result = await ask(entry.conv, asked, {
        model,
        config,
        tools,
        budget,
        log,
        streamText: true,
        onEvent: (e) => {
          if (e.type === "text") send({ type: "text", delta: e.delta });
          else if (e.type === "tool") send({ type: "tool", name: e.name, isError: e.isError });
        },
      });
      // Cards for anything proposed during this answer. The page builds them from this data.
      const proposed = (pending?.list() ?? []).filter((p) => !waitingBefore.has(p.id));
      for (const p of proposed) entry.proposed.add(p.id);
      send({
        type: "done",
        status: result.status,
        text: result.text,
        tokens: result.tokens,
        modelCalls: result.modelCalls,
        usedToday: await budget.usedToday(),
        cap: budget.cap,
        longConversation: result.lastInputTokens > 40_000,
        pending: proposed,
      });
    } catch (err) {
      await log.log("web_error", { error: err instanceof Error ? err.message : String(err) });
      send({ type: "error", message: "Something went wrong answering that." });
    } finally {
      entry.busy = false;
      res.end();
    }
  }

  const server = http.createServer(async (req, res) => {
    try {
      const verdict = checkRequest(req);
      if (!verdict.ok) return sendJson(res, verdict.status, { error: verdict.message });

      const path = new URL(req.url ?? "/", "http://localhost").pathname;

      if (req.method === "GET" && path === "/") {
        const html = (await readFile(pageUrl, "utf8")).replace("__AGENT_TOKEN__", token);
        res.writeHead(200, {
          "Content-Type": "text/html; charset=utf-8",
          "Cache-Control": "no-store",
          // The page loads nothing from anywhere else and may only talk to this server.
          "Content-Security-Policy":
            "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'; img-src 'self' data:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
          "X-Content-Type-Options": "nosniff",
          "Referrer-Policy": "no-referrer",
        });
        return void res.end(html);
      }
      if (req.method === "GET" && path === "/favicon.ico") {
        res.writeHead(204);
        return void res.end();
      }

      if (path.startsWith("/api/")) {
        if (!tokenMatches(req.headers["x-agent-token"], token)) {
          return sendJson(res, 401, { error: "Missing or wrong page token. Reload the page." });
        }
        if (req.method === "GET" && path === "/api/state") {
          return sendJson(res, 200, {
            model: config.model,
            usedToday: await budget.usedToday(),
            cap: budget.cap,
            writes: await writesState(),
            pending: pending?.list() ?? [],
          });
        }
        if (req.method === "POST" && path === "/api/chat") return await chat(req, res);
        if (req.method === "POST" && path === "/api/approve") return sendJson(res, 200, await approve(req));
        if (req.method === "POST" && path === "/api/reject") return sendJson(res, 200, await reject(req));
        if (req.method === "POST" && path === "/api/pause") return sendJson(res, 200, await pause(req));
        if (req.method === "POST" && path === "/api/new") {
          const body = await readJson(req);
          if (validId(body.conversationId)) {
            // Starting again withdraws anything still waiting that this conversation proposed.
            const entry = conversations.get(body.conversationId);
            if (pending && entry) for (const id of entry.proposed) await pending.reject(id);
            conversations.delete(body.conversationId);
          }
          return sendJson(res, 200, { ok: true });
        }
      }
      sendJson(res, 404, { error: "Not found." });
    } catch (err) {
      if (res.headersSent) return void res.end();
      if (err instanceof HttpError) return sendJson(res, err.status, { error: err.message });
      await log.log("web_error", { error: err instanceof Error ? err.message : String(err) });
      sendJson(res, 500, { error: "Something went wrong." });
    }
  }) as http.Server & { token: string };
  server.token = token;
  return server;
}

/** Make a conversation id the page can use (exported for tests). */
export const newConversationId = (): string => randomUUID();
