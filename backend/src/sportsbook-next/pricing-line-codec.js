export const MICROS_PER_GOAL = 1_000_000n;
export const QUARTER_GOAL_MICROS = 250_000n;
const FOUR_DP_MICROS = 100n;
const DECIMAL_PATTERN = /^[+-]?(?:\\d+(?:\\.\\d{0,4})?|\\.\\d{1,4})$/;

export function parseLineToMicros(value) {
  if (value === null) return null;
  let text;
  if (typeof value === "number") {
    if (!Number.isFinite(value)) throw new TypeError("Line must be finite");
    text = String(value);
  } else if (typeof value === "string") {
    text = value.trim();
  } else {
    throw new TypeError("Line must be a number or decimal string");
  }
  if (!DECIMAL_PATTERN.test(text)) throw new TypeError("Line must be a decimal with at most four places");
  const negative = text.startsWith("-");
  const unsigned = /^[+-]/.test(text) ? text.slice(1) : text;
  const [whole = "0", fraction = ""] = unsigned.split(".");
  const wholeMicros = BigInt(whole || "0") * MICROS_PER_GOAL;
  const fractionMicros = BigInt((fraction + "0000").slice(0, 4)) * FOUR_DP_MICROS;
  const micros = wholeMicros + fractionMicros;
  return negative ? -micros : micros;
}

export function isValidMarketLine(marketCode, micros) {
  if (typeof micros !== "bigint") return false;
  const max = marketCode === "SOCCER_ASIAN_HANDICAP_2WAY" ? 4n : 20n;
  return micros >= -max * MICROS_PER_GOAL && micros <= max * MICROS_PER_GOAL &&
    micros % QUARTER_GOAL_MICROS === 0n;
}

export function formatMicrosToLine(micros) {
  if (typeof micros !== "bigint" || micros % FOUR_DP_MICROS !== 0n) {
    throw new TypeError("Line micros must be a BigInt with at most four decimal places");
  }
  const negative = micros < 0n;
  const absolute = negative ? -micros : micros;
  const units = absolute / FOUR_DP_MICROS;
  const whole = units / 10_000n;
  const fraction = String(units % 10_000n).padStart(4, "0");
  return `${negative ? "-" : ""}${whole}.${fraction}`;
}
