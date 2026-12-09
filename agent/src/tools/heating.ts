import { z } from "zod";
import { defineTool } from "./types.js";
import { localTime, round1 } from "./util.js";

interface Slot {
  start: string;
  end: string;
  target: number;
  now?: boolean;
}

interface Device {
  id: string;
  kind: string;
  name: string;
  temp: number;
  target: number;
  mode: string;
  heating: boolean;
  boost_mins?: number;
  battery?: number;
  online?: boolean;
  schedule?: Slot[];
}

interface HeatingReply {
  connected?: boolean;
  error?: string;
  awaiting_code?: boolean;
  lost?: string;
  last_poll?: number;
  devices?: Device[];
}

export const getHeating = defineTool({
  name: "get_heating",
  description:
    "Current state of the Hive heating: the thermostat and each radiator valve, with temperature, " +
    "target, mode (SCHEDULE, MANUAL, OFF or BOOST), whether it is heating, battery, and today's " +
    "schedule. Use for 'is the heating on?', 'how warm is the lounge?' or before looking at history " +
    "(it returns the device ids the history tools need).",
  schema: z.object({}),
  async run(_input, ctx) {
    const data = await ctx.hub.get<HeatingReply>("/api/heating");
    if (!data.connected) {
      return {
        connected: false,
        note: "Hive is not connected" + (data.lost ? `: ${data.lost}` : "") + (data.error ? ` (${data.error})` : ""),
      };
    }
    return {
      connected: true,
      last_updated: data.last_poll ? localTime(data.last_poll) : null,
      problem: data.error || undefined,
      devices: (data.devices ?? []).map((d) => ({
        id: d.id,
        name: d.name,
        kind: d.kind,
        temperature_c: d.temp,
        target_c: d.target,
        mode: d.mode,
        heating_now: d.heating,
        boost_minutes_left: d.mode === "BOOST" ? d.boost_mins : undefined,
        battery_percent: d.battery !== undefined && d.battery >= 0 ? d.battery : undefined,
        online: d.online,
        today_schedule: (d.schedule ?? []).map(
          (s) => `${s.start}-${s.end} at ${s.target}°C${s.now ? " (now)" : ""}`,
        ),
      })),
    };
  },
});

interface Reading {
  t: number;
  temp: number;
  target: number;
  heating: boolean;
}

const MAX_POINTS = 24;

export const getHeatingHistory = defineTool({
  name: "get_heating_history",
  description:
    "Temperature history for one heating device (use get_heating for the id): summary figures " +
    "(lowest, highest, average temperature, share of time heating) plus about 24 evenly spaced " +
    "points. 'hours' is how far back to look: 1 to 744 (31 days), default 24. Use for 'how cold " +
    "did it get last night?' or 'was the heating on this morning?'.",
  schema: z.object({
    device_id: z.string().min(1).describe("Device id from get_heating"),
    hours: z.number().int().min(1).max(744).default(24).describe("Hours to look back"),
  }),
  async run(input, ctx) {
    const route = `/api/heating/devices/${encodeURIComponent(input.device_id)}/history?hours=${input.hours}`;
    const readings = (await ctx.hub.get<Reading[] | null>(route)) ?? [];
    if (readings.length === 0) {
      return { device_id: input.device_id, hours: input.hours, note: "No readings in that period." };
    }
    const temps = readings.map((r) => r.temp);
    const heatingShare = readings.filter((r) => r.heating).length / readings.length;

    const size = Math.ceil(readings.length / MAX_POINTS);
    const points = [];
    for (let i = 0; i < readings.length; i += size) {
      const chunk = readings.slice(i, i + size);
      const first = chunk[0]!;
      points.push({
        time: localTime(first.t),
        temperature_c: round1(chunk.reduce((a, r) => a + r.temp, 0) / chunk.length),
        target_c: first.target,
        heating: chunk.some((r) => r.heating),
      });
    }
    return {
      device_id: input.device_id,
      hours: input.hours,
      from: localTime(readings[0]!.t),
      to: localTime(readings[readings.length - 1]!.t),
      lowest_c: Math.min(...temps),
      highest_c: Math.max(...temps),
      average_c: round1(temps.reduce((a, b) => a + b, 0) / temps.length),
      percent_of_time_heating: Math.round(heatingShare * 100),
      points,
    };
  },
});

interface DayHours {
  day: string;
  hours: number;
}

export const getHeatingWeek = defineTool({
  name: "get_heating_week",
  description:
    "Hours the heating ran on each of the last 7 days for one device (use get_heating for the id). " +
    "This is usage, NOT the programmed schedule (the schedule is in get_heating).",
  schema: z.object({
    device_id: z.string().min(1).describe("Device id from get_heating"),
  }),
  async run(input, ctx) {
    const days = await ctx.hub.get<DayHours[] | null>(
      `/api/heating/devices/${encodeURIComponent(input.device_id)}/week`,
    );
    return { device_id: input.device_id, days: (days ?? []).map((d) => ({ day: d.day, hours: round1(d.hours) })) };
  },
});
