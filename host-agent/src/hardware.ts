// Hardware detection. Claims made here are verified server-side by throughput benchmarks.
import { execFile } from "node:child_process";
import os from "node:os";
import { promisify } from "node:util";
import type { HardwareInfo } from "@p2pai/shared";

const exec = promisify(execFile);

async function run(cmd: string, args: string[], timeoutMs = 5000): Promise<string | null> {
  try {
    const { stdout } = await exec(cmd, args, { timeout: timeoutMs, windowsHide: true });
    return stdout.trim();
  } catch {
    return null;
  }
}

async function detectMac(): Promise<Pick<HardwareInfo, "chip" | "gpuCores" | "gpus">> {
  const brand = await run("sysctl", ["-n", "machdep.cpu.brand_string"]);
  const chip = brand && /apple/i.test(brand) ? brand : null;
  // GPU core count distinguishes binned M3/M4 Max (different memory bandwidth).
  const displays = await run("system_profiler", ["SPDisplaysDataType"], 10_000);
  const cores = displays?.match(/Total Number of Cores:\s*(\d+)/i)?.[1];
  const gpuName = displays?.match(/Chipset Model:\s*(.+)/i)?.[1]?.trim();
  return {
    chip,
    gpuCores: cores ? Number(cores) : null,
    gpus: gpuName ? [{ name: gpuName, vramBytes: null }] : [],
  };
}

async function detectNvidia(): Promise<HardwareInfo["gpus"]> {
  const out = await run("nvidia-smi", ["--query-gpu=name,memory.total", "--format=csv,noheader,nounits"]);
  if (!out) return [];
  return out
    .split(/\r?\n/)
    .map((line) => line.split(",").map((s) => s.trim()))
    .filter((p) => p[0])
    .map(([name, mib]) => ({ name: name!, vramBytes: mib ? Number(mib) * 1024 * 1024 : null }));
}

export async function detectHardware(): Promise<HardwareInfo> {
  const platform = process.platform;
  const cpus = os.cpus();
  const base = {
    platform,
    arch: process.arch,
    cpuModel: cpus[0]?.model?.trim() || "unknown",
    cpuCores: cpus.length,
    totalMemBytes: os.totalmem(),
  };
  if (platform === "darwin") return { ...base, ...(await detectMac()) };
  return { ...base, chip: null, gpuCores: null, gpus: await detectNvidia() };
}

export function describeHardware(hw: HardwareInfo): string {
  const mem = `${Math.round(hw.totalMemBytes / 1024 ** 3)} GB`;
  const gpu = hw.gpus.length ? ` | GPU: ${hw.gpus.map((g) => g.name).join(", ")}${hw.gpuCores ? ` (${hw.gpuCores} cores)` : ""}` : "";
  return `${hw.chip ?? hw.cpuModel} | ${mem} RAM | ${hw.platform}/${hw.arch}${gpu}`;
}
