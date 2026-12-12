// The heating writes the agent may make, and nothing else.
//
// This is NOT given to the model's tools. It is only used after the user has approved a
// pending action (docs/AGENTDESIGN.md, section 15). It can call exactly three hub routes:
//
//   POST /api/heating/devices/{id}/target
//   POST /api/heating/devices/{id}/boost
//   POST /api/heating/devices/{id}/mode
//
// It cannot reach heating login/logout, any other write, or any credential endpoint, because
// those routes are not in this file. The agent's limits are tighter than the hub's own: targets
// 5 to 25 °C (the hub allows 5 to 32), boosts 10 to 120 minutes in steps of 5 (the hub allows
// 5 to 360), and modes SCHEDULE, MANUAL or OFF only (a boost has its own route and limits).

import type { Config } from "./config.js";
import { createHubTransport, HubError, type HubTransport } from "./hub.js";

export const TARGET_MIN = 5;
export const TARGET_MAX = 25;
export const BOOST_MIN_MINUTES = 10;
export const BOOST_MAX_MINUTES = 120;
/** The hub raises a boosted device's target to at least this (hub/heating.go, the boost route). */
export const BOOST_TARGET_FLOOR = 22;

/** Whole minutes in steps of 5, 10 to 120. Anything else is refused rather than rounded. */
export function checkBoostMinutes(value: unknown): { ok: true; minutes: number } | { ok: false; message: string } {
  if (typeof value !== "number" || !Number.isFinite(value) || !Number.isInteger(value)) {
    return { ok: false, message: "The boost length must be a whole number of minutes." };
  }
  if (value < BOOST_MIN_MINUTES || value > BOOST_MAX_MINUTES) {
    return { ok: false, message: `A boost must be between ${BOOST_MIN_MINUTES} and ${BOOST_MAX_MINUTES} minutes.` };
  }
  if (value % 5 !== 0) {
    return { ok: false, message: "A boost must be a multiple of 5 minutes (10, 15, 20 and so on)." };
  }
  return { ok: true, minutes: value };
}

/** The hub rounds targets to the nearest half degree; so does the agent, so the card matches. */
export function checkTarget(value: unknown): { ok: true; target: number } | { ok: false; message: string } {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    return { ok: false, message: "The target must be a number of degrees." };
  }
  const target = Math.round(value * 2) / 2;
  if (target < TARGET_MIN || target > TARGET_MAX) {
    return { ok: false, message: `The target must be between ${TARGET_MIN} and ${TARGET_MAX} °C.` };
  }
  return { ok: true, target };
}

/** The modes the agent may switch a radiator to. BOOST is not one: use the boost route. */
export const MODES = ["SCHEDULE", "MANUAL", "OFF"] as const;
export type Mode = (typeof MODES)[number];

/** Exact match only: no case folding or guessing, so the card says what is sent. */
export function checkMode(value: unknown): { ok: true; mode: Mode } | { ok: false; message: string } {
  if (typeof value === "string" && (MODES as readonly string[]).includes(value)) {
    return { ok: true, mode: value as Mode };
  }
  return { ok: false, message: "The mode must be SCHEDULE, MANUAL or OFF." };
}

/** Device ids are Hive's own (UUID-like). Anything else could change the route, so refuse it. */
const DEVICE_ID = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,79}$/;

export function checkDeviceId(id: unknown): id is string {
  return typeof id === "string" && DEVICE_ID.test(id);
}

export interface DeviceState {
  id: string;
  name?: string;
  target?: number;
  mode?: string;
  boost_mins?: number;
}

export interface WriteOutcome {
  /** What was sent. */
  requested: number;
  /** What Winston reports for the device straight afterwards, if it could be read. */
  after: DeviceState | undefined;
  /** True only if the device now shows the requested target. */
  confirmed: boolean;
}

export interface BoostOutcome {
  /** The minutes that were sent. */
  minutes: number;
  /** What Winston reports for the device straight afterwards, if it could be read. */
  after: DeviceState | undefined;
  /** True only if the device now shows a boost. */
  confirmed: boolean;
}

export interface ModeOutcome {
  /** The mode that was sent. */
  mode: Mode;
  /** What Winston reports for the device straight afterwards, if it could be read. */
  after: DeviceState | undefined;
  /** True only if the device now shows the requested mode. */
  confirmed: boolean;
}

export interface HeatingWriter {
  setTarget(deviceId: string, target: number): Promise<WriteOutcome>;
  boost(deviceId: string, minutes: number): Promise<BoostOutcome>;
  setMode(deviceId: string, mode: Mode): Promise<ModeOutcome>;
}

interface HeatingReply {
  devices?: DeviceState[];
}

export function createHeatingWriter(transport: HubTransport): HeatingWriter {
  /** POST one of the two allowed routes, then read the device back. Never repeats a write. */
  async function send(deviceId: string, action: "target" | "boost" | "mode", body: Record<string, number | string>): Promise<DeviceState | undefined> {
    try {
      await transport.request("POST", `/api/heating/devices/${encodeURIComponent(deviceId)}/${action}`, body);
    } catch (err) {
      // With no status, we never heard back: the change may or may not have happened.
      if (err instanceof HubError && err.status === undefined) {
        throw new HubError(
          `${err.message} The change may or may not have been applied: check the heating before trying again.`,
        );
      }
      throw err;
    }

    // Read it back so the answer is what Winston now says, not what we hoped.
    try {
      const reply = await transport.request<HeatingReply>("GET", "/api/heating");
      const d = reply.devices?.find((x) => x.id === deviceId);
      if (d) return { id: d.id, name: d.name, target: d.target, mode: d.mode, boost_mins: d.boost_mins }; // only what we report
    } catch {
      // The write went through; only the check failed.
    }
    return undefined;
  }

  return {
    async setTarget(deviceId, target) {
      if (!checkDeviceId(deviceId)) throw new HubError("That isn't a valid device id.");
      const checked = checkTarget(target);
      if (!checked.ok) throw new HubError(checked.message);
      const after = await send(deviceId, "target", { target: checked.target });
      return { requested: checked.target, after, confirmed: after?.target === checked.target };
    },

    async boost(deviceId, minutes) {
      if (!checkDeviceId(deviceId)) throw new HubError("That isn't a valid device id.");
      const checked = checkBoostMinutes(minutes);
      if (!checked.ok) throw new HubError(checked.message);
      const after = await send(deviceId, "boost", { minutes: checked.minutes });
      return { minutes: checked.minutes, after, confirmed: after?.mode === "BOOST" };
    },

    async setMode(deviceId, mode) {
      if (!checkDeviceId(deviceId)) throw new HubError("That isn't a valid device id.");
      const checked = checkMode(mode);
      if (!checked.ok) throw new HubError(checked.message);
      const after = await send(deviceId, "mode", { mode: checked.mode });
      return { mode: checked.mode, after, confirmed: after?.mode === checked.mode };
    },
  };
}

export function createHeatingWriterFor(config: Pick<Config, "hubUrl" | "winstonDir">, fetchImpl?: typeof fetch): HeatingWriter {
  return createHeatingWriter(createHubTransport(config, fetchImpl));
}
