import { test } from "node:test";
import assert from "node:assert/strict";
import { stayDateAtLockTime } from "./cet";

test("winter date: 14:00 CET is 13:00 UTC", () => {
  assert.equal(stayDateAtLockTime(new Date("2026-12-10T00:00:00Z"), "14:00").toISOString(), "2026-12-10T13:00:00.000Z");
});

test("summer date: 11:00 CEST is 09:00 UTC", () => {
  assert.equal(stayDateAtLockTime(new Date("2026-08-09T00:00:00Z"), "11:00").toISOString(), "2026-08-09T09:00:00.000Z");
});

test("a date stored as Berlin midnight keeps its day", () => {
  // 2026-12-09T23:00Z is midnight Dec 10 in Bratislava.
  assert.equal(stayDateAtLockTime(new Date("2026-12-09T23:00:00Z"), "15:00").toISOString(), "2026-12-10T14:00:00.000Z");
});

test("DST switch day uses the offset at that time, not at midnight", () => {
  // 2027-03-28: clocks go forward at 02:00, so 15:00 is CEST (UTC+2).
  assert.equal(stayDateAtLockTime(new Date("2027-03-28T00:00:00Z"), "15:00").toISOString(), "2027-03-28T13:00:00.000Z");
});
