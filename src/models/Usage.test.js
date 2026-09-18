const test = require('node:test');
const assert = require('node:assert/strict');

const Usage = require('./Usage');

test('usage buckets fill a long gap at collection-interval granularity and preserve its total', async () => {
  const originalAggregate = Usage.aggregate;
  Usage.aggregate = () => ({
    option: async () => [
      {
        key: '2026-08-03', hour: 18, used_kwh: 1.8, gap_count: 0,
        interval_count: 6, valid_interval_count: 6, max_gap_minutes: 10, gap_windows: []
      },
      {
        key: '2026-08-03', hour: 19, used_kwh: 0.3, gap_count: 0,
        interval_count: 6, valid_interval_count: 6, max_gap_minutes: 10, gap_windows: []
      },
      {
        key: '2026-08-10', hour: 22, used_kwh: 0, gap_count: 1,
        interval_count: 1, valid_interval_count: 0, max_gap_minutes: 240,
        gap_windows: [{
          previousCollectedAt: new Date('2026-08-10T10:00:00.000Z'),
          collected_at: new Date('2026-08-10T14:00:00.000Z'),
          previousRemainingKwh: 20,
          remainingKwh: 16,
          usageKwh: 4
        }]
      }
    ]
  });

  try {
    const result = await Usage.getUsageBuckets(
      'meter',
      new Date('2026-08-01T00:00:00.000Z'),
      new Date('2026-08-11T00:00:00.000Z'),
      'day'
    );
    const reconstructed = result.find(item => item.key === '2026-08-10');
    assert.equal(reconstructed.estimated_kwh, 4);
    assert.equal(reconstructed.used_kwh, 4);
    assert.equal(reconstructed.estimated_interval_count, 24);
    assert.equal(reconstructed.resolved_gap_count, 1);
    assert.equal(reconstructed.unresolved_gap_count, 0);
    assert.equal(reconstructed.complete, true);
  } finally {
    Usage.aggregate = originalAggregate;
  }
});
