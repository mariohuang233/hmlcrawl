const { createCipheriv, createDecipheriv, createHash, randomBytes } = require('node:crypto');
const { publicBaseUrl } = require('../utils/publicBaseUrl');
const { toBeijingTime } = require('../utils/timezone');

const DAY_MS = 24 * 60 * 60 * 1000;
const CHART_TTL_MS = 90 * DAY_MS;
const CHART_TITLES = { daily: '用电日报', weekly: '用电周报', monthly: '用电月报' };
const CHART_PATH = '/api/report-charts/';

function energyValue(value) {
  return Number.isFinite(value) && value >= 0 ? Math.round(value * 100) / 100 : null;
}

function bucketValues(bucket, key) {
  if (!bucket || bucket.count === 0) return null;
  const total = energyValue(bucket[key]);
  if (total === null) return null;
  const estimated = Math.min(total, energyValue(bucket.estimatedKwh) ?? 0);
  return [energyValue(total - estimated), estimated];
}

function createReportChart(kind, { range, total, balance, buckets }) {
  if (!range?.start || !range?.end || !Array.isArray(buckets)) return null;
  const from = toBeijingTime(range.start).toISOString().slice(0, 10);
  const to = toBeijingTime(range.end).toISOString().slice(0, 10);
  let series;
  if (kind === 'daily') {
    const byHour = new Map(buckets.map(bucket => [bucket.hour, bucket]));
    series = Array.from({ length: 24 }, (_, hour) => bucketValues(byHour.get(hour), 'kwh'));
  } else {
    const dateCount = Math.round((range.end - range.start + 1) / DAY_MS);
    if (dateCount < 1 || dateCount > 31) return null;
    const byDate = new Map(buckets.map(bucket => [bucket.date, bucket]));
    const firstDay = Date.parse(`${from}T00:00:00Z`);
    series = Array.from({ length: dateCount }, (_, index) => {
      const date = new Date(firstDay + index * DAY_MS).toISOString().slice(0, 10);
      return bucketValues(byDate.get(date), 'usageKwh');
    });
  }
  if (!series.some(Boolean) || energyValue(total) === null) return null;
  return { kind, from, to, total: energyValue(total), balance: energyValue(balance), series };
}

function chartKey(env) {
  const secret = env.REPORT_CHART_SECRET || env.MONGO_URI;
  return secret ? createHash('sha256').update('hmlcrawl-report-chart-v1\0').update(secret).digest() : null;
}

function buildReportChartUrl(chart, env = process.env, now = Date.now()) {
  const base = publicBaseUrl(env);
  const key = chartKey(env);
  if (!chart || !base?.startsWith('https://') || !key) return null;
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  const ciphertext = Buffer.concat([cipher.update(JSON.stringify({
    ...chart, expiresAt: now + CHART_TTL_MS
  }), 'utf8'), cipher.final()]);
  const token = Buffer.concat([iv, cipher.getAuthTag(), ciphertext]).toString('base64url');
  return new URL(`${CHART_PATH}${token}.png`, base).toString();
}

function readReportChart(token, env = process.env, now = Date.now()) {
  const key = chartKey(env);
  if (!key || !/^[A-Za-z0-9_-]{40,3000}$/.test(token)) return null;
  try {
    const payload = Buffer.from(token, 'base64url');
    if (payload.toString('base64url') !== token) return null;
    const decipher = createDecipheriv('aes-256-gcm', key, payload.subarray(0, 12));
    decipher.setAuthTag(payload.subarray(12, 28));
    const chart = JSON.parse(Buffer.concat([decipher.update(payload.subarray(28)), decipher.final()]));
    return chart.expiresAt > now ? chart : null;
  } catch {
    return null;
  }
}

function reportMessageWithChart(report, env = process.env) {
  const url = buildReportChartUrl(report.chart, env);
  if (!url) return report.message;
  const alt = report.chart.kind === 'daily' ? '分时用电图表' : '逐日用电图表';
  return `![${alt}](${url})\n\n[打开用电图表](${url})\n\n${report.message}`;
}

module.exports = {
  CHART_TITLES, CHART_PATH, createReportChart, buildReportChartUrl, readReportChart, reportMessageWithChart
};
