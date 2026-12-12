const test = require('node:test');
const assert = require('node:assert/strict');
const { XiaoaiAlertService, MongoVoiceState, loadReadings } = require('./xiaoaiAlertService');
const { getConfig, evaluate, wallTime, bedtimeWindow, MINUTE } = require('./xiaoaiAlertPolicy');
const { HomeAssistantSpeaker } = require('./xiaoaiSpeaker');
const AlertState = require('../models/AlertState');
const Usage = require('../models/Usage');
const cron = require('node-cron');
const dataEvents = require('./dataEvents');

const baseConfig = () => getConfig({ XIAOAI_ALERT_ENABLED: 'true', XIAOAI_SPEAKER_ENTITY: 'media_player.bedroom' });
const row = (time, kwh) => ({ collected_at: new Date(time), remaining_kwh: kwh });
function recent(now, remaining, kw = 0.6) {
  return [60, 50, 40, 30, 20, 10, 0].map(minutes => row(+now - minutes * MINUTE, remaining + kw * minutes / 60));
}
function history(now, remaining = 2, kw = 0.5) {
  const rows = recent(now, remaining, kw);
  // Complete comparable weekday nights: 2026-12-10, 09 and 08.
  for (const day of [8, 9, 10]) {
    const start = new Date(`2026-12-${day.toString().padStart(2, '0')}T22:30:00+08:00`);
    for (let minutes = 0; minutes <= 510; minutes += 10) rows.push(row(+start + minutes * MINUTE, 30 - minutes / 60 * 0.5));
  }
  return rows.sort((a, b) => a.collected_at - b.collected_at);
}

// Shared durable state outlives each service instance; acquire and owner checks
// model the Mongo single-document compare-and-set contract, with no live DB/HA.
class MemoryState {
  constructor() { this.states = new Map(); }
  async acquire(id, now, token) {
    const state = this.states.get(id) || {};
    if (state.locked_until > now || state.retry_after > now) return null;
    Object.assign(state, { locked_until: new Date(+now + 120000), lock_token: token });
    this.states.set(id, state);
    return structuredClone(state);
  }
  async renew(id, token, now) {
    const state = this.states.get(id);
    if (state.lock_token !== token || state.locked_until <= now) return false;
    state.locked_until = new Date(+now + 120000);
    return true;
  }
  async save(id, token, fields) {
    const state = this.states.get(id);
    assert.equal(state.lock_token, token);
    Object.assign(state, fields);
  }
  async release(id, token) {
    const state = this.states.get(id);
    if (state?.lock_token === token) Object.assign(state, { lock_token: null, locked_until: null });
  }
  value() { return [...this.states.values()][0]; }
}

function fixture(options = {}) {
  const context = {
    now: new Date('2026-12-11T12:00:00+08:00'),
    config: baseConfig(), store: new MemoryState(), texts: [],
    ...options
  };
  context.data ||= { latest: row(context.now, 0.8), readings: [] };
  const dependencies = {
    config: context.config, store: context.store,
    load: async () => structuredClone(context.data), clock: () => new Date(context.now), sleep: async () => {},
    speaker: { send: async text => { context.texts.push(text); return { accepted: true }; } },
    ...options.dependencies
  };
  context.restart = () => new XiaoaiAlertService(dependencies);
  context.service = context.restart();
  return context;
}

test('first low reading speaks once; exact 1 kWh, missing/offline/zero/stale do not become low balances', async () => {
  const f = fixture();
  assert.equal((await f.service.check()).status, 'sent');
  assert.deepEqual(f.texts, ['家里还剩不到一度电，记得充值。']);
  for (const value of [1, null, undefined, '', 'unavailable', NaN, -1, 0]) {
    const next = fixture();
    next.data.latest.remaining_kwh = value;
    await next.service.check();
    assert.equal(next.texts.length, 0, String(value));
  }
  const missing = fixture();
  missing.data.latest = null;
  assert.equal((await missing.service.check()).status, 'invalid_or_stale');
});

