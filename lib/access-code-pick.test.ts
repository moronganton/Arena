import { test } from "node:test";
import assert from "node:assert/strict";
import { chooseFreeCode } from "./access-code-pick";

test("never returns a code that is already taken", () => {
  const taken = new Set<string>();
  for (let n = 1000; n <= 9998; n++) taken.add(String(n));
  for (let i = 0; i < 20; i++) assert.equal(chooseFreeCode(taken), "9999");
});

test("expired codes count as taken too", () => {
  const taken = new Set(["4851"]);
  // A random source that would land exactly on 4851 if it were still free.
  const pick = chooseFreeCode(taken, () => (4851 - 1000) / 9000);
  assert.notEqual(pick, "4851");
  assert.match(pick, /^\d{4}$/);
});

test("throws when the lock has used every code", () => {
  const taken = new Set<string>();
  for (let n = 1000; n <= 9999; n++) taken.add(String(n));
  assert.throws(() => chooseFreeCode(taken));
});
