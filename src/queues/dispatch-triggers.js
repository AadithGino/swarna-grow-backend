import mongoose from "mongoose";
import { env } from "../config/env.js";
import { logger } from "../config/logger.js";
import {
  DigitalMetalOutboxEvent,
  Message,
  OutboxEvent,
  WebhookEvent,
} from "../models/index.js";

/**
 * Event-driven wake-ups for the dispatch pipeline.
 *
 * The pipeline (webhook -> outbox event -> Message -> BullMQ job -> FCM) is made of
 * polling hops (2s dispatcher, 60s digital-metals outbox sweep). Each hop only needs to
 * run when a new row exists, so a change stream on the rows that feed each hop wakes the
 * matching drain immediately. Every payment family (scheme, ecommerce, digital metals,
 * gold lease, wallet, redemption, advance) flows through these collections, including
 * rows written by the worker process.
 *
 * Design choices (MongoDB change-stream production guidance + transactional-outbox
 * practice):
 *  - ONE database-level stream with a server-side $match, not one stream per collection:
 *    the oplog has no indexes, so every stream is its own scan and holds a pooled
 *    connection while waiting.
 *  - Inserts only, and only transactional messages (`dispatchPriority` 0). Marketing
 *    broadcasts insert thousands of rows at once; they stay on the 2s poll.
 *  - One independent lane per collection, so a slow lane never delays a payment webhook.
 *  - Polling stays as the safety net (stream down/reconnecting, delayed `availableAt`,
 *    lost events after oplog rotation). Drains are lease-based, so a wake-up racing a
 *    poll tick, or several API instances each running this, is harmless (only wasteful).
 */

/**
 * Coalesces a burst into one run, never overlaps itself, and re-runs once if kicked
 * mid-run (after a short gap so a storm cannot spin the database).
 */
export function createKicker(run, { debounceMs = 20, minGapMs = 100, label = "kick" } = {}) {
  let timer;
  let running = false;
  let again = false;
  let stopped = false;
  let lastEnd = 0;

  /** Leading edge is immediate (after `debounceMs`) when idle; a storm is capped at one run per `minGapMs`. */
  function delayBeforeRun() {
    return Math.max(debounceMs, minGapMs - (Date.now() - lastEnd));
  }

  function schedule() {
    if (timer || stopped) return;
    timer = setTimeout(() => void execute(), delayBeforeRun());
    timer.unref?.();
  }

  async function execute() {
    timer = undefined;
    if (stopped) return;
    if (running) {
      again = true;
      return;
    }
    running = true;
    try {
      again = false;
      try {
        await run();
      } catch (error) {
        logger.warn({ err: error, label }, "Dispatch trigger run failed");
      }
    } finally {
      running = false;
      lastEnd = Date.now();
    }
    if (again && !stopped) schedule();
  }

  return {
    kick() {
      if (stopped) return;
      if (running) {
        again = true;
        return;
      }
      schedule();
    },
    stop() {
      stopped = true;
      if (timer) clearTimeout(timer);
      timer = undefined;
    },
  };
}

const RETRY_MIN_MS = 1_000;
const RETRY_MAX_MS = 30_000;

/** Server-side filter: one stream, only the inserts that can start a latency-critical hop. */
export function buildDispatchStreamPipeline(collections) {
  return [
    {
      $match: {
        operationType: "insert",
        $or: [
          { "ns.coll": { $in: [collections.webhooks, collections.outbox, collections.dmOutbox] } },
          { "ns.coll": collections.messages, "fullDocument.dispatchPriority": 0 },
        ],
      },
    },
    // Only the namespace is needed; keep payloads (and the resume token `_id`) tiny.
    { $project: { "ns.coll": 1 } },
  ];
}

function openDispatchStream({ watch, collections, lanes }) {
  let stream;
  let stopped = false;
  let retryMs = RETRY_MIN_MS;
  let retryTimer;
  let warned = false;

  const laneByCollection = new Map([
    [collections.webhooks, lanes.webhooks],
    [collections.outbox, lanes.outbox],
    [collections.messages, lanes.messages],
    [collections.dmOutbox, lanes.dmOutbox],
  ]);

  function scheduleReopen() {
    if (stopped || retryTimer) return;
    retryTimer = setTimeout(() => {
      retryTimer = undefined;
      open();
    }, retryMs);
    retryTimer.unref?.();
    retryMs = Math.min(RETRY_MAX_MS, retryMs * 2);
  }

  function open() {
    if (stopped) return;
    try {
      stream = watch(buildDispatchStreamPipeline(collections));
    } catch (error) {
      if (!warned) {
        warned = true;
        logger.warn({ err: error?.message }, "Dispatch change stream unavailable; polling only");
      }
      scheduleReopen();
      return;
    }
    stream.on("change", (change) => {
      retryMs = RETRY_MIN_MS;
      laneByCollection.get(change?.ns?.coll)?.kick();
    });
    stream.on("error", (error) => {
      if (!warned) {
        warned = true;
        logger.warn({ err: error?.message }, "Dispatch change stream error; polling continues");
      }
      try {
        void stream?.close();
      } catch {
        /* ignore */
      }
      stream = undefined;
      scheduleReopen();
    });
    stream.on("close", () => {
      if (stopped) return;
      stream = undefined;
      scheduleReopen();
    });
  }

  open();

  return {
    async close() {
      stopped = true;
      if (retryTimer) clearTimeout(retryTimer);
      retryTimer = undefined;
      const current = stream;
      stream = undefined;
      try {
        await current?.close();
      } catch {
        /* ignore */
      }
    },
  };
}

/**
 * @param {{
 *   runWebhookLane: () => Promise<unknown>,
 *   runOutboxLane: () => Promise<unknown>,
 *   runMessageLane: () => Promise<unknown>,
 *   runDigitalMetalOutbox?: () => Promise<unknown>,
 *   watch?: (pipeline: object[]) => import("mongodb").ChangeStream,
 * }} drains
 * @returns {{ stop: () => Promise<void> }}
 */
export function startDispatchTriggers({
  runWebhookLane,
  runOutboxLane,
  runMessageLane,
  runDigitalMetalOutbox,
  watch = (pipeline) => mongoose.connection.watch(pipeline),
}) {
  if (!env.DISPATCH_CHANGE_STREAMS_ENABLED) {
    return { stop: async () => {} };
  }
  const opts = { debounceMs: env.DISPATCH_TRIGGER_DEBOUNCE_MS };
  const lanes = {
    webhooks: createKicker(runWebhookLane, { ...opts, label: "webhooks" }),
    outbox: createKicker(runOutboxLane, { ...opts, label: "outbox" }),
    messages: createKicker(runMessageLane, { ...opts, label: "messages" }),
    dmOutbox: createKicker(runDigitalMetalOutbox ?? (async () => {}), {
      ...opts,
      label: "digital-metals-outbox",
    }),
  };
  const collections = {
    webhooks: WebhookEvent.collection.name,
    outbox: OutboxEvent.collection.name,
    messages: Message.collection.name,
    dmOutbox: DigitalMetalOutboxEvent.collection.name,
  };
  const dispatchStream = openDispatchStream({ watch, collections, lanes });

  return {
    async stop() {
      for (const lane of Object.values(lanes)) lane.stop();
      await dispatchStream.close();
    },
  };
}
