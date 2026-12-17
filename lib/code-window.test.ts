import { test } from "node:test";
import assert from "node:assert/strict";
import { codeWindowForStay, lockTimeZone, stayDateAt } from "./code-window";

const BA = "Europe/Bratislava";
const base = { checkInTime: "15:00", checkOutTime: "10:00", timeZone: BA };
const win = (checkIn: string, checkOut: string, now: string, tz = BA) =>
  codeWindowForStay({ ...base, timeZone: tz, checkIn: new Date(`${checkIn}T00:00:00Z`), checkOut: new Date(`${checkOut}T00:00:00Z`), now: new Date(now) });

test("winter code for a winter stay: exact 15:00 to 10:00", () => {
  const w = win("2026-12-19", "2026-12-22", "2026-12-17T12:00:00Z");
  assert.equal(w.widened, false);
  assert.equal(w.validFrom.toISOString(), "2026-12-19T14:00:00.000Z"); // 15:00 CET
  assert.equal(w.validTo.toISOString(), "2026-12-22T09:00:00.000Z"); // 10:00 CET
});

test("summer code for a summer stay: exact", () => {
  const w = win("2026-08-07", "2026-08-09", "2026-08-01T12:00:00Z");
  assert.equal(w.widened, false);
  assert.equal(w.validFrom.toISOString(), "2026-08-07T13:00:00.000Z"); // 15:00 CEST
});

test("summer code for a winter stay (Arman, 24 Aug for 28 Nov): widened 14:00 to 11:00", () => {
  const w = win("2026-11-28", "2026-12-01", "2026-08-24T18:23:00Z");
  assert.equal(w.widened, true);
  assert.equal(w.validFrom.toISOString(), "2026-11-28T13:00:00.000Z"); // 14:00 CET
  assert.equal(w.validTo.toISOString(), "2026-12-01T10:00:00.000Z"); // 11:00 CET
});

test("winter code for a summer stay: widened", () => {
  assert.equal(win("2027-04-10", "2027-04-12", "2026-12-17T12:00:00Z").widened, true);
});

test("stay across the October change, booked in summer: widened", () => {
  assert.equal(win("2027-10-30", "2027-11-02", "2027-09-01T12:00:00Z").widened, true);
});

test("stay across the March change, booked in winter: widened only because check-out is in summer", () => {
  assert.equal(win("2027-03-26", "2027-03-29", "2027-03-01T12:00:00Z").widened, true);
});

test("booked after the change for a stay after it: exact", () => {
  assert.equal(win("2026-11-03", "2026-11-05", "2026-10-30T12:00:00Z").widened, false);
});

test("Romania uses its own zone: 15:00 EET is 13:00 UTC", () => {
  const w = win("2026-12-19", "2026-12-22", "2026-12-17T12:00:00Z", "Europe/Bucharest");
  assert.equal(w.validFrom.toISOString(), "2026-12-19T13:00:00.000Z");
});

test("a zone without daylight saving never widens", () => {
  assert.equal(win("2027-07-10", "2027-07-12", "2026-12-17T12:00:00Z", "Asia/Dubai").widened, false);
});

test("dates stored as UTC midnight keep their day west of UTC", () => {
  assert.equal(stayDateAt(new Date("2026-12-10T00:00:00Z"), "15:00", "America/New_York").toISOString(), "2026-12-10T20:00:00.000Z");
});

test("a date stored as local midnight keeps its day", () => {
  assert.equal(stayDateAt(new Date("2026-12-09T23:00:00Z"), "15:00", BA).toISOString(), "2026-12-10T14:00:00.000Z");
});

test("unset or UTC property zone keeps the old CET behaviour", () => {
  assert.equal(lockTimeZone("UTC"), "Europe/Berlin");
  assert.equal(lockTimeZone(null), "Europe/Berlin");
  assert.equal(lockTimeZone("Not/AZone"), "Europe/Berlin");
  assert.equal(lockTimeZone("Europe/Bucharest"), "Europe/Bucharest");
});
