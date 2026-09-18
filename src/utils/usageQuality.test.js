const test = require('node:test');
const assert = require('node:assert/strict');
const { classifyUsageInterval, estimateGapSegments, maxTrustedGapMinutes } = require('./usageQuality');

test('trusts normal intervals but isolates usage spanning a long collection gap', () => {
  const previous = { remaining_kwh: 7.92, collected_at: '2026-09-06T21:23:55.668Z' };
  const current = { remaining_kwh: 2.52, collected_at: '2026-09-08T01:43:55.790Z' };
  const result = classifyUsageInterval(previous, current);
  assert.equal(result.valid, false);
  assert.equal(result.reason, 'gap');
  assert.equal(result.uncertainKwh, 5.4);
  assert.ok(result.gapMinutes > 1600);

  assert.deepEqual(classifyUsageInterval(
    { remaining_kwh: 2.52, collected_at: '2026-09-08T01:43:55.790Z' },
    { remaining_kwh: 2.5, collected_at: '2026-09-08T01:53:55.831Z' }
  ).reason, 'trusted');
});

test('supports a bounded configurable trusted gap', () => {
  assert.equal(maxTrustedGapMinutes({ MAX_TRUSTED_USAGE_GAP_MINUTES: '30' }), 30);
  assert.equal(maxTrustedGapMinutes({ MAX_TRUSTED_USAGE_GAP_MINUTES: 'invalid' }), 45);
});

test('distributes a gap total across missing hours using similar historical periods', () => {
  const result = estimateGapSegments(
    { remaining_kwh: 20, collected_at: '2026-09-14T10:00:00.000Z' },
    { remaining_kwh: 16, collected_at: '2026-09-14T14:00:00.000Z' },
    {
      'weekday:18': { kwhPerHour: 0.2, samples: 14 },
      'weekday:19': { kwhPerHour: 0.4, samples: 14 },
      'weekday:20': { kwhPerHour: 1.6, samples: 14 },
      'weekday:21': { kwhPerHour: 0.8, samples: 14 }
    }
  );
  assert.equal(result.resolved, true);
  assert.equal(result.reason, 'historical_weighted');
  assert.equal(result.segments.length, 4);
  assert.equal(Math.round(result.segments.reduce((sum, item) => sum + item.usageKwh, 0) * 100), 400);
  assert.ok(result.segments[2].usageKwh > result.segments[0].usageKwh);
  assert.ok(result.confidence >= 80);
});

test('falls back to duration weighting when similar history is unavailable', () => {
  const result = estimateGapSegments(
    { remaining_kwh: 10, collected_at: '2026-09-14T00:30:00.000Z' },
    { remaining_kwh: 8, collected_at: '2026-09-14T02:30:00.000Z' },
    {}
  );
  assert.equal(result.resolved, true);
  assert.equal(result.reason, 'uniform_fallback');
  assert.equal(result.segments.length, 3);
  assert.equal(Math.round(result.segments.reduce((sum, item) => sum + item.usageKwh, 0) * 100), 200);
  assert.equal(result.segments[1].usageKwh, result.segments[0].usageKwh * 2);
});
