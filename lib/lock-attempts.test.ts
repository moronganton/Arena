import { test } from "node:test";
import assert from "node:assert/strict";
import { classifyAttempt } from "./lock-attempts";

const from = Date.parse("2026-11-03T12:00:00Z");
const to = Date.parse("2026-11-05T09:00:00Z");
const codes = [{ code: "4851", validFrom: from, validTo: to }];
const during = Date.parse("2026-11-04T10:00:00Z");

test("classifies typical keypad mistakes", () => {
  assert.equal(classifyAttempt("851", during, codes), "first digit missing");
  assert.equal(classifyAttempt("485", during, codes), "last digit missing");
  assert.equal(classifyAttempt("4861", during, codes), "one digit wrong");
  assert.equal(classifyAttempt("8451", during, codes), "two digits swapped");
  assert.equal(classifyAttempt("94851", during, codes), "extra digits around the code");
  assert.equal(classifyAttempt("1234", during, codes), "unrelated digits");
  assert.equal(classifyAttempt("", during, codes), "no digits recorded");
});

test("classifies the right code at the wrong time", () => {
  assert.equal(classifyAttempt("4851", during, codes), "correct code, inside its window");
  assert.equal(classifyAttempt("4851", from - 3600000, codes), "correct code, too early");
  assert.equal(classifyAttempt("4851", Date.parse("2026-12-10T17:28:00Z"), codes), "correct code, after it expired");
});