test('under-hour prediction triggers above 1 kWh and merges both daily conditions with minute priority', async () => {
  for (const [remaining, kw] of [[2, 3], [0.8, 1.2]]) {
    const f = fixture();
    f.data = { latest: row(f.now, remaining), readings: recent(f.now, remaining, kw) };
    const result = await f.service.check();
    assert.equal(result.status, 'sent');
    assert.equal(f.texts.length, 1);
    assert.equal(result.text, '按最近的用电速度，家里的电量预计还能用 40 分钟，记得充值。');
  }
});

test('ten-minute cooldown survives restart and rechecks persisted current data at each send', async () => {
  const f = fixture();
  await f.service.check();
  f.service = f.restart();
  f.now = new Date(+f.now + 10 * MINUTE - 1);
  assert.equal((await f.service.check()).status, 'cooldown');
  f.now = new Date(+f.now + 1);
  f.data.latest = row(f.now, 0.7);
  assert.equal((await f.service.check()).status, 'sent');
  assert.equal(f.texts.length, 2);
  f.now = new Date(+f.now + 10 * MINUTE);
  f.data.latest = row(f.now, 20);
  assert.equal((await f.service.check()).status, 'clear');
  assert.equal(f.texts.length, 2);
});

test('recharge cancels a pending retry; finite failures never advance last_sent_at', async () => {
  const f = fixture();
  f.service.speaker = { send: async text => { f.texts.push(text); throw new Error('offline'); } };
  let sleeps = 0;
  f.service.sleep = async () => { sleeps++; };
  assert.deepEqual(await f.service.check(), { status: 'failed', attempts: 3 });
  assert.equal(sleeps, 2);
  assert.equal(f.store.value().last_sent_at, undefined);
  assert.equal(f.store.value().locked_until, null);
  assert.equal((await f.restart().check()).status, 'cooldown_or_locked');
  const recovered = fixture();
  recovered.service.speaker = { send: async text => { recovered.texts.push(text); throw new Error('offline'); } };
  recovered.service.sleep = async () => { recovered.data.latest = row(recovered.now, 20); };
  assert.equal((await recovered.service.check()).status, 'clear');
  assert.equal(recovered.texts.length, 1);
});

test('acknowledgement is required and timestamp uses acceptance time after retry', async () => {
  const f = fixture();
  let attempts = 0;
  f.service.speaker = { send: async () => {
    assert.equal(f.store.value().last_sent_at, undefined);
    f.now = new Date(+f.now + 1000);
    return { accepted: ++attempts === 3 };
  } };
  assert.equal((await f.service.check()).attempts, 3);
  assert.equal(+f.store.value().last_sent_at, +f.now);
});

test('stale data stops all speech; gaps, recharge, jumps and too few samples disable only duration', async () => {
  const f = fixture();
  f.data.latest = row(+f.now - 21 * MINUTE, 0.2);
  assert.equal((await f.service.check()).status, 'invalid_or_stale');
  assert.equal(f.texts.length, 0);
  const config = baseConfig();
  for (const readings of [
    [row(+f.now - 30 * MINUTE, 0.9), row(f.now, 0.8)],
    [row(+f.now - 50 * MINUTE, 2), row(+f.now - 1 * MINUTE, 1), row(f.now, 0.8)],
    [row(+f.now - 40 * MINUTE, 0.7), row(+f.now - 20 * MINUTE, 1.2), row(f.now, 0.8)],
    [row(+f.now - 40 * MINUTE, 50), row(+f.now - 20 * MINUTE, 1), row(f.now, 0.8)]
  ]) {
    const decision = evaluate({ latest: row(f.now, 0.8), readings, now: f.now, config });
    assert.equal(decision.minutes, null);
    assert.equal(decision.daily, true);
    assert.match(decision.dailyText, /不到一度/);
  }
});

