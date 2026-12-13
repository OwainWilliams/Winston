// Telling the person when the agent has changed their heating, outside the chat page.
//
// Why: an approval is the one moment the agent changes something real. If anything other than
// the person ever caused one (a bug, or a program on this PC that found the page token), the
// person should hear about it somewhere that program cannot hide. So every attempted change is
//   - recorded in `changes.json` (the add-on card shows the latest), and
//   - shown as a Windows notification.
//
// Rules:
//   - The wording is built from trusted pieces only: the kind of change, validated numbers and
//     a device name that has been flattened and cut short. Nothing the model wrote is used.
//   - Telling must never get in the way of a change or hide one: every failure here is
//     swallowed, and the change itself has already happened (or not) by the time this runs.
//   - The notification program is started with fixed arguments. The words travel in environment
//     variables and are added as plain text nodes, so they are never run or read as markup.

import { spawn } from "node:child_process";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";

export type ChangeStatus = "done" | "unconfirmed" | "failed";

/** One attempted change, in words that are safe to show anywhere. */
export interface ChangeNote {
  status: ChangeStatus;
  /** For example "Office: target 22 °C". */
  summary: string;
}

export interface Announcer {
  announce(note: ChangeNote): Promise<void>;
}

export interface ChangeRecord extends ChangeNote {
  /** ISO time the change was attempted. */
  time: string;
}

const KEEP = 20;

export const CHANGES_FILE = "changes.json";

/** Read the saved changes, newest first. Never throws. */
export async function readChanges(dir: string): Promise<ChangeRecord[]> {
  try {
    const parsed: unknown = JSON.parse(await readFile(path.join(dir, CHANGES_FILE), "utf8"));
    return Array.isArray(parsed) ? (parsed as ChangeRecord[]) : [];
  } catch {
    return [];
  }
}

/** Add one to the front of `changes.json`, keeping the latest few. */
export async function recordChange(dir: string, note: ChangeNote, now: () => Date = () => new Date()): Promise<void> {
  const all = await readChanges(dir);
  all.unshift({ time: now().toISOString(), status: note.status, summary: note.summary });
  await mkdir(dir, { recursive: true });
  await writeFile(path.join(dir, CHANGES_FILE), JSON.stringify(all.slice(0, KEEP)), "utf8");
}

const WORDS: Record<ChangeStatus, string> = {
  done: "Winston agent changed your heating",
  unconfirmed: "Winston agent sent a heating change (not yet confirmed)",
  failed: "Winston agent: a heating change failed",
};

export function toastTitle(status: ChangeStatus): string {
  return WORDS[status];
}

// A fixed script. The title and text come from WINSTON_TOAST_TITLE / WINSTON_TOAST_BODY and are
// added as text nodes, so they cannot become markup. Sent as -EncodedCommand so no quoting is needed.
const TOAST_SCRIPT = `
$ErrorActionPreference = 'Stop'
[Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType = WindowsRuntime] | Out-Null
[Windows.Data.Xml.Dom.XmlDocument, Windows.Data.Xml.Dom.XmlDocument, ContentType = WindowsRuntime] | Out-Null
$xml = [Windows.UI.Notifications.ToastNotificationManager]::GetTemplateContent([Windows.UI.Notifications.ToastTemplateType]::ToastText02)
$text = $xml.GetElementsByTagName('text')
$text.Item(0).AppendChild($xml.CreateTextNode($env:WINSTON_TOAST_TITLE)) | Out-Null
$text.Item(1).AppendChild($xml.CreateTextNode($env:WINSTON_TOAST_BODY)) | Out-Null
$app = '{1AC14E77-02E7-4E5D-B744-2EB1AE5198B7}\\WindowsPowerShell\\v1.0\\powershell.exe'
[Windows.UI.Notifications.ToastNotificationManager]::CreateToastNotifier($app).Show([Windows.UI.Notifications.ToastNotification]::new($xml))
`;

export const TOAST_COMMAND = Buffer.from(TOAST_SCRIPT, "utf16le").toString("base64");

/** Show a Windows notification. Fire and forget; resolves once started, and never throws. */
export function showToast(title: string, body: string): Promise<void> {
  if (process.platform !== "win32") return Promise.resolve();
  return new Promise((resolve) => {
    try {
      // NOT `detached: true`. A detached process has no console, and Windows PowerShell then exits
      // cleanly (code 0, no error) WITHOUT the notification ever reaching Windows. Found by sending
      // notifications that nobody saw and counting deliveries in the Windows event log. See the
      // test in tests/notify.test.ts, which guards this.
      const child = spawn("powershell.exe", ["-NoProfile", "-NonInteractive", "-WindowStyle", "Hidden", "-EncodedCommand", TOAST_COMMAND], {
        env: { ...process.env, WINSTON_TOAST_TITLE: title.slice(0, 120), WINSTON_TOAST_BODY: body.slice(0, 240) },
        stdio: "ignore",
        windowsHide: true,
        detached: false,
      });
      child.on("error", () => resolve());
      child.unref();
      resolve();
    } catch {
      resolve();
    }
  });
}

export interface AnnouncerOptions {
  /** The agent folder, where `changes.json` is kept. */
  dir: string;
  /** Show a Windows notification too. On by default; `WINSTON_AGENT_NOTIFY=off` turns it off. */
  toast?: boolean;
  /** Injected so tests do not start a program. */
  show?: (title: string, body: string) => Promise<void>;
}

export function createAnnouncer(options: AnnouncerOptions): Announcer {
  const toast = options.toast ?? process.env.WINSTON_AGENT_NOTIFY !== "off";
  const show = options.show ?? showToast;
  return {
    async announce(note) {
      try {
        await recordChange(options.dir, note);
      } catch {
        // Keep going: the notification is the more important of the two.
      }
      if (toast) await show(toastTitle(note.status), note.summary).catch(() => undefined);
    },
  };
}
