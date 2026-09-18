const DEFAULT_EXPECTED_INTERVAL_MINUTES = 10;
const DEFAULT_MAX_TRUSTED_GAP_MINUTES = 45;
const DEFAULT_MAX_ESTIMATED_GAP_MINUTES = 31 * 24 * 60;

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

function maxEstimatedGapMinutes(env = process.env) {
  return positiveNumber(env.MAX_ESTIMATED_USAGE_GAP_MINUTES, DEFAULT_MAX_ESTIMATED_GAP_MINUTES);
}

function beijingSlotParts(time) {
  const shifted = new Date(time + 8 * 60 * 60 * 1000);
  const weekday = shifted.getUTCDay();
  return {
    hour: shifted.getUTCHours(),
    dayType: weekday === 0 || weekday === 6 ? 'weekend' : 'weekday'
  };
}

function profileEntry(profile, dayType, hour) {
  const specific = profile?.[`${dayType}:${hour}`];
  const fallback = profile?.[`all:${hour}`];
  const selected = specific?.samples ? specific : fallback;
  return {
    kwhPerHour: Math.max(0, Number(selected?.kwhPerHour || 0)),
    samples: Math.max(0, Number(selected?.samples || 0))
  };
}

function estimateGapSegments(previous, current, historicalProfile = {}, options = {}) {
  const startTime = new Date(previous?.collected_at).getTime();
  const endTime = new Date(current?.collected_at).getTime();
  const totalUsageKwh = Number(previous?.remaining_kwh) - Number(current?.remaining_kwh);
  const durationMinutes = (endTime - startTime) / 60000;
  const maximumMinutes = maxEstimatedGapMinutes(options.env || process.env);
  if (![startTime, endTime, totalUsageKwh, durationMinutes].every(Number.isFinite) ||
      durationMinutes <= 0 || durationMinutes > maximumMinutes || totalUsageKwh < 0) {
    return { resolved: false, reason: 'not_estimatable', totalUsageKwh: Math.max(0, totalUsageKwh || 0), segments: [], confidence: 0 };
  }

  const slotMinutes = positiveNumber(options.slotMinutes, 60);
  const slotMs = slotMinutes * 60000;
  const pieces = [];
  let cursor = startTime;
  while (cursor < endTime) {
    const nextBoundary = Math.floor(cursor / slotMs) * slotMs + slotMs;
    const segmentEnd = Math.min(endTime, nextBoundary);
    const midpoint = cursor + (segmentEnd - cursor) / 2;
    const { dayType, hour } = beijingSlotParts(midpoint);
    const durationHours = (segmentEnd - cursor) / 3600000;
    const historical = profileEntry(historicalProfile, dayType, hour);
    pieces.push({
      start: new Date(cursor),
      end: new Date(segmentEnd),
      hour,
      dayType,
      durationHours,
      historicalKwh: historical.kwhPerHour * durationHours,
      samples: historical.samples
    });
    cursor = segmentEnd;
  }
  if (!pieces.length) return { resolved: false, reason: 'empty_gap', totalUsageKwh, segments: [], confidence: 0 };

  const historicalTotal = pieces.reduce((sum, item) => sum + item.historicalKwh, 0);
  const averageSamples = pieces.reduce((sum, item) => sum + item.samples, 0) / pieces.length;
  const historyBlend = historicalTotal > 0 ? Math.min(0.85, averageSamples / 14 * 0.85) : 0;
  const durationTotal = pieces.reduce((sum, item) => sum + item.durationHours, 0);
  let allocated = 0;
  const segments = pieces.map((item, index) => {
    const historicalWeight = historicalTotal > 0 ? item.historicalKwh / historicalTotal : 0;
    const uniformWeight = durationTotal > 0 ? item.durationHours / durationTotal : 1 / pieces.length;
    const weight = historyBlend * historicalWeight + (1 - historyBlend) * uniformWeight;
    const usageKwh = index === pieces.length - 1
      ? Math.max(0, totalUsageKwh - allocated)
      : Math.max(0, Math.round(totalUsageKwh * weight * 1000000) / 1000000);
    allocated += usageKwh;
    return { ...item, weight, usageKwh };
  });
  const durationPenalty = Math.max(0.35, Math.min(1, 48 * 60 / durationMinutes));
  const confidence = Math.round((0.35 + 0.5 * (historyBlend / 0.85) + 0.15 * durationPenalty) * 100);
  return {
    resolved: true,
    reason: historyBlend > 0 ? 'historical_weighted' : 'uniform_fallback',
    totalUsageKwh,
    historyBlend: Math.round(historyBlend * 100) / 100,
    confidence: Math.max(35, Math.min(100, confidence)),
    segments
  };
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
  DEFAULT_MAX_ESTIMATED_GAP_MINUTES,
  expectedIntervalMinutes,
  maxTrustedGapMinutes,
  maxEstimatedGapMinutes,
  estimateGapSegments,
  classifyUsageInterval
};
