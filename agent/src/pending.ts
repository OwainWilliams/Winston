// Pending actions: the heart of approval-gated writes (docs/AGENTDESIGN.md, section 15).
//
// The model can only PROPOSE a change. A proposal becomes a pending action held here, and
// nothing is sent to the hub. Only the user's approval (a page request carrying the page
// token) can take it out and run it.
//
// Rules this file enforces:
//   - the card the user sees is built by trusted code, never by the model;
//   - an action works once, and expires (10 minutes by default);
//   - what the model proposed cannot be changed after the fact (params are frozen copies);
//   - at most `dailyCap` approved writes a day, counted when approval is taken (so a write
//     that then fails still counts: fail closed);
//   - pending actions live in memory only, so a restart drops them all;
//   - a PAUSE FILE (`writes-paused` in the agent folder) is the kill switch. While it exists no
//     change can be proposed or approved. It is checked on every call, so it works at once with
//     no restart, and anything able to create or delete a file can use it.
//
// This module does not call the hub. The caller executes a taken action.

import { randomUUID } from "node:crypto";
import { mkdir, readFile, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { nullLogger, type Logger } from "./log.js";

/** What the user sees on the approval card. Built from data by trusted code. */
export interface Card {
  title: string;
  /** Plain facts, one per line: "Office radiator", "Target 20 °C -> 22 °C". */
  lines: string[];
  /** Side effects the user should not miss: "This radiator is OFF; it will switch to MANUAL". */
  warnings: string[];
}

export interface ProposeInput {
  /** Machine name of the action, for example "heating.target". */
  kind: string;
  /** Exactly what will be sent if approved. */
  params: Record<string, unknown>;
  /** The state read when proposing, to compare with just before executing. */
  before: unknown;
  card: Card;
}

export interface PendingAction extends ProposeInput {
  readonly id: string;
  readonly createdAt: number; // ms
  readonly expiresAt: number; // ms
}

/** What the page is told about a pending action: the card and when it lapses, not the params. */
export interface PendingView {
  id: string;
  kind: string;
  card: Card;
  expiresAt: number;
}

export type ProposeResult =
  | { ok: true; action: PendingAction; duplicate: boolean }
  | { ok: false; reason: "daily_cap" | "too_many_pending" | "paused"; message: string };

export type TakeResult =
  | { ok: true; action: PendingAction }
  | { ok: false; reason: "unknown" | "expired" | "used" | "rejected" | "daily_cap" | "paused"; message: string };

/** Fixed wording, shared so every refusal says the same thing and says how to resume. */
export const PAUSED_MESSAGE =
  "Heating changes are paused, so nothing can be proposed or approved. They can be resumed from the Winston add-on, or by deleting the writes-paused file in the agent folder.";

export interface PendingOptions {
  /** Directory for the daily write counter (`writes.json`) and the pause file. */
  dir: string;
  dailyCap?: number;
  ttlMs?: number;
  maxPending?: number;
  /** Milliseconds since the epoch. Injected so tests are repeatable. */
  now?: () => number;
  log?: Logger;
}

export const DEFAULT_WRITE_CAP = 10;
export const DEFAULT_TTL_MS = 10 * 60 * 1000;
export const DEFAULT_MAX_PENDING = 20;

type Ended = "used" | "rejected";

function day(ms: number): string {
  const d = new Date(ms);
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

/** Deep-freeze so nothing can alter a proposal after it is stored. */
function freeze<T>(value: T): T {
  if (value && typeof value === "object" && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const v of Object.values(value)) freeze(v);
  }
  return value;
}

export class PendingStore {
  private readonly pending = new Map<string, PendingAction>();
  /** Ids that were approved or rejected, so a reuse says "used", not "unknown". Bounded. */
  private readonly ended = new Map<string, Ended>();
  private writes: { date: string; count: number } | undefined;

  private readonly dir: string;
  private readonly dailyCap: number;
  private readonly ttlMs: number;
  private readonly maxPending: number;
  private readonly now: () => number;
  private readonly log: Logger;

  constructor(options: PendingOptions) {
    this.dir = options.dir;
    this.dailyCap = options.dailyCap ?? DEFAULT_WRITE_CAP;
    this.ttlMs = options.ttlMs ?? DEFAULT_TTL_MS;
    this.maxPending = options.maxPending ?? DEFAULT_MAX_PENDING;
    this.now = options.now ?? Date.now;
    this.log = options.log ?? nullLogger;
  }

  // --- the daily write counter ---------------------------------------------------------

  private get file(): string {
    return path.join(this.dir, "writes.json");
  }

  private async loadWrites(): Promise<{ date: string; count: number }> {
    const today = day(this.now());
    if (this.writes?.date === today) return this.writes;
    let saved: { date?: unknown; count?: unknown } | undefined;
    try {
      saved = JSON.parse(await readFile(this.file, "utf8"));
    } catch {
      // first run or unreadable: start from zero
    }
    this.writes =
      saved?.date === today && typeof saved.count === "number" && Number.isFinite(saved.count)
        ? { date: today, count: saved.count }
        : { date: today, count: 0 };
    return this.writes;
  }

  async writesToday(): Promise<number> {
    return (await this.loadWrites()).count;
  }

  get cap(): number {
    return this.dailyCap;
  }

  private async countWrite(): Promise<void> {
    const w = await this.loadWrites();
    w.count += 1;
    await mkdir(this.dir, { recursive: true });
    await writeFile(this.file, JSON.stringify(w), "utf8");
  }

  // --- the kill switch -------------------------------------------------------------------

  private get pauseFile(): string {
    return path.join(this.dir, "writes-paused");
  }

  /** Is the pause file there? Read afresh each time, so a pause or resume takes effect at once. */
  async isPaused(): Promise<boolean> {
    try {
      await stat(this.pauseFile);
      return true;
    } catch {
      return false;
    }
  }

  /**
   * Pause all changes. Only pausing is offered here: resuming is deliberately NOT, so that
   * nothing reachable from the chat page can switch changes back on. Delete the file (the
   * add-on's Resume button does) to resume.
   */
  async pause(): Promise<void> {
    await mkdir(this.dir, { recursive: true });
    await writeFile(this.pauseFile, `paused ${new Date(this.now()).toISOString()}\n`, "utf8");
    await this.log.log("writes_paused", {});
  }

  // --- bookkeeping ---------------------------------------------------------------------

  /**
   * Run one operation at a time. The daily-limit check and the count must not interleave
   * with another approval, or two at once could both slip under the limit.
   */
  private queue: Promise<unknown> = Promise.resolve();
  private serial<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.queue.then(fn, fn);
    this.queue = run.catch(() => undefined);
    return run;
  }

  private expire(): void {
    const t = this.now();
    for (const [id, a] of this.pending) {
      if (a.expiresAt <= t) this.pending.delete(id);
    }
  }

  private end(id: string, how: Ended): void {
    this.pending.delete(id);
    this.ended.set(id, how);
    if (this.ended.size > 500) {
      const oldest = this.ended.keys().next().value;
      if (oldest !== undefined) this.ended.delete(oldest);
    }
  }

  // --- the API -------------------------------------------------------------------------

  /** Store a proposal. Nothing is executed. */
  propose(input: ProposeInput): Promise<ProposeResult> {
    return this.serial(() => this.proposeNow(input));
  }

  private async proposeNow(input: ProposeInput): Promise<ProposeResult> {
    this.expire();

    if (await this.isPaused()) {
      await this.log.log("write_refused", { kind: input.kind, reason: "paused" });
      return { ok: false, reason: "paused", message: PAUSED_MESSAGE };
    }

    // The same proposal again while one is waiting gives the same card, not a second one.
    const key = JSON.stringify([input.kind, input.params]);
    for (const a of this.pending.values()) {
      if (JSON.stringify([a.kind, a.params]) === key) return { ok: true, action: a, duplicate: true };
    }

    if ((await this.writesToday()) >= this.dailyCap) {
      await this.log.log("write_refused", { kind: input.kind, reason: "daily_cap" });
      return {
        ok: false,
        reason: "daily_cap",
        message: `The daily limit of ${this.dailyCap} approved changes has been reached. Try again tomorrow.`,
      };
    }
    if (this.pending.size >= this.maxPending) {
      await this.log.log("write_refused", { kind: input.kind, reason: "too_many_pending" });
      return {
        ok: false,
        reason: "too_many_pending",
        message: "There are too many changes waiting for approval. Approve or reject some first.",
      };
    }

    const createdAt = this.now();
    const action: PendingAction = freeze({
      id: randomUUID(),
      kind: input.kind,
      params: structuredClone(input.params),
      before: structuredClone(input.before),
      card: structuredClone(input.card),
      createdAt,
      expiresAt: createdAt + this.ttlMs,
    });
    this.pending.set(action.id, action);
    await this.log.log("write_proposed", { id: action.id, kind: action.kind, params: action.params });
    return { ok: true, action, duplicate: false };
  }

  /** What to show the page: the waiting cards, without their params. */
  list(): PendingView[] {
    this.expire();
    return [...this.pending.values()].map(view);
  }

  /** Look at one without using it. */
  peek(id: string): PendingAction | undefined {
    this.expire();
    return this.pending.get(id);
  }

  /**
   * The user approved. Takes the action out so it can never run twice, and counts it against
   * today's limit. The caller then executes it. The action is spent whatever happens next.
   */
  take(id: string): Promise<TakeResult> {
    return this.serial(() => this.takeNow(id));
  }

  private async takeNow(id: string): Promise<TakeResult> {
    this.expire();
    const action = this.pending.get(id);
    if (!action) {
      const ended = this.ended.get(id);
      if (ended) {
        const message = ended === "rejected" ? "That change was rejected." : "That change was already approved.";
        return { ok: false, reason: ended, message };
      }
      // Either it never existed or it lapsed; both look the same, and neither is runnable.
      return { ok: false, reason: "unknown", message: "That change is no longer waiting. Ask for it again." };
    }
    // Paused: refuse without using the action up, so it can still be approved after a resume
    // (if it has not expired by then).
    if (await this.isPaused()) {
      await this.log.log("write_refused", { id, kind: action.kind, reason: "paused" });
      return { ok: false, reason: "paused", message: PAUSED_MESSAGE };
    }
    // Take it out BEFORE any await: whatever happens next, it can never run twice.
    this.end(id, "used");
    if ((await this.writesToday()) >= this.dailyCap) {
      await this.log.log("write_refused", { id, kind: action.kind, reason: "daily_cap" });
      return {
        ok: false,
        reason: "daily_cap",
        message: `The daily limit of ${this.dailyCap} approved changes has been reached.`,
      };
    }
    await this.countWrite();
    await this.log.log("write_approved", { id, kind: action.kind, params: action.params });
    return { ok: true, action };
  }

  /** The user said no. */
  reject(id: string): Promise<boolean> {
    return this.serial(async () => {
      this.expire();
      const action = this.pending.get(id);
      if (!action) return false;
      this.end(id, "rejected");
      await this.log.log("write_rejected", { id, kind: action.kind });
      return true;
    });
  }

  /** Drop everything waiting, for example on "New chat". */
  clear(): void {
    this.pending.clear();
  }
}

export function view(a: PendingAction): PendingView {
  return { id: a.id, kind: a.kind, card: a.card, expiresAt: a.expiresAt };
}
