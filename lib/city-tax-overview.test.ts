import { test } from "node:test";
import assert from "node:assert/strict";
import { bucketForStay, addDays, daysBetween } from "./city-tax-overview";

const today = "2026-12-20";

test("checkout today or tomorrow is 'leaving soon'", () => {
  assert.equal(bucketForStay("2026-12-18", "2026-12-20", today), "leavingSoon");
  assert.equal(bucketForStay("2026-12-18", "2026-12-21", today), "leavingSoon");
});

test("longer stays are 'in house', future ones 'upcoming', past ones 'left unpaid'", () => {
  assert.equal(bucketForStay("2026-12-19", "2026-12-24", today), "inHouse");
  assert.equal(bucketForStay("2026-12-20", "2026-12-25", today), "inHouse");
  assert.equal(bucketForStay("2026-12-21", "2026-12-23", today), "upcoming");
  assert.equal(bucketForStay("2026-12-15", "2026-12-19", today), "leftUnpaid");
});

test("date helpers cross month and year ends", () => {
  assert.equal(addDays("2026-12-31", 1), "2027-01-01");
  assert.equal(daysBetween("2026-12-30", "2027-01-02"), 3);
});
