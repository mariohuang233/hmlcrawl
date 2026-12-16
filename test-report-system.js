const test = require('node:test');
const assert = require('node:assert/strict');

const {
  getPreviousDayRange,
  getPreviousWeekRange,
  getPreviousMonthRange,
  validatePeriodSummary
} = require('./src/services/reportAnalytics');
const {
  buildWeeklyMessage,
  buildMonthlyMessage,
  calculateNextWeeklyDelay,
  calculateNextMonthlyDelay
} = require('./src/services/summaryReport');
const { calculateNextReportDelay } = require('./src/services/dailyReport');
const {
  createReportChart, buildReportChartUrl, readReportChart, reportMessageWithChart
} = require('./src/services/reportChart');
const { renderReportChart } = require('./src/services/renderReportChart');

test('report ranges use complete previous Beijing periods', () => {
  const now = new Date('2026-07-30T02:00:00.000Z');

  const day = getPreviousDayRange(now);
  assert.equal(day.start.toISOString(), '2026-07-28T16:00:00.000Z');
  assert.equal(day.end.toISOString(), '2026-07-29T15:59:59.999Z');
  assert.equal(day.periodKey, '2026-07-29');

  const week = getPreviousWeekRange(now);
  assert.equal(week.start.toISOString(), '2026-07-19T16:00:00.000Z');
  assert.equal(week.end.toISOString(), '2026-07-26T15:59:59.999Z');

  const month = getPreviousMonthRange(new Date('2026-08-01T00:10:00.000Z'));
  assert.equal(month.start.toISOString(), '2026-06-30T16:00:00.000Z');
  assert.equal(month.end.toISOString(), '2026-07-31T15:59:59.999Z');
  assert.equal(month.periodKey, '2026-07');
});

test('weekly and monthly schedules use Beijing 08:00 and 08:05', () => {
  const now = new Date('2026-07-30T02:00:00.000Z');
  const weeklyTarget = new Date(now.getTime() + calculateNextWeeklyDelay(now));
  const monthlyTarget = new Date(now.getTime() + calculateNextMonthlyDelay(now));

  assert.equal(weeklyTarget.toISOString(), '2026-08-03T00:00:00.000Z');
  assert.equal(monthlyTarget.toISOString(), '2026-08-01T00:05:00.000Z');
});

test('daily schedule runs at Beijing 00:10 for the previous day', () => {
  const before = new Date('2026-07-30T16:05:00.000Z');
  const beforeTarget = new Date(before.getTime() + calculateNextReportDelay(before));
  assert.equal(beforeTarget.toISOString(), '2026-07-30T16:10:00.000Z');

  const after = new Date('2026-07-30T16:11:00.000Z');
  const afterTarget = new Date(after.getTime() + calculateNextReportDelay(after));
  assert.equal(afterTarget.toISOString(), '2026-07-31T16:10:00.000Z');
});

test('period validation rejects missing and stale data', () => {
  const originalMin = process.env.REPORT_MIN_DATA_POINTS;
  try {
    process.env.REPORT_MIN_DATA_POINTS = '2';
    const end = new Date('2026-07-29T15:59:59.999Z');

    assert.equal(validatePeriodSummary({
      end,
      dataPoints: 0,
      remainingKwh: null,
      latestCollectedAt: null
    }).valid, false);

    assert.equal(validatePeriodSummary({
      end,
      dataPoints: 2,
      remainingKwh: 10,
      latestCollectedAt: new Date('2026-07-29T14:00:00.000Z')
    }).valid, false);

    assert.equal(validatePeriodSummary({
      end,
      dataPoints: 2,
      remainingKwh: 10,
      latestCollectedAt: new Date('2026-07-29T15:50:00.000Z')
    }).valid, true);

    const gap = validatePeriodSummary({
      end,
      dataPoints: 100,
      remainingKwh: 10,
      latestCollectedAt: new Date('2026-07-29T15:50:00.000Z'),
      unresolvedGapCount: 1,
      uncertainKwh: 5.4
    });
    assert.equal(gap.valid, false);
    assert.match(gap.reason, /5.4 度无法可靠分配/);

    assert.equal(validatePeriodSummary({
      end,
      dataPoints: 1,
      effectiveDataPoints: 4,
      remainingKwh: 10,
      latestCollectedAt: new Date('2026-07-29T15:50:00.000Z'),
      gapCount: 1,
      resolvedGapCount: 1,
      unresolvedGapCount: 0,
      estimatedKwh: 5.4
    }).valid, true);
  } finally {
    if (originalMin === undefined) delete process.env.REPORT_MIN_DATA_POINTS;
    else process.env.REPORT_MIN_DATA_POINTS = originalMin;
  }
});

test('report chart keeps missing buckets empty and distinguishes measured and estimated usage', () => {
  const range = getPreviousDayRange(new Date('2026-07-30T02:00:00Z'));
  const chart = createReportChart('daily', {
    range, total: 2, balance: 13.65, buckets: [
      { hour: 0, kwh: 0, count: 1 },
      { hour: 4, kwh: 0, count: 0 },
      { hour: 12, kwh: 2, estimatedKwh: 0.55, count: 3 }
    ]
  });
  assert.equal(chart.from, '2026-07-29');
  assert.equal(chart.series.length, 24);
  assert.deepEqual(chart.series[0], [0, 0]);
  assert.equal(chart.series[4], null);
  assert.equal(chart.series[5], null);
  assert.deepEqual(chart.series[12], [1.45, 0.55]);
  const png = renderReportChart(chart);
  assert.equal(png.subarray(1, 4).toString(), 'PNG');
  assert.deepEqual([png.readUInt32BE(16), png.readUInt32BE(20)], [1040, 652]);
});

