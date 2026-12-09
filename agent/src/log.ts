// A JSON-lines log of every request, model call and tool call, kept locally in
// `<agentDir>/logs/YYYY-MM-DD.jsonl`. It is for debugging: reading a transcript is
// how you fix an agent. It may hold personal data (heating, repo names), so it
// never leaves the PC. Tokens and keys are never passed to it.

import { appendFile, mkdir } from "node:fs/promises";
import path from "node:path";

export interface Logger {
  log(event: string, data?: Record<string, unknown>): Promise<void>;
}

export function createLogger(dir: string, clock: () => Date = () => new Date()): Logger {
  return {
    async log(event, data = {}) {
      try {
        const now = clock();
        const day = now.toISOString().slice(0, 10);
        const logDir = path.join(dir, "logs");
        await mkdir(logDir, { recursive: true });
        await appendFile(
          path.join(logDir, `${day}.jsonl`),
          JSON.stringify({ time: now.toISOString(), event, ...data }) + "\n",
          "utf8",
        );
      } catch {
        // Logging must never break the agent.
      }
    },
  };
}

export const nullLogger: Logger = { async log() {} };
