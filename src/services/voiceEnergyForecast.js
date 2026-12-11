const { classifyUsageInterval } = require('../utils/usageQuality');

const MINUTE = 60_000;
const DAY = 1440 * MINUTE;
const RECENT_MINUTES = 60;
const BEDTIME_WINDOW = 10 * MINUTE;
const NIGHT_BOUNDARY_MINUTES = 45;
const HISTORY_DAYS = 28;

function parseClock(value) {
  if (!/^(?:[01]\d|2[0-3]):[0-5]\d$/.test(value)) {
    throw new Error('小爱睡前和起床时间必须使用 HH:mm');
  }
  const [hour, minute] = value.split(':').map(Number);
  return hour * 60 + minute;
}

function createNightSchedule(timeZone, bedtime, wakeTime) {
  const bedMinute = parseClock(bedtime);
  const wakeMinute = parseClock(wakeTime);
  if (bedMinute === wakeMinute) throw new Error('小爱睡前时间和起床时间需不同');
  const formatter = new Intl.DateTimeFormat('en-GB', {
    timeZone, year: 'numeric', month: 'numeric', day: 'numeric',
    hour: 'numeric', minute: 'numeric', hourCycle: 'h23'
  });

  function wallTime(time) {
    const parts = Object.fromEntries(formatter.formatToParts(time).map(({ type, value }) => [type, Number(value)]));
    return Date.UTC(parts.year, parts.month - 1, parts.day, parts.hour, parts.minute);
  }

  function instantAt(day, minute) {
    const target = day + minute * MINUTE;
    let instant = target;
    // Resolve the UTC offset at this local time. A skipped DST minute has no matching instant.
    for (let attempt = 0; attempt < 4; attempt++) {
      const offset = target - wallTime(instant);
      if (offset === 0) return instant;
      instant += offset;
    }
    return null;
  }

  function nightOn(day) {
    const start = instantAt(day, bedMinute);
    const end = instantAt(day + (wakeMinute < bedMinute ? DAY : 0), wakeMinute);
    if (start === null || end === null || end <= start) return null;
    return { day, start, end, key: new Date(day).toISOString().slice(0, 10) };
  }

  function currentNight(now) {
    const local = wallTime(now);
    const today = Math.floor(local / DAY) * DAY;
    const night = nightOn(local < today + bedMinute * MINUTE ? today - DAY : today);
    return night && now >= night.start && now - night.start < BEDTIME_WINDOW ? night : null;
  }

  function comparableNights(night) {
    const weekend = day => [0, 6].includes(new Date(day).getUTCDay());
    const nights = [];
    for (let offset = 1; offset <= HISTORY_DAYS; offset++) {
      const day = night.day - offset * DAY;
      if (weekend(day) !== weekend(night.day)) continue;
      const previous = nightOn(day);
      if (previous && previous.end - previous.start === night.end - night.start) nights.push(previous);
    }
    return nights;
  }

  return { currentNight, comparableNights };
}

function validBalance(value) {
  return Number.isFinite(value) && value > 0 && value <= 1000;
}

function trustedInterval(previous, current, maxKw) {
  if (!validBalance(previous.remaining_kwh) || !validBalance(current.remaining_kwh)) return null;
  const interval = classifyUsageInterval(previous, current);
  if (!interval.valid || interval.gapMinutes <= 0) return null;
  if (interval.usageKwh * 60 > maxKw * interval.gapMinutes) return null;
  return interval;
}

function estimateMinutes(readings, maxKw, maxAgeMinutes) {
  if (readings.length < 4) return null;
  let minutes = 0;
  let usedKwh = 0;
  for (let i = 1; i < readings.length; i++) {
    const interval = trustedInterval(readings[i - 1], readings[i], maxKw);
    if (!interval || interval.gapMinutes > maxAgeMinutes) return null;
    minutes += interval.gapMinutes;
    usedKwh += interval.usageKwh;
  }
  if (minutes < 20 || usedKwh <= 0) return null;
  return readings.at(-1).remaining_kwh / (usedKwh / minutes);
}

function measuredNightUsage(readings, night, maxKw) {
  let coveredUntil = night.start;
  let usedKwh = 0;
  for (let i = 1; i < readings.length; i++) {
    const previous = readings[i - 1];
    const current = readings[i];
    const start = Math.max(+new Date(previous.collected_at), night.start);
    const end = Math.min(+new Date(current.collected_at), night.end);
    if (end <= start) continue;
    const interval = trustedInterval(previous, current, maxKw);
    if (start !== coveredUntil || !interval || interval.gapMinutes > NIGHT_BOUNDARY_MINUTES) return null;
    usedKwh += interval.usageKwh * (end - start) / (interval.gapMinutes * MINUTE);
    coveredUntil = end;
    if (end === night.end) return usedKwh;
  }
  return null;
}

function estimateNightUsage(readings, nights, maxKw) {
  const totals = nights.map(night => measuredNightUsage(readings, night, maxKw))
    .filter(value => value !== null).sort((a, b) => a - b);
  if (totals.length < 3) return null;
  const middle = Math.floor(totals.length / 2);
  return totals.length % 2 ? totals[middle] : (totals[middle - 1] + totals[middle]) / 2;
}

module.exports = {
  MINUTE, RECENT_MINUTES, NIGHT_BOUNDARY_MINUTES, createNightSchedule, validBalance, estimateMinutes, estimateNightUsage
};
