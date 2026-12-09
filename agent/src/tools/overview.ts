import { z } from "zod";
import { defineTool } from "./types.js";

interface SummaryReply {
  demo?: boolean;
  modules?: { id: string; title?: string; headline: string; detail: string; level: string }[];
}

export const getOverview = defineTool({
  name: "get_overview",
  description:
    "One line per Winston area (heating, websites, GitHub and any add-ons) with a status level " +
    "(ok, warn, bad, or off when not set up). Use this FIRST for open questions such as " +
    "'is anything wrong?' or 'what needs attention?', then call a specific tool for detail.",
  schema: z.object({}),
  async run(_input, ctx) {
    const data = await ctx.hub.get<SummaryReply>("/api/summary");
    const hidden = ctx.excludeModules ?? [];
    const modules = (data.modules ?? [])
      .filter((m) => !hidden.includes(m.id))
      .map((m) => ({
        id: m.id,
        title: m.title,
        level: m.level,
        headline: m.headline,
        detail: m.detail,
      }));
    return {
      demo_mode: data.demo === true,
      needs_attention: modules.filter((m) => m.level === "warn" || m.level === "bad").map((m) => m.id),
      modules,
    };
  },
});
