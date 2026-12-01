const AMOUNT = "\\d+(?:\\.\\d+)?";
const UNIT = "ns|us|µs|μs|ms|h|m|s";
const ANTIGRAVITY_GO_DURATION = `(?:${AMOUNT}(?:${UNIT}))+`;
const DURATION = new RegExp(`^${ANTIGRAVITY_GO_DURATION}$`);
const PARTS = new RegExp(`(${AMOUNT})(${UNIT})`, "g");
const UNIT_MS: Record<string, number> = {
  ns: 1e-6,
  us: 1e-3,
  µs: 1e-3,
  μs: 1e-3,
  ms: 1,
  s: 1_000,
  m: 60_000,
  h: 3_600_000,
};

export function parseAntigravityDelayMs(delay: string | undefined): number | undefined {
  if (delay === undefined || !DURATION.test(delay)) return undefined;
  let millis = 0;
  for (const [, amount, unit] of delay.matchAll(PARTS)) {
    millis += Number(amount) * (UNIT_MS[unit!] ?? 0);
  }
  return millis > 0 && Number.isSafeInteger(Math.ceil(millis)) ? Math.ceil(millis) : undefined;
}
