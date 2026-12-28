import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import request from "supertest";
import { createApp } from "../src/app.js";
import { opsLogLines, redactLogLine } from "../src/lib/ops-status.js";

const app = createApp();
const TOKEN = "ops-status-test-token-32-characters";

test("ops status stays hidden when no token is configured", async () => {
  const previous = process.env.OPS_STATUS_TOKEN;
  delete process.env.OPS_STATUS_TOKEN;
  try {
    const res = await request(app).get("/ops/status");
    assert.equal(res.status, 404);
  } finally {
    if (previous == null) delete process.env.OPS_STATUS_TOKEN;
    else process.env.OPS_STATUS_TOKEN = previous;
  }
});

test("ops status rejects a missing or wrong token", async () => {
  const previous = process.env.OPS_STATUS_TOKEN;
  process.env.OPS_STATUS_TOKEN = TOKEN;
  try {
    const missing = await request(app).get("/ops/status");
    assert.equal(missing.status, 401);
    const wrong = await request(app).get("/ops/status").set("X-Ops-Token", "nope");
    assert.equal(wrong.status, 401);
  } finally {
    if (previous == null) delete process.env.OPS_STATUS_TOKEN;
    else process.env.OPS_STATUS_TOKEN = previous;
  }
});

test("ops status returns host usage and process logs for the right token", async () => {
  const previous = process.env.OPS_STATUS_TOKEN;
  process.env.OPS_STATUS_TOKEN = TOKEN;
  try {
    const res = await request(app).get("/ops/status?lines=5").set("Authorization", `Bearer ${TOKEN}`);
    assert.equal(res.status, 200);
    assert.equal(res.body.success, true);
    assert.equal(res.body.data.health.api, "ok");
    assert.equal(typeof res.body.data.host.memory.usedPercent, "number");
    assert.equal(typeof res.body.data.host.memory.availableBytes, "number");
    assert.equal(typeof res.body.data.host.disk.usedPercent, "number");
    assert.equal(res.body.data.host.cpu.cores > 0, true);
    assert.equal(res.body.data.host.cpu.sampleMs, 1000);
    assert.equal(res.body.data.host.cpu.usagePercent >= 0, true);
    assert.equal(res.body.data.host.cpu.usagePercent <= 100, true);
    assert.deepEqual(
      res.body.data.processes.map((row) => row.name),
      ["swarnagrow-api", "swarnagrow-worker"],
    );
    assert.equal(Array.isArray(res.body.data.logs["swarnagrow-api"].out), true);
    assert.equal(res.body.data.logLines, 5);
  } finally {
    if (previous == null) delete process.env.OPS_STATUS_TOKEN;
    else process.env.OPS_STATUS_TOKEN = previous;
  }
});

test("ops status reads process usage without pm2 jlist", () => {
  const source = fs.readFileSync(new URL("../src/lib/ops-status.js", import.meta.url), "utf8");
  assert.equal(source.includes('["pm2"'), false);
  assert.equal(source.includes("/proc/stat"), true);
});

test("ops log helpers cap line count and redact secrets", () => {
  assert.equal(opsLogLines("999"), 200);
  assert.equal(opsLogLines("0"), 1);
  assert.equal(
    redactLogLine('mongodb+srv://user:pass@cluster/db password=secret Bearer abc.def'),
    "mongodb+srv://***@cluster/db password=*** Bearer ***",
  );
});
