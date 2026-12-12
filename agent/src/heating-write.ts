// The heating writes the agent may make, and nothing else.
//
// This is NOT given to the model's tools. It is only used after the user has approved a
// pending action (docs/AGENTDESIGN.md, section 15). It can call exactly one hub route:
//
//   POST /api/heating/devices/{id}/target
//
// It cannot reach heating login/logout, any other write, or any credential endpoint,
// because those routes are not in this file. The agent's limits are tighter than the
// hub's own (5 to 32 °C): 5 to 25 °C here.

import type { Config } from "./config.js";
import { createHubTransport, HubError, type HubTransport } from "./hub.js";

export const TARGET_MIN = 5;
export const TARGET_MAX = 25;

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
}

export interface WriteOutcome {
  /** What was sent. */
  requested: number;
  /** What Winston reports for the device straight afterwards, if it could be read. */
  after: DeviceState | undefined;
  /** True only if the device now shows the requested target. */
  confirmed: boolean;
}

export interface HeatingWriter {
  setTarget(deviceId: string, target: number): Promise<WriteOutcome>;
}

interface HeatingReply {
  devices?: DeviceState[];
}

export function createHeatingWriter(transport: HubTransport): HeatingWriter {
  return {
    async setTarget(deviceId, target) {
      if (!checkDeviceId(deviceId)) throw new HubError("That isn't a valid device id.");
      const checked = checkTarget(target);
      if (!checked.ok) throw new HubError(checked.message);

      try {
        await transport.request("POST", `/api/heating/devices/${encodeURIComponent(deviceId)}/target`, {
          target: checked.target,
        });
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
      let after: DeviceState | undefined;
      try {
        const reply = await transport.request<HeatingReply>("GET", "/api/heating");
        const d = reply.devices?.find((x) => x.id === deviceId);
        if (d) after = { id: d.id, name: d.name, target: d.target, mode: d.mode }; // only what we report
      } catch {
        // The write went through; only the check failed.
      }
      return { requested: checked.target, after, confirmed: after?.target === checked.target };
    },
  };
}

export function createHeatingWriterFor(config: Pick<Config, "hubUrl" | "winstonDir">, fetchImpl?: typeof fetch): HeatingWriter {
  return createHeatingWriter(createHubTransport(config, fetchImpl));
}
