// Running an approved change. This is the ONLY code that turns a pending action into a hub
// write, and it is only called from the approve endpoint, which needs the page token (the
// model has no tool, and no way, to reach it). docs/AGENTDESIGN.md, section 15.3.
//
// Order matters:
//   1. look at the action without using it;
//   2. re-read the device, and refuse if it is not what it was when the card was made;
//   3. take the action (single-use, counted against the daily limit, race-safe);
//   4. write through the restricted writer, then report what Winston now says.
//
// Messages here are written by this code, never by the model.

import type { HeatingWriter } from "./heating-write.js";
import { checkBoostMinutes, checkDeviceId, checkMode, checkTarget } from "./heating-write.js";
import type { HubClient } from "./hub.js";
import { HubError } from "./hub.js";
import { nullLogger, type Logger } from "./log.js";
import type { Announcer, ChangeNote } from "./notify.js";
import { PAUSED_MESSAGE, type PendingStore } from "./pending.js";
import { untrusted } from "./tools/util.js";

export type ApprovalOutcome =
  /** The change was made and Winston now shows it. */
  | { status: "done"; message: string }
  /** The hub accepted the change but Winston does not (yet) show it. */
  | { status: "unconfirmed"; message: string }
  /** Nothing was sent. The action is spent: ask again if it is still wanted. */
  | { status: "refused"; reason: string; message: string }
  /** It was sent and failed, or we never heard back. */
  | { status: "failed"; message: string };

export interface ApproveDeps {
  pending: PendingStore;
  hub: HubClient;
  writer: HeatingWriter;
  log?: Logger;
  /** Told about every change that was attempted (made, unconfirmed or failed), never about refusals. */
  announcer?: Announcer;
}

interface Device {
  id: string;
  name?: string;
  target: number;
  mode: string;
  online?: boolean;
}

interface Before {
  target?: unknown;
  mode?: unknown;
  name?: unknown;
}

const deg = (n: number) => `${n} °C`;

