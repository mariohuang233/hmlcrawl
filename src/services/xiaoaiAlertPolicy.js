const { isFreshReading } = require('./batteryAlertPolicy');
const { maxTrustedGapMinutes } = require('../utils/usageQuality');

const MINUTE = 60000;
const DAY = 24 * 60 * MINUTE;

function getConfig(env = process.env) {
  const positive = (key, fallback) => {
    const value = Number(env[key]);
    return Number.isFinite(value) && value > 0 ? value : fallback;
  };
  const config = {
    enabled: env.XIAOAI_ALERT_ENABLED === 'true',
    provider: env.XIAOAI_PROVIDER || 'home-assistant',
    meterId: env.METER_ID || '18100071580',
    timezone: env.XIAOAI_TIMEZONE || 'Asia/Shanghai',
    bedtime: env.XIAOAI_BEDTIME || '22:30',
    wakeTime: env.XIAOAI_WAKE_TIME || '07:00',
    maxAgeMinutes: positive('XIAOAI_MAX_DATA_AGE_MINUTES', 20),
    maxGapMinutes: maxTrustedGapMinutes(env),
    maxPowerKw: positive('XIAOAI_MAX_POWER_KW', 20),
    recentMinutes: 60,
    minSpanMinutes: 30,
    minSamples: 3,
    historyDays: 14,
    minNights: 3,
    bedtimeWindowMinutes: 30,
    cooldownMs: 10 * MINUTE,
    attempts: 3,
    retryDelayMs: 1000,
    timeoutMs: 8000,
    baseUrl: (env.XIAOAI_HA_BASE_URL || env.HA_BASE_URL || '').replace(/\/+$/, ''),
    token: env.XIAOAI_HA_TOKEN || env.HA_TOKEN,
    service: env.XIAOAI_HA_SERVICE || 'xiaomi_miot.intelligent_speaker',
    target: env.XIAOAI_PROVIDER === 'xiaomi-cloud' ? env.XIAOAI_DEVICE_ID : env.XIAOAI_SPEAKER_ENTITY,
    ttsEntity: env.XIAOAI_TTS_ENTITY
  };
  if (!['home-assistant', 'xiaomi-cloud'].includes(config.provider)) throw new Error('小爱接入方式无效');
  for (const time of [config.bedtime, config.wakeTime]) {
    if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(time)) throw new Error('小爱检查和起床时间必须为 HH:mm');
  }
  if (config.bedtime === config.wakeTime) throw new Error('小爱检查和起床时间不能相同');
  new Intl.DateTimeFormat('en', { timeZone: config.timezone }).format(new Date());
  return config;
}

function validValue(value) {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 && value < 1000;
}

function validReading(reading, config, now) {
  return Boolean(reading && validValue(reading.remaining_kwh) && reading.collected_at != null &&
    isFreshReading(reading.collected_at, config.maxAgeMinutes, now));
}

function intervalIssue(a, b, config) {
  if (!validValue(a.remaining_kwh) || !validValue(b.remaining_kwh)) return 'invalid';
  const minutes = (new Date(b.collected_at) - new Date(a.collected_at)) / MINUTE;
  const used = a.remaining_kwh - b.remaining_kwh;
  if (!Number.isFinite(minutes) || minutes <= 0 || minutes > config.maxGapMinutes) return 'gap';
  if (used < 0) return 'recharge';
  if (used / (minutes / 60) > config.maxPowerKw) return 'jump';
  return null;
}

function recentRate(readings, latest, config) {
  const end = new Date(latest.collected_at).getTime();
  const samples = readings.filter(row => {
    const time = new Date(row.collected_at).getTime();
    return time >= end - config.recentMinutes * MINUTE && time <= end;
  }).sort((a, b) => new Date(a.collected_at) - new Date(b.collected_at));
  // Include the latest snapshot even when a caller supplies only earlier history.
  if (!samples.some(row => +new Date(row.collected_at) === end)) samples.push(latest);
  for (let i = 1; i < samples.length; i++) {
    const issue = intervalIssue(samples[i - 1], samples[i], config);
    if (issue) return { kw: null, reason: issue };
  }
  const span = (end - new Date(samples[0].collected_at)) / MINUTE;
  if (samples.length < config.minSamples || span < config.minSpanMinutes) return { kw: null, reason: 'samples' };
  const kw = (samples[0].remaining_kwh - latest.remaining_kwh) / (span / 60);
  return { kw: kw > 0 ? kw : null, reason: kw > 0 ? null : 'no_consumption' };
}

function localParts(date, timezone) {
  return Object.fromEntries(new Intl.DateTimeFormat('en-CA', {
    timeZone: timezone, year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', hourCycle: 'h23'
  }).formatToParts(date).filter(p => p.type !== 'literal').map(p => [p.type, p.value]));
}

