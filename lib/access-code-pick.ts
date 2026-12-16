// Choosing the digits for a new door PIN.
//
// A TTLock keeps every passcode it has ever been given until someone deletes
// it, and expired guest codes are deliberately kept there as an audit trail of
// who entered. When a new code reuses digits that an expired entry already
// holds, the lock matches the old entry first and rejects the new guest with
// "Expired or not yet effective" - the code looks fine in both apps but never
// opens the door. So a new PIN must differ from every code that exists for the
// lock, expired or not, not just from the ones active at the same time.

export const CODE_MIN = 1000;
export const CODE_MAX = 9999;

export function chooseFreeCode(taken: Set<string>, random: () => number = Math.random): string {
  const free: string[] = [];
  for (let n = CODE_MIN; n <= CODE_MAX; n++) {
    const s = String(n);
    if (!taken.has(s)) free.push(s);
  }
  if (free.length === 0) {
    throw new Error("Every 4-digit code has already been used on this lock — delete old codes from the lock to free some up.");
  }
  return free[Math.floor(random() * free.length)];
}
