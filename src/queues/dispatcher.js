import { logger } from "../config/logger.js";
import {
  runDispatchCycle,
  runMessageDispatchLane,
  runOutboxDispatchLane,
  runWebhookDispatchLane,
} from "../services/dispatch.service.js";
import { runDigitalMetalOutboxDispatch } from "../services/digital-metals-outbox-dispatch.service.js";
import { startDispatchTriggers } from "./dispatch-triggers.js";

let timer;
let triggers;

async function dispatch() {
  try {
    await runDispatchCycle();
  } catch (error) {
    logger.error({ err: error }, "Outbox dispatch failed");
  }
}

export function startDispatcher() {
  if (!timer) {
    timer = setInterval(() => void dispatch(), 2000);
    timer.unref();
    void dispatch();
    triggers = startDispatchTriggers({
      runWebhookLane: runWebhookDispatchLane,
      runOutboxLane: runOutboxDispatchLane,
      runMessageLane: runMessageDispatchLane,
      runDigitalMetalOutbox: () => runDigitalMetalOutboxDispatch(),
    });
  }
}
export function stopDispatcher() {
  if (timer) clearInterval(timer);
  timer = undefined;
  const current = triggers;
  triggers = undefined;
  void current?.stop();
}
