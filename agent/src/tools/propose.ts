// Write tools. They only PROPOSE: nothing here changes the heating. A proposal waits in the
// pending store until the user presses Approve (docs/AGENTDESIGN.md, section 15).
//
// The approval card is built here from the device's real state, never from anything the
// model wrote, so the model cannot describe one change and get another approved.

import { z } from "zod";
import {
  BOOST_MAX_MINUTES,
  BOOST_MIN_MINUTES,
  BOOST_TARGET_FLOOR,
  checkBoostMinutes,
  checkDeviceId,
  checkMode,
  checkTarget,
  MODES,
  TARGET_MAX,
  TARGET_MIN,
  type Mode,
} from "../heating-write.js";
import type { Card } from "../pending.js";
import { defineTool, ToolRefusal } from "./types.js";
import { untrusted } from "./util.js";

interface Device {
  id: string;
  kind?: string;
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

/**
 * The boost card. The target a boost leaves is worked out the way the hub does it (the higher of
 * the current target and 22 °C), so the card says what will really happen. What a radiator does
 * when the boost ends is Hive's behaviour, not Winston's, so the card says to check, not promise.
 */
export function boostCard(d: Device, minutes: number): Card {
  const name = untrusted(d.name, 60) || "Radiator";
  const boostTarget = Math.max(d.target, BOOST_TARGET_FLOOR);
  const warnings: string[] = [];
  if (d.mode === "OFF") {
    warnings.push(`${name} is switched OFF. A boost will turn it on and heat it.`);
  } else if (d.mode === "SCHEDULE") {
    warnings.push(`${name} follows its schedule. The boost overrides the schedule until it ends.`);
  }
  warnings.push(
    `The boost lasts ${minutes} minutes and ends by itself. Hive then decides what ${name} goes back to ` +
      `(normally its earlier mode and target), so check it afterwards. To cancel it early, ask to switch ${name} to another mode (or use the Hive app).`,
  );
  return {
    title: `Boost ${name} for ${minutes} minutes`,
    lines: [
      `Radiator: ${name}`,
      `Now: target ${deg(d.target)}, ${d.mode.toLowerCase()} mode, room at ${deg(d.temp)}`,
      `Change: boost for ${minutes} minutes, target ${deg(d.target)} → ${deg(boostTarget)}`,
    ],
    warnings,
  };
}

/**
 * The mode card. The hub's mode route sends only the mode: what target the radiator then uses is
 * Hive's decision (seen in the boost trial: an OFF radiator kept a boost's 22 °C for a few minutes).
 * So the card shows the target Winston shows now and says Hive decides, rather than promising one.
 */
export function modeCard(d: Device, mode: Mode): Card {
  const name = untrusted(d.name, 60) || "Radiator";
  const warnings: string[] = [];
  if (d.mode === "BOOST") {
    warnings.push(`A boost is running (${d.boost_mins ?? "?"} minutes left). This cancels it.`);
  }
  if (d.mode === "OFF") {
    warnings.push(`${name} is switched OFF. This turns it on.`);
  }
  if (mode === "OFF") {
    warnings.push(`${name} will stop heating until it is switched back on.`);
  } else if (mode === "MANUAL") {
    warnings.push(
      `Winston shows a target of ${deg(d.target)} (room at ${deg(d.temp)}). Hive decides the target after the switch, ` +
        "and the radiator heats whenever the room is below it. Check afterwards.",
    );
  } else {
    warnings.push(`${name} will follow its schedule: the schedule decides the target and when it heats.`);
  }
  return {
    title: `Switch ${name} to ${mode.toLowerCase()}`,
    lines: [
      `Radiator: ${name}`,
      `Now: ${d.mode.toLowerCase()} mode, target ${deg(d.target)}, room at ${deg(d.temp)}`,
      `Change: mode ${d.mode.toLowerCase()} → ${mode.toLowerCase()}`,
    ],
    warnings,
  };
}

export const proposeHeatingMode = defineTool({
  name: "propose_heating_mode",
  description:
    "Propose switching ONE radiator's mode: SCHEDULE (follow its schedule), MANUAL (hold a fixed " +
    "target) or OFF. This also ends a running boost, so it is how a boost is cancelled. This does NOT " +
    "change anything: it shows the user an approval card, and nothing happens unless they press Approve. " +
    "Radiators only: the main thermostat cannot be switched from here. Needs the exact device id from " +
    "get_heating and a mode the user actually asked for: 'turn it off' is OFF, 'back on its schedule' is " +
    "SCHEDULE. If they only say 'turn it on' or 'cancel the boost', ask which mode they want.",
  schema: z.object({
    device_id: z.string().describe("The device id exactly as returned by get_heating."),
    mode: z.enum(MODES).describe("SCHEDULE, MANUAL or OFF, exactly as written."),
  }),
  async run(input, ctx) {
    const pending = ctx.pending;
    if (!pending) throw new ToolRefusal("Changes are switched off, so nothing can be proposed.");

    if (!checkDeviceId(input.device_id)) {
      throw new ToolRefusal("That is not a valid device id. Use get_heating to find the exact id.");
    }
    const checked = checkMode(input.mode);
    if (!checked.ok) throw new ToolRefusal(checked.message);

    const data = await ctx.hub.get<HeatingReply>("/api/heating");
    if (!data.connected) throw new ToolRefusal("Hive is not connected, so nothing can be changed.");
    const device = (data.devices ?? []).find((d) => d.id === input.device_id);
    if (!device) throw new ToolRefusal("There is no device with that id. Use get_heating to find the exact id.");
    const name = untrusted(device.name, 60);
    if (device.online === false) throw new ToolRefusal(`${name} is offline, so it can't be changed.`);
    if (device.kind === "thermostat") {
      throw new ToolRefusal(`${name} is the main thermostat. Only individual radiators can be switched from here: use the Hive app for the thermostat.`);
    }
    if (device.mode === checked.mode) {
      throw new ToolRefusal(`${name} is already in ${checked.mode.toLowerCase()} mode. Nothing to change.`);
    }

    const result = await pending.propose({
      kind: "heating.mode",
      params: { device_id: device.id, mode: checked.mode },
      before: { target: device.target, mode: device.mode, name: device.name },
      card: modeCard(device, checked.mode),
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

export const proposeHeatingBoost = defineTool({
  name: "propose_heating_boost",
  description:
    "Propose a timed boost for ONE radiator. This does NOT change anything: it shows the user an " +
    "approval card, and nothing happens unless they press Approve. A boost heats the radiator " +
    `(to at least ${BOOST_TARGET_FLOOR} °C) for a set time. Length: ${BOOST_MIN_MINUTES} to ${BOOST_MAX_MINUTES} minutes, ` +
    "in steps of 5. Radiators only: the main thermostat cannot be boosted from here. Needs the exact device id " +
    "from get_heating and a length the user asked for: if they did not say how long, ask them instead.",
  schema: z.object({
    device_id: z.string().describe("The device id exactly as returned by get_heating."),
    minutes: z.number().describe(`Boost length in minutes: ${BOOST_MIN_MINUTES} to ${BOOST_MAX_MINUTES}, a multiple of 5.`),
  }),
  async run(input, ctx) {
    const pending = ctx.pending;
    if (!pending) throw new ToolRefusal("Changes are switched off, so nothing can be proposed.");

    if (!checkDeviceId(input.device_id)) {
      throw new ToolRefusal("That is not a valid device id. Use get_heating to find the exact id.");
    }
    const checked = checkBoostMinutes(input.minutes);
    if (!checked.ok) throw new ToolRefusal(checked.message);

    const data = await ctx.hub.get<HeatingReply>("/api/heating");
    if (!data.connected) throw new ToolRefusal("Hive is not connected, so nothing can be changed.");
    const device = (data.devices ?? []).find((d) => d.id === input.device_id);
    if (!device) throw new ToolRefusal("There is no device with that id. Use get_heating to find the exact id.");
    const name = untrusted(device.name, 60);
    if (device.online === false) throw new ToolRefusal(`${name} is offline, so it can't be changed.`);
    if (device.kind === "thermostat") {
      throw new ToolRefusal(`${name} is the main thermostat. Only individual radiators can be boosted from here: use the Hive app for the thermostat.`);
    }
    if (device.mode === "BOOST") {
      throw new ToolRefusal(`${name} is already boosting (${device.boost_mins ?? "?"} minutes left). Nothing to change.`);
    }

    const result = await pending.propose({
      kind: "heating.boost",
      params: { device_id: device.id, minutes: checked.minutes },
      before: { target: device.target, mode: device.mode, name: device.name },
      card: boostCard(device, checked.minutes),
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
