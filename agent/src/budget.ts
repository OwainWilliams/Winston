// Daily token budget, kept in `<agentDir>/usage.json` so it survives restarts.
// It counts everything the API bills for a call: fresh input, cached input and output.

import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";

interface UsageFile {
  date: string; // local calendar day, YYYY-MM-DD
  tokens: number;
}

export interface UsageNumbers {
  input_tokens?: number | null;
  output_tokens?: number | null;
  cache_creation_input_tokens?: number | null;
  cache_read_input_tokens?: number | null;
}

/** All billable tokens in one response's usage block. */
export function totalTokens(usage: UsageNumbers): number {
  return (
    (usage.input_tokens ?? 0) +
    (usage.output_tokens ?? 0) +
    (usage.cache_creation_input_tokens ?? 0) +
    (usage.cache_read_input_tokens ?? 0)
  );
}

function today(now: Date): string {
  const p = (n: number) => String(n).padStart(2, "0");
  return `${now.getFullYear()}-${p(now.getMonth() + 1)}-${p(now.getDate())}`;
}

export class Budget {
  private state: UsageFile | undefined;

  constructor(
    private readonly dir: string,
    private readonly dailyCap: number,
    private readonly clock: () => Date = () => new Date(),
  ) {}

  private get file(): string {
    return path.join(this.dir, "usage.json");
  }

  private async load(): Promise<UsageFile> {
    const day = today(this.clock());
    if (this.state?.date === day) return this.state;
    let saved: UsageFile | undefined;
    try {
      saved = JSON.parse(await readFile(this.file, "utf8")) as UsageFile;
    } catch {
      // first run, or an unreadable file: start from zero
    }
    this.state = saved?.date === day && Number.isFinite(saved.tokens) ? saved : { date: day, tokens: 0 };
    return this.state;
  }

  async usedToday(): Promise<number> {
    return (await this.load()).tokens;
  }

  async remaining(): Promise<number> {
    return Math.max(0, this.dailyCap - (await this.usedToday()));
  }

  get cap(): number {
    return this.dailyCap;
  }

  async record(tokens: number): Promise<void> {
    const state = await this.load();
    state.tokens += tokens;
    await mkdir(this.dir, { recursive: true });
    await writeFile(this.file, JSON.stringify(state), "utf8");
  }
}
