// Minimal structured logger (JSON lines in prod, readable in TTY). Zero deps.
const levels = { debug: 10, info: 20, warn: 30, error: 40 } as const;
type Level = keyof typeof levels;
const threshold = levels[(process.env.P2P_LOG_LEVEL as Level) ?? "info"] ?? levels.info;
const pretty = process.stdout.isTTY && !process.env.P2P_LOG_JSON;

function emit(level: Level, msg: string, ctx?: Record<string, unknown>) {
  if (levels[level] < threshold) return;
  const time = new Date().toISOString();
  if (pretty) {
    const extra = ctx && Object.keys(ctx).length ? " " + JSON.stringify(ctx) : "";
    const out = `${time.slice(11, 23)} ${level.toUpperCase().padEnd(5)} ${msg}${extra}`;
    (level === "error" || level === "warn" ? console.error : console.log)(out);
  } else {
    console.log(JSON.stringify({ time, level, msg, ...ctx }));
  }
}

export const log = {
  debug: (m: string, c?: Record<string, unknown>) => emit("debug", m, c),
  info: (m: string, c?: Record<string, unknown>) => emit("info", m, c),
  warn: (m: string, c?: Record<string, unknown>) => emit("warn", m, c),
  error: (m: string, c?: Record<string, unknown>) => emit("error", m, c),
};
