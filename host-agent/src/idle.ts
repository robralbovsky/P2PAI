// Availability: only sell compute when the owner isn't using the machine (configurable),
// and never on battery (macOS laptops) unless explicitly allowed.
import { execFile } from "node:child_process";
import os from "node:os";
import { promisify } from "node:util";
import type { Availability } from "@p2pai/shared";

const exec = promisify(execFile);

async function run(cmd: string, args: string[]): Promise<string | null> {
  try {
    const { stdout } = await exec(cmd, args, { timeout: 8000, windowsHide: true });
    return stdout;
  } catch {
    return null;
  }
}

const WIN_IDLE_PS = `
Add-Type @'
using System; using System.Runtime.InteropServices;
public static class P2PIdle {
  [StructLayout(LayoutKind.Sequential)] struct LII { public uint cbSize; public uint dwTime; }
  [DllImport("user32.dll")] static extern bool GetLastInputInfo(ref LII p);
  public static uint Ms() { var l = new LII(); l.cbSize = (uint)Marshal.SizeOf(l); GetLastInputInfo(ref l); return (uint)Environment.TickCount - l.dwTime; }
}
'@
[P2PIdle]::Ms()`;

/** Seconds since last keyboard/mouse input, or null if unknown on this platform. */
export async function idleSeconds(): Promise<number | null> {
  if (process.platform === "darwin") {
    const out = await run("ioreg", ["-c", "IOHIDSystem", "-d", "4"]);
    const ns = out?.match(/"HIDIdleTime"\s*=\s*(\d+)/)?.[1];
    return ns ? Number(BigInt(ns) / 1_000_000n) / 1000 : null;
  }
  if (process.platform === "win32") {
    const out = await run("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", WIN_IDLE_PS]);
    const ms = out ? Number(out.trim().split(/\s+/).pop()) : NaN;
    return Number.isFinite(ms) ? ms / 1000 : null;
  }
  const out = await run("xprintidle", []); // Linux/X11, optional
  const ms = out ? Number(out.trim()) : NaN;
  return Number.isFinite(ms) ? ms / 1000 : null;
}

export async function onBattery(): Promise<boolean | null> {
  if (process.platform !== "darwin") return null;
  const out = await run("pmset", ["-g", "batt"]);
  if (!out) return null;
  return /'Battery Power'/.test(out);
}

export interface IdlePolicy {
  /** 0 = always available. Otherwise require this many minutes without user input. */
  requireIdleMinutes: number;
  allowBattery: boolean;
}

export async function checkAvailability(policy: IdlePolicy, draining: boolean): Promise<Availability> {
  const [idle, battery] = await Promise.all([
    policy.requireIdleMinutes > 0 ? idleSeconds() : Promise.resolve(null),
    onBattery(),
  ]);
  const base = { idleSeconds: idle, onBattery: battery };
  if (draining) return { available: false, reason: "agent shutting down", ...base };
  if (battery === true && !policy.allowBattery) return { available: false, reason: "on battery power", ...base };
  if (policy.requireIdleMinutes > 0) {
    if (idle !== null && idle < policy.requireIdleMinutes * 60) {
      return { available: false, reason: `user active (idle ${Math.round(idle)}s < ${policy.requireIdleMinutes}m)`, ...base };
    }
    // Heavy foreground CPU load also means the owner is busy (loadavg is 0 on Windows).
    const load = os.loadavg()[0]! / Math.max(1, os.cpus().length);
    if (load > 0.85) return { available: false, reason: `high CPU load (${load.toFixed(2)})`, ...base };
  }
  return { available: true, reason: null, ...base };
}
