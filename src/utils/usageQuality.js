const DEFAULT_EXPECTED_INTERVAL_MINUTES = 10;
const DEFAULT_MAX_TRUSTED_GAP_MINUTES = 45;

function positiveNumber(value, fallback) {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

function expectedIntervalMinutes(env = process.env) {
  return positiveNumber(env.REPORT_EXPECTED_INTERVAL_MINUTES, DEFAULT_EXPECTED_INTERVAL_MINUTES);
}

function maxTrustedGapMinutes(env = process.env) {
  return positiveNumber(env.MAX_TRUSTED_USAGE_GAP_MINUTES, DEFAULT_MAX_TRUSTED_GAP_MINUTES);
}

function classifyUsageInterval(previous, current, env = process.env) {
  const previousValue = Number(previous?.remaining_kwh);
  const currentValue = Number(current?.remaining_kwh);
  const previousTime = new Date(previous?.collected_at).getTime();
  const currentTime = new Date(current?.collected_at).getTime();
  if (![previousValue, currentValue, previousTime, currentTime].every(Number.isFinite)) {
    return { valid: false, reason: 'invalid', usageKwh: 0, gapMinutes: null };
  }
  const usageKwh = previousValue - currentValue;
  const gapMinutes = (currentTime - previousTime) / 60000;
  if (gapMinutes < 0) return { valid: false, reason: 'out_of_order', usageKwh: 0, gapMinutes };
  if (usageKwh < 0) return { valid: false, reason: 'recharge', usageKwh: 0, rechargeKwh: -usageKwh, gapMinutes };
  if (gapMinutes > maxTrustedGapMinutes(env)) {
    return { valid: false, reason: 'gap', usageKwh: 0, uncertainKwh: usageKwh, gapMinutes };
  }
  return { valid: true, reason: 'trusted', usageKwh, gapMinutes };
}

module.exports = {
  DEFAULT_EXPECTED_INTERVAL_MINUTES,
  DEFAULT_MAX_TRUSTED_GAP_MINUTES,
  expectedIntervalMinutes,
  maxTrustedGapMinutes,
  classifyUsageInterval
};
