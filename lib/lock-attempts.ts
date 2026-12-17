// Explains a failed keypad attempt without keeping the digits that were typed.
// The typed digits are compared with every code known for the lock (host24's
// and the ones on the lock itself); only the resulting category is exported.

export type KnownCode = { code: string; validFrom: number; validTo: number };

export type AttemptKind =
  | "correct code, inside its window"
  | "correct code, too early"
  | "correct code, after it expired"
  | "first digit missing"
  | "last digit missing"
  | "one digit wrong"
  | "two digits swapped"
  | "extra digits around the code"
  | "unrelated digits"
  | "no digits recorded";

const DAY = 86400000;

export function classifyAttempt(typed: string | undefined | null, at: number, codes: KnownCode[]): AttemptKind {
  const t = (typed ?? "").replace(/\D/g, "");
  if (!t) return "no digits recorded";

  const exact = codes.filter((c) => c.code === t);
  if (exact.some((c) => at >= c.validFrom && at <= c.validTo)) return "correct code, inside its window";
  if (exact.some((c) => at < c.validFrom && c.validFrom - at <= 2 * DAY)) return "correct code, too early";
  if (exact.length) return "correct code, after it expired";

  // Typos are judged against codes that are live around the attempt.
  const near = codes.filter((c) => at >= c.validFrom - DAY && at <= c.validTo + DAY);
  for (const { code } of near) if (code.length > 1 && t === code.slice(1)) return "first digit missing";
  for (const { code } of near) if (code.length > 1 && t === code.slice(0, -1)) return "last digit missing";
  for (const { code } of near) {
    if (code.length !== t.length) continue;
    const diff = [...code].map((ch, i) => (ch === t[i] ? -1 : i)).filter((i) => i >= 0);
    if (diff.length === 1) return "one digit wrong";
    if (diff.length === 2 && diff[1] === diff[0] + 1 && code[diff[0]] === t[diff[1]] && code[diff[1]] === t[diff[0]]) {
      return "two digits swapped";
    }
  }
  for (const { code } of near) if (t.length > code.length && t.includes(code)) return "extra digits around the code";
  return "unrelated digits";
}
