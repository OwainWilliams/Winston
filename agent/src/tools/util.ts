// Small helpers shared by the tools. Tool results go to the model, so they are
// kept short, readable and free of anything private.

const localFormat = new Intl.DateTimeFormat("en-GB", {
  weekday: "short",
  day: "2-digit",
  month: "short",
  hour: "2-digit",
  minute: "2-digit",
  hour12: false,
});

/** Unix seconds -> "Wed, 09 Dec, 14:30" in the PC's local time. */
export function localTime(unixSeconds: number): string {
  return localFormat.format(new Date(unixSeconds * 1000));
}

/** Round to one decimal place. */
export function round1(n: number): number {
  return Math.round(n * 10) / 10;
}

/**
 * Text that came from outside Winston (GitHub titles, site error messages).
 * Collapse whitespace and cut it short. The system prompt tells the model to
 * treat all of it as data, not instructions.
 */
export function untrusted(text: unknown, max = 120): string {
  const flat = String(text ?? "")
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u001f\u007f]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  return flat.length > max ? flat.slice(0, max - 1) + "…" : flat;
}

/** Keep a tool result from filling the model's context. */
export function capText(text: string, max = 6000): string {
  return text.length > max ? text.slice(0, max) + "\n[result truncated]" : text;
}
