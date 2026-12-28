/**
 * Private server snapshot for the owner: health, disk, memory, CPU, and the
 * SwarnaGrow API and worker logs. Only known PM2 log files are read.
 */
import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { getReadinessState } from "./readiness.js";

const execFileAsync = promisify(execFile);

export const OPS_PROCESSES = ["swarnagrow-api", "swarnagrow-worker"];
const LOG_TAIL_BYTES = 256 * 1024;
const DEFAULT_LOG_LINES = 80;
const MAX_LOG_LINES = 200;

export function opsLogLines(raw) {
  const parsed = Number.parseInt(String(raw ?? ""), 10);
  if (!Number.isFinite(parsed)) return DEFAULT_LOG_LINES;
  return Math.min(MAX_LOG_LINES, Math.max(1, parsed));
}

/** Strip credentials and bearer tokens before a log line leaves the server. */
export function redactLogLine(line) {
  return String(line)
    .replace(/(mongodb(?:\+srv)?:\/\/)([^@\s/]+)@/gi, "$1***@")
    .replace(/(Bearer\s+)[A-Za-z0-9._\-]+/gi, "$1***")
    .replace(
      /((?:password|passwd|secret|token|authorization|api[_-]?key|private[_-]?key)"?\s*[:=]\s*"?)([^"',}\s]+)/gi,
      "$1***",
    );
}

function pm2LogDir() {
  return process.env.PM2_HOME
    ? path.join(process.env.PM2_HOME, "logs")
    : path.join(os.homedir(), ".pm2", "logs");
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

function cpuTimes() {
  return os.cpus().map((cpu) => {
    const total = Object.values(cpu.times).reduce((sum, value) => sum + value, 0);
    return { idle: cpu.times.idle, total };
  });
}

async function cpuUsagePercent() {
  const before = cpuTimes();
  await new Promise((resolve) => setTimeout(resolve, 200));
  const after = cpuTimes();
  let idle = 0;
  let total = 0;
  for (let i = 0; i < after.length; i += 1) {
    idle += after[i].idle - (before[i]?.idle ?? 0);
    total += after[i].total - (before[i]?.total ?? 0);
  }
  if (total <= 0) return null;
  return Math.round((1 - idle / total) * 1000) / 10;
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
    usedPercent: totalBytes ? Math.round((usedBytes / totalBytes) * 1000) / 10 : null,
  };
}

function memoryUsage() {
  const totalBytes = os.totalmem();
  const freeBytes = os.freemem();
  const usedBytes = totalBytes - freeBytes;
  return {
    totalBytes,
    usedBytes,
    freeBytes,
    usedPercent: totalBytes ? Math.round((usedBytes / totalBytes) * 1000) / 10 : null,
  };
}

async function pm2Processes() {
  try {
    const { stdout } = await execFileAsync("pm2", ["jlist"], { timeout: 8000, maxBuffer: 2_000_000 });
    const rows = JSON.parse(stdout);
    return OPS_PROCESSES.map((name) => {
      const row = rows.find((item) => item.name === name);
      if (!row) return { name, status: "missing" };
      const started = row.pm2_env?.pm_uptime ?? null;
      return {
        name,
        status: row.pm2_env?.status ?? "unknown",
        pid: row.pid ?? null,
        cpuPercent: row.monit?.cpu ?? null,
        memoryBytes: row.monit?.memory ?? null,
        restarts: row.pm2_env?.restart_time ?? null,
        uptimeSeconds: started ? Math.max(0, Math.round((Date.now() - started) / 1000)) : null,
      };
    });
  } catch {
    return OPS_PROCESSES.map((name) => ({ name, status: "pm2-unavailable" }));
  }
}

export async function collectOpsStatus({ lines = DEFAULT_LOG_LINES } = {}) {
  const logLines = opsLogLines(lines);
  const logDir = pm2LogDir();
  const [ready, cpuPercent, disk, processes, logs] = await Promise.all([
    getReadinessState(),
    cpuUsagePercent(),
    diskUsage("/"),
    pm2Processes(),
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
        usagePercent: cpuPercent,
        load1,
        load5,
        load15,
      },
      memory: memoryUsage(),
      disk,
    },
    processes,
    logs,
    logLines,
  };
}
