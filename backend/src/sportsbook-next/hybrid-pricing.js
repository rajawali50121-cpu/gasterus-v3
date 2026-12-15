/**
 * Hybrid sportsbook probability pricing primitives.
 *
 * Provider prices are normalized into fair probabilities first. The internal
 * model is blended only when both sources are valid and the configured weights
 * are explicit. Missing/stale/incomplete provider markets must use the caller's
 * fail-closed/fallback policy; this module never fabricates a provider quote.
 */
function fail(code) {
  const error = new TypeError(code);
  error.code = code;
  throw error;
}

function validateOdds(odds) {
  if (!Array.isArray(odds) || odds.length < 2 || odds.length > 3) {
    fail("HYBRID_ODDS_SELECTION_COUNT_INVALID");
  }
  const values = odds.map(value => {
    const number = Number(value);
    if (!Number.isFinite(number) || number <= 1 || number > 1000) {
      fail("HYBRID_ODDS_INVALID");
    }
    return number;
  });
  return values;
}

/** Proportional de-vig for a complete 2-way or 3-way decimal-odds market. */
export function devigDecimalOdds(odds) {
  const values = validateOdds(odds);
  const implied = values.map(value => 1 / value);
  const overround = implied.reduce((sum, value) => sum + value, 0);
  if (!Number.isFinite(overround) || overround <= 0 || overround > 1.5) {
    fail("HYBRID_SOURCE_OVERROUND_OUT_OF_RANGE");
  }
  return {
    overround,
    margin: overround - 1,
    fairProbabilities: implied.map(value => value / overround)
  };
}

/**
 * Blend aligned market and internal fair probabilities.
 * Weights are fractions, sum to one, and market order is preserved.
 */
export function blendFairProbabilities({
  marketProbabilities,
  modelProbabilities,
  marketWeight = 0.9,
  modelWeight = 0.1,
  maxProbabilityDelta = 0.2
}) {
  const valid = values => Array.isArray(values) && values.length >= 2 &&
    values.length <= 3 && values.every(value => Number.isFinite(value) && value > 0 && value < 1) &&
    Math.abs(values.reduce((sum, value) => sum + value, 0) - 1) <= 1e-6;
  if (!valid(marketProbabilities) || !valid(modelProbabilities) ||
      marketProbabilities.length !== modelProbabilities.length) {
    fail("HYBRID_PROBABILITY_INPUT_INVALID");
  }
  if (![marketWeight, modelWeight, maxProbabilityDelta].every(Number.isFinite) ||
      marketWeight < 0 || modelWeight < 0 || marketWeight > 1 || modelWeight > 1 ||
      Math.abs(marketWeight + modelWeight - 1) > 1e-8 ||
      maxProbabilityDelta < 0 || maxProbabilityDelta > 0.5) {
    fail("HYBRID_WEIGHT_CONFIG_INVALID");
  }
  const deltas = marketProbabilities.map((value, index) =>
    Math.abs(value - modelProbabilities[index])
  );
  const maxDelta = Math.max(...deltas);
  if (maxDelta > maxProbabilityDelta) {
    fail("HYBRID_MODEL_MARKET_DIVERGENCE");
  }
  const blended = marketProbabilities.map((value, index) =>
    value * marketWeight + modelProbabilities[index] * modelWeight
  );
  const total = blended.reduce((sum, value) => sum + value, 0);
  return {
    probabilities: blended.map(value => value / total),
    maxProbabilityDelta: maxDelta,
    marketWeight,
    modelWeight
  };
}