export async function approveAction(id: string, deps: ApproveDeps): Promise<ApprovalOutcome> {
  const { pending, hub, writer } = deps;
  const log = deps.log ?? nullLogger;

  const action = pending.peek(id);
  if (!action) {
    // Unknown, expired, already used or rejected: take() gives the right wording and never runs it.
    const r = await pending.take(id);
    return { status: "refused", reason: r.ok ? "unknown" : r.reason, message: r.ok ? "That change is no longer waiting." : r.message };
  }

  // The kill switch. Checked first, before anything is read or written, and the action is left
  // waiting (not used up) so it can still be approved after a resume if it has not expired.
  if (await pending.isPaused()) {
    await log.log("write_refused", { id, kind: action.kind, reason: "paused" });
    return { status: "refused", reason: "paused", message: `Nothing was changed. ${PAUSED_MESSAGE}` };
  }

  // Only changes this code knows how to make can run. Anything else is refused.
  if (action.kind !== "heating.target" && action.kind !== "heating.boost" && action.kind !== "heating.mode") {
    await pending.reject(id);
    await log.log("write_refused", { id, kind: action.kind, reason: "unsupported_kind" });
    return { status: "refused", reason: "unsupported", message: "That kind of change isn't supported." };
  }

  // Defence in depth: the writer checks these again, but a bad stored action should never get that far.
  const params = action.params as { device_id?: unknown; target?: unknown; minutes?: unknown; mode?: unknown };
  const target = action.kind === "heating.target" ? checkTarget(params.target) : undefined;
  const boost = action.kind === "heating.boost" ? checkBoostMinutes(params.minutes) : undefined;
  const mode = action.kind === "heating.mode" ? checkMode(params.mode) : undefined;
  if (!checkDeviceId(params.device_id) || (target && !target.ok) || (boost && !boost.ok) || (mode && !mode.ok)) {
    await pending.reject(id);
    await log.log("write_refused", { id, kind: action.kind, reason: "bad_params" });
    return { status: "refused", reason: "bad_params", message: "That change was not valid, so it was not made." };
  }
  const deviceId = params.device_id;

  // Is the device still as it was when the card was made?
  let device: Device | undefined;
  try {
    const data = await hub.get<{ connected?: boolean; devices?: Device[] }>("/api/heating");
    if (!data.connected) throw new HubError("Hive is not connected.");
    device = (data.devices ?? []).find((d) => d.id === deviceId);
  } catch (err) {
    // Could not check, so do not change anything. The action stays waiting: they can try again.
    const why = err instanceof HubError ? err.message : "Winston could not be checked.";
    await log.log("write_refused", { id, kind: action.kind, reason: "check_failed" });
    return { status: "refused", reason: "check_failed", message: `Nothing was changed: ${why} Try approving again in a moment.` };
  }

  const before = action.before as Before;
  const name = untrusted(before.name, 60) || "The radiator"; // a device name is outside text: flatten and cut it
  if (!device || device.online === false) {
    await pending.reject(id);
    await log.log("write_refused", { id, kind: action.kind, reason: "device_gone" });
    return { status: "refused", reason: "changed", message: `Nothing was changed: ${name} isn't available any more.` };
  }
  if (device.target !== before.target || device.mode !== before.mode) {
    await pending.reject(id);
    await log.log("write_refused", { id, kind: action.kind, reason: "device_changed", was: before, now: { target: device.target, mode: device.mode } });
    return {
      status: "refused",
      reason: "changed",
      message: `Nothing was changed: ${name} was changed since this card was made (it is now ${deg(device.target)}, ${device.mode.toLowerCase()} mode). Ask again if you still want it.`,
    };
  }

  // Take it. From here the action is spent whatever happens.
  const taken = await pending.take(id);
  if (!taken.ok) return { status: "refused", reason: taken.reason, message: taken.message };

  // What will be said if it is attempted: built only from the kind, validated numbers and the
  // flattened device name.
  const kind = action.kind; // read here: TypeScript does not carry the earlier check into the function below
  const what =
    boost?.ok ? `${name}: ${boost.minutes} minute boost`
    : mode?.ok ? `${name}: ${mode.mode.toLowerCase()} mode`
    : `${name}: target ${deg(target?.ok ? target.target : NaN)}`;

  const outcome = await execute();
  const note: ChangeNote = { status: outcome.status === "done" ? "done" : outcome.status === "failed" ? "failed" : "unconfirmed", summary: what };
  try {
    await deps.announcer?.announce(note);
  } catch {
    // Telling someone must never undo, hide or fail a change that has already happened.
  }
  return outcome;

  async function execute(): Promise<ApprovalOutcome> {
    try {
      if (boost?.ok) {
        const out = await writer.boost(deviceId, boost.minutes);
        await log.log("write_executed", { id, kind, minutes: out.minutes, confirmed: out.confirmed, after: out.after });
        if (out.confirmed) {
          return {
            status: "done",
            message: `Sent: ${name} is boosting for ${out.minutes} minutes in Winston (target ${deg(out.after?.target ?? NaN)}). Hive can take a minute to show it on the radiator and in the Hive app. The boost ends by itself; check what ${name} goes back to.`,
          };
        }
        return {
          status: "unconfirmed",
          message: out.after
            ? `The boost was sent, but Winston doesn't show ${name} boosting yet (it shows ${out.after.mode?.toLowerCase() ?? "an unknown mode"}). It can take a few moments to update: check the heating shortly.`
            : "The boost was sent, but I couldn't check the result. Check the heating shortly.",
        };
      }
      if (mode?.ok) {
        const out = await writer.setMode(deviceId, mode.mode);
        await log.log("write_executed", { id, kind, mode: out.mode, confirmed: out.confirmed, after: out.after });
        if (out.confirmed) {
          return {
            status: "done",
            message: `Sent: ${name} is now in ${out.mode.toLowerCase()} mode in Winston. Hive can take a minute to show it on the radiator and in the Hive app, and decides the target after the switch: check it afterwards.`,
          };
        }
        return {
          status: "unconfirmed",
          message: out.after
            ? `The mode change was sent, but Winston still shows ${name} in ${out.after.mode?.toLowerCase() ?? "an unknown"} mode. It can take a few moments to update: check the heating shortly.`
            : "The mode change was sent, but I couldn't check the result. Check the heating shortly.",
        };
      }
      const out = await writer.setTarget(deviceId, target?.ok ? target.target : NaN);
      await log.log("write_executed", { id, kind, requested: out.requested, confirmed: out.confirmed, after: out.after });
      if (out.confirmed) {
        return { status: "done", message: `Sent: ${name} is now set to ${deg(out.requested)} in Winston. Hive can take a minute to show it on the radiator and in the Hive app.` };
      }
      return {
        status: "unconfirmed",
        message: out.after
          ? `The change was sent, but Winston still shows ${name} at ${deg(out.after.target ?? NaN)}. It can take a few moments to update: check the heating shortly.`
          : "The change was sent, but I couldn't check the result. Check the heating shortly.",
      };
    } catch (err) {
      const message = err instanceof HubError ? err.message : "The change failed unexpectedly.";
      await log.log("write_failed", { id, kind, error: message });
      return { status: "failed", message: `The change was not confirmed: ${message}` };
    }
  }
}

/** The user pressed Reject. */
export async function rejectAction(id: string, pending: PendingStore): Promise<{ ok: boolean; message: string }> {
  const ok = await pending.reject(id);
  return { ok, message: ok ? "Rejected. Nothing was changed." : "That change is no longer waiting." };
}