test('bedtime warns of exhaustion hours later, once per night including restart, and again next night', async () => {
  const now = new Date('2026-12-11T22:30:00+08:00');
  const f = fixture({ now });
  f.data = { latest: row(now, 2), readings: history(now) };
  const decision = evaluate({ ...f.data, now, config: f.config });
  assert.equal(decision.minutes, 240); // Around 02:30, far beyond one hour.
  assert.equal(decision.night.kwh, 4.25);
  const result = await f.service.check();
  assert.equal(result.daily, false);
  assert.equal(result.bedtime, true);
  assert.equal(result.text, '按最近几晚的用电情况，家里的电量可能撑不到明早，睡前记得充值。');
  assert.equal(f.store.value().last_sent_at, undefined);
  f.now = new Date('2026-12-11T22:40:00+08:00');
  f.data.latest = row(f.now, 2);
  assert.equal((await f.restart().check()).status, 'clear');
  assert.equal(f.texts.length, 1);
  // Next day is Saturday: check another comparable weekday (Monday).
  f.now = new Date('2026-12-14T22:30:00+08:00');
  f.data.latest = row(f.now, 2);
  f.data.readings = [...history(now), ...recent(f.now, 2, 0.5)];
  assert.equal((await f.restart().check()).status, 'sent');
  assert.equal(f.texts.length, 2);
});

test('bedtime and daily conditions share one speech and atomically update both states', async () => {
  const now = new Date('2026-12-11T22:30:00+08:00');
  const f = fixture({ now });
  f.data = { latest: row(now, 0.5), readings: history(now, 0.5, 1) };
  const result = await f.service.check();
  assert.equal(result.daily, true);
  assert.equal(result.bedtime, true);
  assert.match(result.text, /30 分钟/);
  assert.equal(f.texts.length, 1);
  assert.equal(f.store.value().bedtime_date, '2026-12-11');
  assert.equal(+f.store.value().bedtime_sent_at, +f.store.value().last_sent_at);
  f.now = new Date(+now + 10 * MINUTE);
  f.data = { latest: row(f.now, 0.4), readings: [...history(now, 0.5, 1), row(f.now, 0.4)] };
  const second = await f.service.check();
  assert.equal(second.status, 'sent'); // Daily reminder remains independent.
  assert.equal(f.texts.length, 2);
  assert.equal(+f.store.value().bedtime_sent_at, +now);
});

test('daily cooldown does not suppress the additional bedtime warning; both states advance once', async () => {
  const f = fixture({ now: new Date('2026-12-11T22:25:00+08:00') });
  await f.service.check();
  f.now = new Date('2026-12-11T22:30:00+08:00');
  f.data = { latest: row(f.now, 0.8), readings: history(f.now, 0.8, 0.1) };
  assert.equal((await f.service.check()).bedtime, true);
  assert.equal(f.texts.length, 2);
  assert.equal(+f.store.value().last_sent_at, +f.now);
});

test('daily-only history, incomplete nights and historical recharge cannot forecast a night', () => {
  const now = new Date('2026-12-11T22:30:00+08:00');
  const config = baseConfig();
  const all = history(now);
  for (const readings of [
    all.filter(r => r.collected_at.getMinutes() === 30 && r.collected_at.getHours() === now.getHours()),
    all.filter((r, i) => i % 8 === 0),
    all.map(r => ({ ...r, remaining_kwh: new Date(r.collected_at).getUTCMinutes() === 0 ? 100 : r.remaining_kwh }))
  ]) {
    assert.equal(evaluate({ latest: row(now, 2), readings, now, config }).bedtime, false);
  }
  const few = all.filter(r => r.collected_at >= new Date('2026-12-10T00:00:00+08:00'));
  assert.equal(evaluate({ latest: row(now, 2), readings: few, now, config }).bedtime, false);
});

test('overnight profile ignores the current pre-bedtime heater spike', () => {
  const now = new Date('2026-12-11T22:30:00+08:00');
  const readings = history(now, 10, 6);
  const decision = evaluate({ latest: row(now, 10), readings, now, config: baseConfig() });
  assert.equal(decision.daily, false);
  assert.equal(decision.bedtime, false); // Current 6 kW would have predicted 51 kWh overnight.
  assert.equal(decision.night.kwh, 4.25);
});

test('simultaneous worker instances and a restart share the same sending lock', async () => {
  const f = fixture();
  let unblock;
  const wait = new Promise(resolve => { unblock = resolve; });
  f.service.speaker = { send: async text => { f.texts.push(text); await wait; return { accepted: true }; } };
  const first = f.service.check();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal((await f.restart().check()).status, 'cooldown_or_locked');
  unblock();
  await first;
  assert.equal((await f.restart().check()).status, 'cooldown');
  assert.equal(f.texts.length, 1);
});

