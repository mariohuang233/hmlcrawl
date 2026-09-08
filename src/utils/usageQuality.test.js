const test = require('node:test');
const assert = require('node:assert/strict');
const { classifyUsageInterval, maxTrustedGapMinutes } = require('./usageQuality');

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