test('weekly and monthly charts mark gaps in complete calendar ranges', () => {
  const now = new Date('2026-08-01T00:10:00Z');
  for (const [kind, range, count] of [
    ['weekly', getPreviousWeekRange(now), 7],
    ['monthly', getPreviousMonthRange(now), 31]
  ]) {
    const chart = createReportChart(kind, {
      range, total: 3, balance: 2, buckets: [{ date: '2026-07-26', usageKwh: 3 }]
    });
    assert.equal(chart.series.length, count);
    assert.equal(chart.series.filter(Boolean).length, 1);
    assert.equal(chart.series[0], null);
    assert.deepEqual(chart.series[kind === 'weekly' ? 6 : 25], [3, 0]);
  }
});

test('report images use private expiring URLs and reports still send as text without a public origin', () => {
  const env = { RAILWAY_PUBLIC_DOMAIN: 'example.test', REPORT_CHART_SECRET: 'chart-test-secret' };
  const range = getPreviousDayRange(new Date('2026-07-30T02:00:00Z'));
  const chart = createReportChart('daily', { range, total: 0.1, buckets: [{ hour: 0, kwh: 0.1 }] });
  const now = Date.parse('2026-07-30T02:00:00Z');
  const url = new URL(buildReportChartUrl(chart, env, now));
  const token = url.pathname.split('/').at(-1).replace(/\.png$/, '');
  assert.equal(url.origin, 'https://example.test');
  assert.equal(url.pathname.includes(chart.from), false);
  assert.deepEqual(readReportChart(token, env, now).series, chart.series);
  assert.equal(readReportChart(token, env, now + 90 * 86_400_000), null);
  const replaced = (token[0] === 'A' ? 'B' : 'A') + token.slice(1);
  assert.equal(readReportChart(replaced, env, now), null);
  assert.equal(readReportChart(token, { REPORT_CHART_SECRET: 'different' }, now), null);
  const report = { chart, message: '今日用电摘要' };
  assert.match(reportMessageWithChart(report, env), /^!\[分时用电图表\]\(https:\/\/example\.test\/api\/report-charts\//);
  assert.match(reportMessageWithChart(report, env), /\[打开用电图表\]/);
  assert.equal(reportMessageWithChart(report, {}), report.message);
});

function makeSummary(start, end) {
  return {
    start,
    end,
    totalUsage: 21,
    deviceBreakdown: {
      air_conditioner_kwh: 6.4,
      water_heater_kwh: 4.2,
      other_kwh: 10.4
    },
    dailyUsage: [
      { date: '2026-07-20', usageKwh: 2 },
      { date: '2026-07-21', usageKwh: 4 }
    ],
    hourlyUsage: Array.from({ length: 24 }, (_, hour) => ({
      hour,
      kwh: hour >= 18 ? 0.8 : 0.2,
      count: 1
    })),
    rechargeCount: 2,
    rechargeKwh: 40,
    rechargeTimes: [
      new Date('2026-07-05T00:00:00.000Z'),
      new Date('2026-07-20T00:00:00.000Z')
    ],
    remainingKwh: 18,
    latestCollectedAt: end,
    coveragePercent: 96
  };
}

test('weekly and monthly templates contain the agreed sections', () => {
  const start = new Date('2026-07-19T16:00:00.000Z');
  const end = new Date('2026-07-26T15:59:59.999Z');
  const current = makeSummary(start, end);
  const previous = { ...makeSummary(start, end), totalUsage: 18 };

  const weekly = buildWeeklyMessage(current, previous);
  assert.match(weekly.title, /用电周报/);
  assert.match(weekly.message, /本周概览/);
  assert.match(weekly.message, /余额与充值/);
  assert.match(weekly.message, /设备用电/);
  assert.match(weekly.message, /空调：6.40 度/);
  assert.match(weekly.message, /数据完整率：96%/);

  const monthly = buildMonthlyMessage(current, previous);
  assert.match(monthly.title, /用电月报/);
  assert.match(monthly.message, /月度亮点/);
  assert.match(monthly.message, /用电最高周/);
  assert.match(monthly.message, /平均充值间隔/);
  assert.match(monthly.message, /月度建议/);
  assert.match(monthly.message, /热水器：4.20 度/);
});

test('weekly and monthly templates disclose estimated gap usage', () => {
  const start = new Date('2026-07-19T16:00:00.000Z');
  const end = new Date('2026-07-26T15:59:59.999Z');
  const current = {
    ...makeSummary(start, end),
    estimatedKwh: 3.25,
    resolvedGapCount: 2,
    estimateConfidence: 76,
    effectiveCoveragePercent: 99
  };
  const previous = makeSummary(start, end);
  assert.match(buildWeeklyMessage(current, previous).message, /按历史相似时段估算并分摊 3.25 度/);
  assert.match(buildMonthlyMessage(current, previous).message, /补全后 99%/);
});
