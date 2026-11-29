// Tiny logger matching the orchestrator's format.
const pretty = process.stdout.isTTY && !process.env.P2P_LOG_JSON;
const debugOn = process.env.P2P_LOG_LEVEL === "debug";

function emit(level: string, msg: string, ctx?: Record<string, unknown>) {
  const clean = ctx ? Object.fromEntries(Object.entries(ctx).filter(([, v]) => v !== undefined)) : undefined;
  const time = new Date().toISOString();
  const line = pretty
    ? `${time.slice(11, 23)} ${level.toUpperCase().padEnd(5)} ${msg}${clean && Object.keys(clean).length ? " " + JSON.stringify(clean) : ""}`
    : JSON.stringify({ time, level, msg, ...clean });
  (level === "warn" || level === "error" ? console.error : console.log)(line);
}

export const log = {
  debug: (m: string, c?: Record<string, unknown>) => debugOn && emit("debug", m, c),
  info: (m: string, c?: Record<string, unknown>) => emit("info", m, c),
  warn: (m: string, c?: Record<string, unknown>) => emit("warn", m, c),
  error: (m: string, c?: Record<string, unknown>) => emit("error", m, c),
};
