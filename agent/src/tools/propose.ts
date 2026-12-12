// Write tools. They only PROPOSE: nothing here changes the heating. A proposal waits in the
// pending store until the user presses Approve (docs/AGENTDESIGN.md, section 15).
//
// The approval card is built here from the device's real state, never from anything the
// model wrote, so the model cannot describe one change and get another approved.

import { z } from "zod";
import { checkDeviceId, checkTarget, TARGET_MAX, TARGET_MIN } from "../heating-write.js";
import type { Card } from "../pending.js";
import { defineTool, ToolRefusal } from "./types.js";
import { untrusted } from "./util.js";

interface Device {
  id: string;
  name: string;
  temp: number;
  target: number;
  mode: string;
  online?: boolean;
  boost_mins?: number;
}

interface HeatingReply {
  connected?: boolean;
  devices?: Device[];
}

const deg = (n: number) => `${n} °C`;

/** Exported so tests can check the card against the device, independent of the model. */
export function targetCard(d: Device, target: number): Card {
  const name = untrusted(d.name, 60) || "Radiator";
  const warnings: string[] = [];
  if (d.mode === "OFF") {
    warnings.push(`${name} is switched OFF. Setting a target will also switch it to MANUAL, and it will start heating.`);
  } else if (d.mode === "SCHEDULE") {
    warnings.push(`${name} follows its schedule. The schedule may replace this target at its next change.`);
  } else if (d.mode === "BOOST") {
    warnings.push(`A boost is running (${d.boost_mins ?? "?"} minutes left). This changes its target.`);
  }
  return {
    title: `Set ${name} to ${deg(target)}`,
    lines: [
      `Radiator: ${name}`,
      `Now: target ${deg(d.target)}, ${d.mode.toLowerCase()} mode, room at ${deg(d.temp)}`,
      `Change: target ${deg(d.target)} → ${deg(target)}`,
    ],
    warnings,
  };
}

export const proposeHeatingTarget = defineTool({
  name: "propose_heating_target",
  description:
    "Propose changing one radiator's or thermostat's target temperature. This does NOT change " +
    "anything: it shows the user an approval card, and nothing happens unless they press Approve. " +
    `Allowed range is ${TARGET_MIN} to ${TARGET_MAX} °C. Needs the exact device id from get_heating ` +
    "(never a guess), and a specific temperature the user asked for. One device per call. Do not " +
    "use it when the user's request is vague: ask them which room and what temperature.",
  schema: z.object({
    device_id: z.string().describe("The device id exactly as returned by get_heating."),
    target_c: z.number().describe(`Target in °C, between ${TARGET_MIN} and ${TARGET_MAX}.`),
  }),
  async run(input, ctx) {
    const pending = ctx.pending;
    if (!pending) throw new ToolRefusal("Changes are switched off, so nothing can be proposed.");

    if (!checkDeviceId(input.device_id)) {
      throw new ToolRefusal("That is not a valid device id. Use get_heating to find the exact id.");
    }
    const checked = checkTarget(input.target_c);
    if (!checked.ok) throw new ToolRefusal(checked.message);

    // Read the device now, so the card shows what is true, not what the model remembers.
    const data = await ctx.hub.get<HeatingReply>("/api/heating");
    if (!data.connected) throw new ToolRefusal("Hive is not connected, so nothing can be changed.");
    const device = (data.devices ?? []).find((d) => d.id === input.device_id);
    if (!device) throw new ToolRefusal("There is no device with that id. Use get_heating to find the exact id.");
    if (device.online === false) throw new ToolRefusal(`${untrusted(device.name, 60)} is offline, so it can't be changed.`);
    if (device.mode !== "OFF" && device.target === checked.target) {
      throw new ToolRefusal(`${untrusted(device.name, 60)} is already set to ${deg(checked.target)}. Nothing to change.`);
    }

    const result = await pending.propose({
      kind: "heating.target",
      params: { device_id: device.id, target: checked.target },
      before: { target: device.target, mode: device.mode, name: device.name },
      card: targetCard(device, checked.target),
    });
    if (!result.ok) throw new ToolRefusal(result.message);

    return {
      status: "waiting_for_approval",
      already_waiting: result.duplicate || undefined,
      summary: result.action.card.title,
      note: "Nothing has changed. The user sees an approval card and must press Approve. Tell them it is waiting for their approval; do not say it has been done.",
    };
  },
});