test('expired owner cannot speak; accepted speech is never retried on persistence failure', async () => {
  const f = fixture();
  f.store.renew = async () => false;
  assert.equal((await f.service.check()).status, 'lease_lost');
  assert.equal(f.texts.length, 0);
  const dbFailure = fixture();
  dbFailure.store.save = async () => { throw new Error('DB down'); };
  await assert.rejects(dbFailure.service.check(), /DB down/);
  assert.equal(dbFailure.texts.length, 1);
  assert.ok(dbFailure.store.value().locked_until > dbFailure.now);
  assert.equal((await dbFailure.restart().check()).status, 'cooldown_or_locked');
});

test('household zone, configurable times, cross-midnight checks and DST are independent of host zone', () => {
  const config = getConfig({ XIAOAI_TIMEZONE: 'America/New_York', XIAOAI_BEDTIME: '23:55', XIAOAI_WAKE_TIME: '08:00' });
  assert.equal(wallTime('2026-12-11', '23:55', config.timezone).toISOString(), '2026-12-12T04:55:00.000Z');
  const window = bedtimeWindow(new Date('2026-12-12T05:05:00Z'), config);
  assert.equal(window.key, '2026-12-11');
  assert.equal(window.wake.toISOString(), '2026-12-12T13:00:00.000Z');
  assert.equal(wallTime('2026-03-08', '02:30', config.timezone), null);
  assert.throws(() => getConfig({ XIAOAI_BEDTIME: '25:00' }), /HH:mm/);
  assert.throws(() => getConfig({ XIAOAI_TIMEZONE: 'bad/zone' }));
});

test('feature disabled does not contact the database or speaker', async () => {
  const f = fixture({ config: getConfig({}) });
  f.service.load = async () => { throw new Error('should not load'); };
  assert.equal((await f.service.check()).status, 'disabled');
  assert.equal(f.store.states.size, 0);
});

test('HA adapter checks service and target, submits text and rejects unacknowledged/HTTP failures', async () => {
  const config = { ...baseConfig(), baseUrl: 'http://ha.test:8123', token: 'test-token' };
  const calls = [];
  let offline = false;
  let postStatus = 200;
  const request = async (url, options) => {
    calls.push({ url, ...options });
    const data = url.endsWith('/services') ? [{ domain: 'xiaomi_miot', services: { intelligent_speaker: {} } }]
      : options.method === 'POST' ? [] : { entity_id: config.target, state: offline ? 'unavailable' : 'idle' };
    return { ok: options.method !== 'POST' || postStatus === 200, status: postStatus, json: async () => data };
  };
  const speaker = new HomeAssistantSpeaker(config, request);
  assert.deepEqual(await speaker.send('请充值'), { accepted: true });
  const post = calls.find(c => c.method === 'POST');
  assert.equal(post.url, 'http://ha.test:8123/api/services/xiaomi_miot/intelligent_speaker');
  assert.deepEqual(JSON.parse(post.body), { entity_id: config.target, text: '请充值', execute: false, silent: false, throw: true });
  assert.equal(post.headers.Authorization, 'Bearer test-token');
  assert.equal(post.redirect, 'error');
  offline = true;
  await assert.rejects(speaker.send('请充值'), /离线/);
  offline = false;
  postStatus = 503;
  await assert.rejects(speaker.send('请充值'), /HTTP 503/);
  const missing = new HomeAssistantSpeaker(config, async () => ({ ok: true, json: async () => [] }));
  await assert.rejects(missing.send('请充值'), /未提供/);
});

test('HA tts.speak addresses the TTS provider and the specified media player', async () => {
  const config = { ...baseConfig(), baseUrl: 'http://ha.test', token: 'test-token', service: 'tts.speak', ttsEntity: 'tts.provider' };
  let payload;
  const speaker = new HomeAssistantSpeaker(config, async (url, options) => {
    if (options.method === 'POST') payload = JSON.parse(options.body);
    const result = url.endsWith('/services') ? [{ domain: 'tts', services: { speak: {} } }]
      : options.method === 'POST' ? [] : { entity_id: url.split('/').at(-1), state: 'idle' };
    return { ok: true, json: async () => result };
  });
  await speaker.send('测试');
  assert.deepEqual(payload, { entity_id: 'tts.provider', media_player_entity_id: config.target, message: '测试' });
  assert.throws(() => new HomeAssistantSpeaker({ ...config, ttsEntity: null }), /TTS/);
});

