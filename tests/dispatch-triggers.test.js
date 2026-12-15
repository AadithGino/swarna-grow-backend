import test from "node:test";
import assert from "node:assert/strict";
import {
  buildDispatchStreamPipeline,
  createKicker,
  startDispatchTriggers,
} from "../src/queues/dispatch-triggers.js";
import { Message, OutboxEvent, WebhookEvent, DigitalMetalOutboxEvent } from "../src/models/index.js";
import { createId } from "../src/lib/ids.js";
import { startTestDb, stopTestDb } from "./helpers/db.js";

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitFor(predicate, timeoutMs = 4000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return true;
    await sleep(20);
  }
  return predicate();
}

test("createKicker coalesces a burst into one run", async () => {
  let runs = 0;
  const kicker = createKicker(async () => { runs += 1; }, { debounceMs: 20 });
  for (let i = 0; i < 25; i += 1) kicker.kick();
  await sleep(120);
  assert.equal(runs, 1);
  kicker.stop();
});

test("createKicker re-runs once when kicked during a run and never overlaps", async () => {
  let active = 0;
  let maxActive = 0;
  let runs = 0;
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const kicker = createKicker(async () => {
    active += 1;
    maxActive = Math.max(maxActive, active);
    runs += 1;
    if (runs === 1) await gate;
    active -= 1;
  }, { debounceMs: 5 });
  kicker.kick();
  await waitFor(() => runs === 1);
  kicker.kick();
  kicker.kick();
  release();
  await waitFor(() => runs === 2);
  await sleep(60);
  assert.equal(runs, 2);
  assert.equal(maxActive, 1);
  kicker.stop();
});

test("createKicker survives a failing run", async () => {
  let runs = 0;
  const kicker = createKicker(async () => {
    runs += 1;
    if (runs === 1) throw new Error("boom");
  }, { debounceMs: 5 });
  kicker.kick();
  await waitFor(() => runs === 1);
  kicker.kick();
  await waitFor(() => runs === 2);
  assert.equal(runs, 2);
  kicker.stop();
});

test("createKicker spaces re-runs so an insert storm cannot spin the database", async () => {
  let runs = 0;
  const kicker = createKicker(async () => { runs += 1; }, { debounceMs: 5, minGapMs: 40 });
  const end = Date.now() + 300;
  while (Date.now() < end) {
    kicker.kick();
    await sleep(1);
  }
  kicker.stop();
  assert.ok(runs <= 10, `expected a bounded run count, got ${runs}`);
});

test("change stream pipeline is one server-side filter over inserts", () => {
  const pipeline = buildDispatchStreamPipeline({
    webhooks: "w", outbox: "o", messages: "m", dmOutbox: "d",
  });
  assert.equal(pipeline[0].$match.operationType, "insert");
  assert.deepEqual(pipeline[0].$match.$or[1], { "ns.coll": "m", "fullDocument.dispatchPriority": 0 });
});

test("one change stream wakes only the matching lane, right after inserts", async () => {
  await startTestDb();
  const runs = { webhooks: 0, outbox: 0, messages: 0, dm: 0 };
  const triggers = startDispatchTriggers({
    runWebhookLane: async () => { runs.webhooks += 1; },
    runOutboxLane: async () => { runs.outbox += 1; },
    runMessageLane: async () => { runs.messages += 1; },
    runDigitalMetalOutbox: async () => { runs.dm += 1; },
  });
  try {
    await sleep(500); // let the stream open
    const tenantId = createId("tenant");
    const snap = () => ({ ...runs });

    let before = snap();
    await WebhookEvent.collection.insertOne({ _id: createId("webhook"), tenantId, createdAt: new Date() });
    assert.ok(await waitFor(() => runs.webhooks > before.webhooks), "webhook insert wakes webhook lane");
    await sleep(100);
    assert.equal(runs.outbox, before.outbox);
    assert.equal(runs.messages, before.messages);

    before = snap();
    await OutboxEvent.collection.insertOne({ _id: createId("outbox"), tenantId, topic: "payment.succeeded", createdAt: new Date() });
    assert.ok(await waitFor(() => runs.outbox > before.outbox), "outbox insert wakes outbox lane");

    before = snap();
    await Message.collection.insertOne({ _id: createId("message"), tenantId, dispatchPriority: 0, createdAt: new Date() });
    assert.ok(await waitFor(() => runs.messages > before.messages), "transactional message wakes message lane");

    // Marketing broadcast rows must not wake anything (they stay on the 2s poll).
    before = snap();
    await Message.collection.insertMany(
      Array.from({ length: 50 }, () => ({ _id: createId("message"), tenantId, dispatchPriority: 10, createdAt: new Date() })),
    );
    await sleep(400);
    assert.equal(runs.messages, before.messages, "marketing inserts must not trigger dispatch");

    before = snap();
    await DigitalMetalOutboxEvent.collection.insertOne({ _id: createId("dmoutbox"), tenantId, createdAt: new Date() });
    assert.ok(await waitFor(() => runs.dm > before.dm), "digital-metals outbox insert wakes its drain");
  } finally {
    await triggers.stop();
    await stopTestDb();
  }
});

test("a slow lane never delays another lane", async () => {
  await startTestDb();
  let releaseSlow;
  const slowGate = new Promise((resolve) => { releaseSlow = resolve; });
  let webhookRuns = 0;
  let messageStarted = false;
  const triggers = startDispatchTriggers({
    runWebhookLane: async () => { webhookRuns += 1; },
    runOutboxLane: async () => {},
    runMessageLane: async () => { messageStarted = true; await slowGate; },
    runDigitalMetalOutbox: async () => {},
  });
  try {
    await sleep(500);
    const tenantId = createId("tenant");
    await Message.collection.insertOne({ _id: createId("message"), tenantId, dispatchPriority: 0, createdAt: new Date() });
    assert.ok(await waitFor(() => messageStarted), "message lane should start");
    await WebhookEvent.collection.insertOne({ _id: createId("webhook"), tenantId, createdAt: new Date() });
    assert.ok(await waitFor(() => webhookRuns > 0, 2000), "webhook lane runs while the message lane is still busy");
  } finally {
    releaseSlow();
    await triggers.stop();
    await stopTestDb();
  }
});
