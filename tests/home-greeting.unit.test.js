import { test } from "node:test";
import assert from "node:assert/strict";
import { greetingFor } from "../src/services/customer-app.service.js";

test("home greeting follows India time, not the server clock", () => {
  // 03:30 UTC is 09:00 in India.
  assert.equal(greetingFor("Anjali", new Date("2026-12-07T03:30:00Z")), "Good morning, Anjali");
  // 08:30 UTC is 14:00 in India; a UTC server would have said morning.
  assert.equal(greetingFor("Anjali", new Date("2026-12-07T08:30:00Z")), "Good afternoon, Anjali");
  // 13:30 UTC is 19:00 in India.
  assert.equal(greetingFor("Anjali", new Date("2026-12-07T13:30:00Z")), "Good evening, Anjali");
  // 19:00 UTC is 00:30 the next day in India.
  assert.equal(greetingFor("Anjali", new Date("2026-12-07T19:00:00Z")), "Good morning, Anjali");
});