test('Mongo state scopes updates to the lock owner and persists both alert fields in one update', async t => {
  const calls = [];
  t.mock.method(AlertState, 'updateOne', async (...args) => { calls.push(args); return { matchedCount: 1 }; });
  t.mock.method(AlertState, 'findOneAndUpdate', (...args) => {
    calls.push(args);
    return { lean: async () => ({ lock_token: 'owner' }) };
  });
  const store = new MongoVoiceState();
  const now = new Date();
  await store.acquire('voice-id', now, 'owner');
  const filter = calls[1][0];
  assert.equal(filter._id, 'voice-id');
  assert.equal(filter.$and.length, 2);
  assert.equal(await store.renew('voice-id', 'owner', now), true);
  await store.save('voice-id', 'owner', { last_sent_at: now, bedtime_date: '2026-12-11', bedtime_sent_at: now });
  const save = calls.at(-1);
  assert.deepEqual(save[0], { _id: 'voice-id', lock_token: 'owner' });
  assert.equal(save[1].$set.bedtime_date, '2026-12-11');
  await store.release('voice-id', 'old-owner');
  assert.equal(calls.at(-1)[0].lock_token, 'old-owner');
});

test('history loader uses the configured meter, skips stale history and reads raw night windows only at bedtime', async t => {
  const config = baseConfig();
  const now = new Date('2026-12-11T12:00:00+08:00');
  let latest = row(now, 0.8);
  const ranges = [];
  t.mock.method(Usage, 'findOne', filter => {
    assert.deepEqual(filter, { meter_id: config.meterId });
    return { sort: sort => { assert.deepEqual(sort, { collected_at: -1 }); return { lean: async () => latest }; } };
  });
  t.mock.method(Usage, 'getUsageInRange', async (...args) => { ranges.push(args); return [latest]; });
  await loadReadings(config, now);
  assert.equal(ranges[0][0], config.meterId);
  assert.equal((ranges[0][2] - ranges[0][1]) / MINUTE, 60);
  const bedtime = new Date('2026-12-11T22:30:00+08:00');
  latest = row(bedtime, 2);
  await loadReadings(config, bedtime);
  assert.equal((ranges[1][2] - ranges[1][1]) / MINUTE, 15 * 24 * 60);
  latest = row(+bedtime - 21 * MINUTE, 0.1);
  assert.deepEqual((await loadReadings(config, bedtime)).readings, []);
  assert.equal(ranges.length, 2);
});

test('scheduler is independent of collection, starts once, reacts to stored readings and removes listeners on stop', async t => {
  const f = fixture();
  let stopped = false;
  let scheduled;
  t.mock.method(cron, 'schedule', (expression, callback, options) => {
    assert.equal(expression, '* * * * *');
    assert.equal(options.timezone, 'Asia/Shanghai');
    scheduled = callback;
    return { stop: () => { stopped = true; } };
  });
  const listenersBefore = dataEvents.listenerCount('reading:stored');
  f.service.start();
  f.service.start();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(f.texts.length, 1);
  assert.equal(dataEvents.listenerCount('reading:stored'), listenersBefore + 1);
  assert.equal(f.service.lastStatus, 'sent');
  assert.equal(+f.service.lastCheckAt, +f.now);
  f.now = new Date(+f.now + 10 * MINUTE);
  f.data.latest = row(f.now, 0.7);
  dataEvents.emit('reading:stored', { meterId: 'other-meter' });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(f.texts.length, 1);
  dataEvents.emit('reading:stored', { meterId: f.config.meterId });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(f.texts.length, 2);
  f.now = new Date(+f.now + 10 * MINUTE);
  f.data.latest = row(f.now, 10);
  scheduled();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(f.texts.length, 2);
  assert.equal(f.service.lastStatus, 'clear');
  assert.equal(+f.service.lastCheckAt, +f.now);
  f.service.stop();
  assert.equal(stopped, true);
  assert.equal(dataEvents.listenerCount('reading:stored'), listenersBefore);
});