function dateKey(parts) { return `${parts.year}-${parts.month}-${parts.day}`; }
function shiftDate(key, days) { return new Date(Date.parse(`${key}T12:00:00Z`) + days * DAY).toISOString().slice(0, 10); }

// Resolve a wall-clock time in the configured IANA zone without relying on host TZ.
function wallTime(key, time, timezone) {
  const desired = Date.parse(`${key}T${time}:00Z`);
  let candidate = desired;
  for (let i = 0; i < 4; i++) {
    const parts = localParts(new Date(candidate), timezone);
    const actual = Date.parse(`${dateKey(parts)}T${parts.hour}:${parts.minute}:00Z`);
    if (actual === desired) return new Date(candidate);
    candidate += desired - actual;
  }
  return null; // Nonexistent wall-clock time at a DST transition: skip this night.
}

function bedtimeWindow(now, config) {
  const today = dateKey(localParts(now, config.timezone));
  for (const key of [today, shiftDate(today, -1)]) {
    const check = wallTime(key, config.bedtime, config.timezone);
    if (!check || now < check || now - check >= config.bedtimeWindowMinutes * MINUTE) continue;
    const wakeKey = config.wakeTime > config.bedtime ? key : shiftDate(key, 1);
    const wake = wallTime(wakeKey, config.wakeTime, config.timezone);
    if (wake && wake > now) return { key, check, wake };
  }
  return null;
}

function comparableDay(a, b) {
  const weekend = key => [0, 6].includes(new Date(`${key}T12:00:00Z`).getUTCDay());
  return weekend(a) === weekend(b);
}

// Require actual readings covering the WHOLE night. Interpolate only short,
// trusted boundary intervals; never extrapolate daily totals or filled gaps.
function measuredConsumption(rows, start, end, config) {
  let previous = null;
  let covered = 0;
  let used = 0;
  for (const row of rows) {
    const time = +new Date(row.collected_at);
    if (previous) {
      const before = +new Date(previous.collected_at);
      const overlap = Math.min(time, +end) - Math.max(before, +start);
      if (overlap > 0) {
        if (intervalIssue(previous, row, config)) return null;
        used += (previous.remaining_kwh - row.remaining_kwh) * overlap / (time - before);
        covered += overlap;
      }
    }
    previous = row;
    if (time >= +end) break;
  }
  return covered === end - start ? used : null;
}

function nightPrediction(rows, now, window, config) {
  const parts = localParts(now, config.timezone);
  const clock = `${parts.hour}:${parts.minute}`;
  const today = dateKey(parts);
  const wakeDayOffset = dateKey(localParts(window.wake, config.timezone)) === today ? 0 : 1;
  const sorted = [...rows].sort((a, b) => new Date(a.collected_at) - new Date(b.collected_at));
  const nights = [];
  for (let days = 1; days <= config.historyDays; days++) {
    const key = shiftDate(today, -days);
    if (!comparableDay(today, key)) continue;
    const start = wallTime(key, clock, config.timezone);
    const end = wallTime(shiftDate(key, wakeDayOffset), config.wakeTime, config.timezone);
    if (!start || !end || end <= start || end > now) continue;
    const kwh = measuredConsumption(sorted, start, end, config);
    if (kwh !== null) nights.push(kwh);
  }
  if (nights.length < config.minNights) return null;
  return { kwh: nights.reduce((sum, n) => sum + n, 0) / nights.length, nights: nights.length };
}

function evaluate({ latest, readings, now, config }) {
  if (!validReading(latest, config, now)) return { valid: false, daily: false, bedtime: false };
  const rate = recentRate(readings, latest, config);
  const minutes = rate.kw ? latest.remaining_kwh / rate.kw * 60 : null;
  const low = latest.remaining_kwh < 1;
  const soon = minutes !== null && minutes < 60;
  const window = bedtimeWindow(now, config);
  const night = window && !['recharge', 'jump', 'invalid'].includes(rate.reason)
    ? nightPrediction(readings, now, window, config) : null;
  return {
    valid: true, daily: low || soon, bedtime: Boolean(night && latest.remaining_kwh < night.kwh),
    nightKey: window?.key, minutes, rateReason: rate.reason, night,
    dailyText: soon
      ? `按最近的用电速度，家里的电量预计还能用 ${Math.max(1, Math.floor(minutes + 1e-8))} 分钟，记得充值。`
      : '家里还剩不到一度电，记得充值。',
    bedtimeText: '按最近几晚的用电情况，家里的电量可能撑不到明早，睡前记得充值。'
  };
}

module.exports = { getConfig, evaluate, validReading, recentRate, bedtimeWindow, wallTime, measuredConsumption, MINUTE };
