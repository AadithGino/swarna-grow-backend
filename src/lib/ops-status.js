/**
 * Private server snapshot for the owner: health, disk, memory, CPU, and the
 * SwarnaGrow API and worker logs. Readings come from the kernel so the
 * status check itself does not inflate CPU.
 */
import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { getReadinessState } from "./readiness.js";

const execFileAsync = promisify(execFile);

export const OPS_PROCESSES = ["swarnagrow-api", "swarnagrow-worker"];
export const CPU_SAMPLE_MS = 1000;
const LOG_TAIL_BYTES = 256 * 1024;
const DEFAULT_LOG_LINES = 80;
const MAX_LOG_LINES = 200;
const CLOCK_TICKS = 100;
const PROCESS_MATCH = {
  "swarnagrow-api": "src/server.js",
  "swarnagrow-worker": "src/workers/index.js",
};

export function opsLogLines(raw) {
  const parsed = Number.parseInt(String(raw ?? ""), 10);
  if (!Number.isFinite(parsed)) return DEFAULT_LOG_LINES;
  return Math.min(MAX_LOG_LINES, Math.max(1, parsed));
}

/** Strip credentials and bearer tokens before a log line leaves the server. */
export function redactLogLine(line) {
  return String(line)
    .replace(/(mongodb(?:\+srv)?:\/\/)([^@\s/]+)@/gi, "$1***@")
    .replace(/(Bearer\s+)[A-Za-z0-9._-]+/gi, "$1***")
    .replace(
      /((?:password|passwd|secret|token|authorization|api[-_]?key|private[-_]?key)"?\s*[:=]\s*"?)([^"',}\s]+)/gi,
      "$1***",
    );
}

function pm2LogDir() {
  return process.env.PM2_HOME
    ? path.join(process.env.PM2_HOME, "logs")
    : path.join(os.homedir(), ".pm2", "logs");
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function round1(value) {
  return Math.round(value * 10) / 10;
}

async function tailLog(filePath, lines) {
  let handle;
  try {
    handle = await fs.promises.open(filePath, "r");
    const { size } = await handle.stat();
    const start = Math.max(0, size - LOG_TAIL_BYTES);
    const length = size - start;
    const buffer = Buffer.alloc(length);
    if (length) await handle.read(buffer, 0, length, start);
    const text = buffer.toString("utf8");
    const rows = text.split(/\r?\n/).filter((line) => line.length > 0);
    const sliced = start > 0 ? rows.slice(1) : rows;
    return sliced.slice(-lines).map(redactLogLine);
  } catch (error) {
    if (error?.code === "ENOENT") return [];
    return [`(could not read log: ${error.code ?? "error"})`];
  } finally {
    await handle?.close();
  }
}

function osCpuTimes() {
  let idle = 0;
  let total = 0;
  for (const cpu of os.cpus()) {
    idle += cpu.times.idle;
    total += Object.values(cpu.times).reduce((sum, value) => sum + value, 0);
  }
  return { idle, total };
}

async function linuxCpuTimes() {
  const text = await fs.promises.readFile("/proc/stat", "utf8");
  const parts = text.split("\n")[0].trim().split(/\s+/).slice(1).map(Number);
  const idle = (parts[3] || 0) + (parts[4] || 0);
  const total = parts.reduce((sum, value) => sum + value, 0);
  return { idle, total };
}

async function hostCpuTimes() {
  if (process.platform === "linux") {
    try {
      return await linuxCpuTimes();
    } catch {
      return osCpuTimes();
    }
  }
  return osCpuTimes();
}

function busyPercent(before, after) {
  const idle = after.idle - before.idle;
  const total = after.total - before.total;
  if (total <= 0) return null;
  return round1(Math.max(0, Math.min(100, (1 - idle / total) * 100)));
}

function parseProcStat(text) {
  const end = text.lastIndexOf(")");
  if (end < 0) return null;
  const rest = text.slice(end + 2).trim().split(/\s+/);
  const utime = Number(rest[11]);
  const stime = Number(rest[12]);
  const startTicks = Number(rest[19]);
  if (![utime, stime, startTicks].every(Number.isFinite)) return null;
  return { ticks: utime + stime, startTicks };
}

function envValue(environ, key) {
  const prefix = `${key}=`;
  for (const entry of environ.split("\0")) {
    if (entry.startsWith(prefix)) return entry.slice(prefix.length);
  }
  return null;
}

async function linuxUptimeSeconds() {
  const text = await fs.promises.readFile("/proc/uptime", "utf8");
  return Number(text.split(/\s+/)[0]);
}

async function findLinuxProcesses() {
  const found = {};
  let entries;
  try {
    entries = await fs.promises.readdir("/proc");
  } catch {
    return found;
  }
  for (const entry of entries) {
    if (!/^\d+$/.test(entry)) continue;
    let cmdline;
    try {
      cmdline = await fs.promises.readFile(`/proc/${entry}/cmdline`, "utf8");
    } catch {
      continue;
    }
    const args = cmdline.split("\0").filter(Boolean);
    const executable = (args[0] ?? "").split("/").pop();
    if (executable !== "node") continue;
    const name = OPS_PROCESSES.find((processName) => args.includes(PROCESS_MATCH[processName]));
    if (!name || found[name]) continue;
    try {
      const cwd = await fs.promises.readlink(`/proc/${entry}/cwd`);
      if (!cwd.includes("swarnagrow-backend")) continue;
      const environ = await fs.promises.readFile(`/proc/${entry}/environ`, "utf8");
      const envName = envValue(environ, "name");
      if (envName && envName !== name) continue;
      const restartsRaw = envValue(environ, "restart_time");
      const restarts = restartsRaw == null ? null : Number.parseInt(restartsRaw, 10);
      found[name] = {
        pid: Number(entry),
        restarts: Number.isFinite(restarts) ? restarts : null,
      };
    } catch {
      // Process exited while the snapshot was reading it.
    }
  }
  return found;
}

async function readLinuxProcess(pid) {
  const [statText, statusText] = await Promise.all([
    fs.promises.readFile(`/proc/${pid}/stat`, "utf8"),
    fs.promises.readFile(`/proc/${pid}/status`, "utf8"),
  ]);
  const stat = parseProcStat(statText);
  const rss = statusText.match(/^VmRSS:\s+(\d+)\s+kB/m);
  return {
    ticks: stat?.ticks ?? null,
    startTicks: stat?.startTicks ?? null,
    memoryBytes: rss ? Number(rss[1]) * 1024 : null,
  };
}

function parsePsTime(value) {
  const text = String(value ?? "").trim();
  const daySplit = text.split("-");
  const clock = daySplit.length === 2 ? daySplit[1] : daySplit[0];
  const days = daySplit.length === 2 ? Number(daySplit[0]) : 0;
  const parts = clock.split(":").map(Number);
  if (parts.some((part) => !Number.isFinite(part))) return null;
  let seconds = days * 86400;
  if (parts.length === 3) seconds += parts[0] * 3600 + parts[1] * 60 + parts[2];
  else if (parts.length === 2) seconds += parts[0] * 60 + parts[1];
  else seconds += parts[0] || 0;
  return seconds;
}

async function findPortableProcesses() {
  const found = {};
  try {
    const { stdout } = await execFileAsync("ps", ["-axo", "pid=,rss=,time=,etime=,command="], {
      timeout: 3000,
      maxBuffer: 1_000_000,
    });
    for (const line of stdout.split("\n")) {
      const match = line.trim().match(/^(\d+)\s+(\d+)\s+(\S+)\s+(\S+)\s+(.*)$/);
      if (!match) continue;
      const command = match[5];
      if (!/(^|\/)node(\s|$)/.test(command) || command.includes("--watch")) continue;
      if (!command.includes("swarnagrow-backend")) continue;
      const name = OPS_PROCESSES.find((processName) => command.includes(PROCESS_MATCH[processName]));
      if (!name || found[name]) continue;
      found[name] = {
        pid: Number(match[1]),
        memoryBytes: Number(match[2]) * 1024,
        cpuSeconds: parsePsTime(match[3]),
        uptimeSeconds: parsePsTime(match[4]),
        restarts: null,
      };
    }
  } catch {
    return found;
  }
  return found;
}

async function sampleUsage() {
  const linux = process.platform === "linux";
  const located = linux ? await findLinuxProcesses() : await findPortableProcesses();
  const beforeHost = await hostCpuTimes();
  const beforeProcs = {};
  if (linux) {
    await Promise.all(
      OPS_PROCESSES.map(async (name) => {
        const pid = located[name]?.pid;
        if (!pid) return;
        try {
          beforeProcs[name] = await readLinuxProcess(pid);
        } catch {
          beforeProcs[name] = null;
        }
      }),
    );
  }

  const started = Date.now();
  await sleep(CPU_SAMPLE_MS);
  const elapsedSec = Math.max(0.001, (Date.now() - started) / 1000);
  const afterHost = await hostCpuTimes();
  const hostUptime = linux ? await linuxUptimeSeconds().catch(() => os.uptime()) : os.uptime();

  const processes = [];
  for (const name of OPS_PROCESSES) {
    const locatedRow = located[name];
    if (!locatedRow) {
      processes.push({ name, status: "missing" });
      continue;
    }
    if (!linux) {
      const after = (await findPortableProcesses())[name];
      let cpuPercent = null;
      if (locatedRow.cpuSeconds != null && after?.cpuSeconds != null) {
        cpuPercent = round1(Math.max(0, ((after.cpuSeconds - locatedRow.cpuSeconds) / elapsedSec) * 100));
      }
      processes.push({
        name,
        status: after?.pid === locatedRow.pid ? "online" : "missing",
        pid: locatedRow.pid,
        cpuPercent,
        memoryBytes: after?.memoryBytes ?? locatedRow.memoryBytes,
        restarts: null,
        uptimeSeconds: after?.uptimeSeconds ?? locatedRow.uptimeSeconds,
      });
      continue;
    }
    try {
      const after = await readLinuxProcess(locatedRow.pid);
      const before = beforeProcs[name];
      let cpuPercent = null;
      if (before?.ticks != null && after.ticks != null) {
        cpuPercent = round1(Math.max(0, ((after.ticks - before.ticks) / CLOCK_TICKS / elapsedSec) * 100));
      }
      const uptimeSeconds =
        after.startTicks == null ? null : Math.max(0, Math.round(hostUptime - after.startTicks / CLOCK_TICKS));
      processes.push({
        name,
        status: "online",
        pid: locatedRow.pid,
        cpuPercent,
        memoryBytes: after.memoryBytes,
        restarts: locatedRow.restarts,
        uptimeSeconds,
      });
    } catch {
      processes.push({ name, status: "missing", pid: locatedRow.pid });
    }
  }

  return {
    cpuPercent: busyPercent(beforeHost, afterHost),
    processes,
  };
}

async function diskUsage(target = "/") {
  const stats = await fs.promises.statfs(target);
  const totalBytes = Number(stats.blocks) * Number(stats.bsize);
  const freeBytes = Number(stats.bavail) * Number(stats.bsize);
  const usedBytes = Math.max(0, totalBytes - freeBytes);
  return {
    path: target,
    totalBytes,
    usedBytes,
    freeBytes,
    usedPercent: totalBytes ? round1((usedBytes / totalBytes) * 100) : null,
  };
}

async function linuxMemoryUsage() {
  const text = await fs.promises.readFile("/proc/meminfo", "utf8");
  const values = {};
  for (const line of text.split("\n")) {
    const match = line.match(/^(\w+):\s+(\d+)\s+kB/);
    if (match) values[match[1]] = Number(match[2]) * 1024;
  }
  const totalBytes = values.MemTotal;
  const availableBytes = values.MemAvailable ?? values.MemFree;
  if (!totalBytes || availableBytes == null) return null;
  const usedBytes = Math.max(0, totalBytes - availableBytes);
  return {
    totalBytes,
    usedBytes,
    freeBytes: availableBytes,
    availableBytes,
    usedPercent: round1((usedBytes / totalBytes) * 100),
  };
}

async function memoryUsage() {
  if (process.platform === "linux") {
    try {
      const linux = await linuxMemoryUsage();
      if (linux) return linux;
    } catch {
      // Fall through to the portable reading.
    }
  }
  const totalBytes = os.totalmem();
  const freeBytes = os.freemem();
  const usedBytes = totalBytes - freeBytes;
  return {
    totalBytes,
    usedBytes,
    freeBytes,
    availableBytes: freeBytes,
    usedPercent: totalBytes ? round1((usedBytes / totalBytes) * 100) : null,
  };
}

export async function collectOpsStatus({ lines = DEFAULT_LOG_LINES } = {}) {
  const logLines = opsLogLines(lines);
  const logDir = pm2LogDir();
  // Sample CPU before log and health work, so the reading is the server itself.
  const sampled = await sampleUsage();
  const [ready, disk, memory, logs] = await Promise.all([
    getReadinessState(),
    diskUsage("/"),
    memoryUsage(),
    Promise.all(
      OPS_PROCESSES.map(async (name) => [
        name,
        {
          out: await tailLog(path.join(logDir, `${name}-out.log`), logLines),
          error: await tailLog(path.join(logDir, `${name}-error.log`), logLines),
        },
      ]),
    ).then((entries) => Object.fromEntries(entries)),
  ]);

  const [load1, load5, load15] = os.loadavg();
  return {
    checkedAt: new Date().toISOString(),
    health: {
      api: "ok",
      ready: ready.ready,
      ...ready.data,
    },
    host: {
      hostname: os.hostname(),
      uptimeSeconds: Math.round(os.uptime()),
      cpu: {
        cores: os.cpus().length,
        usagePercent: sampled.cpuPercent,
        sampleMs: CPU_SAMPLE_MS,
        load1,
        load5,
        load15,
      },
      memory,
      disk,
    },
    processes: sampled.processes,
    logs,
    logLines,
  };
}
