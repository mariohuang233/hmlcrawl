const test = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { VoiceEnergyReminder, createVoiceAlertStore, createVoiceEnergyReminder } = require('./voiceEnergyReminder');
const { createNightSchedule, estimateNightUsage } = require('./voiceEnergyForecast');
const { createXiaoaiSpeaker } = require('./xiaoaiSpeaker');

const MINUTE = 60_000;
const DAYTIME = '2026-12-11T04:00:00Z';
const BEDTIME = '2026-12-11T14:30:00Z';
const schedule = createNightSchedule('Asia/Shanghai', '22:30', '07:00');
const lowText = '家里还剩不到一度电，记得充值。';
const bedtimeText = '按最近几晚的用电情况，家里的电量可能撑不到明早，睡前记得充值。';

function reading(time, remaining_kwh) {
  return { collected_at: new Date(time), remaining_kwh };
}

function memoryModel() {
  const rows = new Map();
  return {
    findById(id) {
      return { lean: async () => rows.has(id) ? { ...rows.get(id) } : null };
    },
    async updateOne({ _id, voice_lock_token }, { $setOnInsert, $set }, { upsert } = {}) {
      if (upsert && !rows.has(_id)) rows.set(_id, { ...$setOnInsert });
      const row = rows.get(_id);
      if (!row || (voice_lock_token && row.voice_lock_token !== voice_lock_token)) return { matchedCount: 0 };
      Object.assign(row, $set);
      return { matchedCount: 1 };
    },
    findOneAndUpdate({ _id, $or }, { $set }) {
      return { lean: async () => {
        const row = rows.get(_id);
        if (!row || row.locked_until > $or[1].locked_until.$lte) return null;
        Object.assign(row, $set);
        return { ...row };
      } };
    }
  };
}

function fixture(time = DAYTIME) {
  let clock = +new Date(time);
  let recent = [];
  let historical = [];
  const spoken = [];
  const meterId = 'voice-test-meter';
  const store = createVoiceAlertStore(memoryModel(), meterId);
  const voice = (speak = async text => { spoken.push(text); return true; }) => new VoiceEnergyReminder({
    meterId, schedule, maxKw: 12, maxAgeMinutes: 20, speak, store,
    now: () => new Date(clock), wait: async () => {},
    usage: {
      async getUsageInRange(id, start, end) {
        assert.equal(id, meterId);
        return [...historical, ...recent].filter(row => row.collected_at >= start && row.collected_at <= end);
      }
    }
  });
  return {
    voice, spoken, store, now: () => new Date(clock),
    advance: minutes => { clock += minutes * MINUTE; },
    setBalance: (kwh, age = 0) => { recent = [reading(clock - age * MINUTE, kwh)]; },
    setRecent: balances => {
      recent = balances.map((kwh, index) => reading(clock - (balances.length - 1 - index) * 10 * MINUTE, kwh));
    },
    setHistorical: rows => { historical = rows; }
  };
}

function nightReadings(nights, kwh) {
  return nights.flatMap(({ start, end }) => {
    const rows = [];
    for (let time = start; time <= end; time += 10 * MINUTE) {
      rows.push(reading(time, 20 - kwh * (time - start) / (end - start)));
    }
    return rows;
  }).sort((a, b) => a.collected_at - b.collected_at);
}

test('first low-balance reminder, ten-minute repeat and recharge recovery', async () => {
  const f = fixture();
  const voice = f.voice();
  f.setBalance(0.8);
  assert.equal(await voice.check(), 'sent');
  f.advance(9);
  assert.equal(await voice.check(), 'idle');
  f.advance(1);
  assert.equal(await voice.check(), 'sent');
  f.advance(10);
  f.setRecent([0.7, 0.6, 0.5, 5]);
  assert.equal(await voice.check(), 'idle');
  assert.deepEqual(f.spoken, [lowText, lowText]);
});

test('predicts under an hour above 1 kWh and merges the daily conditions when both match', async () => {
  const f = fixture();
  const voice = f.voice();
  f.setRecent([2.1, 1.8, 1.5, 1.2]);
  assert.equal(await voice.check(), 'sent');
  assert.match(f.spoken[0], /还能用 40 分钟/);
  f.advance(10);
  f.setRecent([1.7, 1.4, 1.1, 0.8]);
  assert.equal(await voice.check(), 'sent');
  assert.equal(f.spoken.length, 2);
  assert.match(f.spoken[1], /还能用 27 分钟/);
});

test('ignores stale, missing and zero readings; avoids prediction on a recharge or an implausible jump', async () => {
  const f = fixture();
  const voice = f.voice();
  assert.equal(await voice.check(), 'idle');
  f.setBalance(0.3, 21);
  assert.equal(await voice.check(), 'idle');
  f.setBalance(0);
  assert.equal(await voice.check(), 'idle');
  f.setRecent([5.5, 5.4, 1.6, 1.2]);
  assert.equal(await voice.check(), 'idle');
  f.setRecent([1.4, 1.5, 1.2, 0.8]);
  assert.equal(await voice.check(), 'sent');
  assert.deepEqual(f.spoken, [lowText]);
});

test('shares locks across instances and preserves the cooldown across a restart', async () => {
  const f = fixture();
  f.setBalance(0.7);
  const results = await Promise.all([f.voice().check(), f.voice().check()]);
  assert.equal(results.filter(result => result === 'sent').length, 1);
  assert.equal(await f.voice().check(), 'idle');
  f.advance(10);
  assert.equal(await f.voice().check(), 'sent');
  assert.deepEqual(f.spoken, [lowText, lowText]);
});

test('retries at most three times, persists backoff and records sending only on acknowledgement', async () => {
  const f = fixture();
  f.setBalance(0.5);
  let attempts = 0;
  assert.equal(await f.voice(async () => { attempts++; return false; }).check(), 'failed');
  assert.equal(attempts, 3);
  assert.equal((await f.store.read()).last_sent_at, null);
  assert.equal(await f.voice().check(), 'idle');
  f.advance(10);
  assert.equal(await f.voice(async () => ++attempts === 5).check(), 'sent');
  assert.equal(attempts, 5);
  assert.deepEqual((await f.store.read()).last_sent_at, f.now());
});

test('rechecks the meter before each retry and stops if a recharge clears the alert', async () => {
  const f = fixture();
  f.setBalance(0.7);
  const speak = test.mock.fn(async () => {
    f.setBalance(5);
    return false;
  });
  assert.equal(await f.voice(speak).check(), 'idle');
  assert.equal(speak.mock.callCount(), 1);
  assert.equal((await f.store.read()).last_sent_at, null);
});

test('uses comparable nights to warn about running out before dawn more than one hour away', async () => {
  const f = fixture(BEDTIME);
  const night = schedule.currentNight(f.now());
  f.setHistorical(nightReadings(schedule.comparableNights(night).slice(0, 4), 3.4));
  // 2.0 kWh used at about 0.6 kW lasts over three hours, but the historical night needs 3.4 kWh.
  f.setRecent([2.30, 2.20, 2.10, 2.0]);
  assert.equal(await f.voice().check(), 'sent');
  f.advance(2);
  assert.equal(await f.voice().check(), 'idle');
  f.advance(10);
  assert.equal(await f.voice().check(), 'idle');
  assert.deepEqual(f.spoken, [bedtimeText]);
  assert.equal((await f.store.read()).voice_bedtime_key, '2026-12-11');
  assert.equal((await f.store.read()).last_sent_at, null);
});

test('uses one playback and updates both states when the daily and bedtime alerts coincide', async () => {
  const f = fixture(BEDTIME);
  f.setHistorical(nightReadings(schedule.comparableNights(schedule.currentNight(f.now())).slice(0, 3), 3));
  f.setRecent([2.1, 1.8, 1.5, 1.2]);
  assert.equal(await f.voice().check(), 'sent');
  const state = await f.store.read();
  assert.deepEqual(state.last_sent_at, f.now());
  assert.equal(state.voice_bedtime_key, '2026-12-11');
  assert.equal(f.spoken.length, 1);
  assert.match(f.spoken[0], /还能用 40 分钟/);
});

test('skips bedtime prediction with coarse history or insufficient comparable nights', async () => {
  const f = fixture(BEDTIME);
  const nights = schedule.comparableNights(schedule.currentNight(f.now())).slice(0, 3);
  const coarse = nights.flatMap(night => [reading(night.start, 8), reading(night.end, 3)]);
  assert.equal(estimateNightUsage(coarse, nights, 12), null);
  f.setHistorical(nightReadings(nights.slice(0, 2), 4));
  f.setRecent([2.1, 2.0, 1.9, 1.8]);
  assert.equal(await f.voice().check(), 'idle');
  f.setBalance(0.6);
  assert.equal(await f.voice().check(), 'sent');
  assert.deepEqual(f.spoken, [lowText]);
});

test('supports configured local times across midnight and uses the bedtime date as the night key', () => {
  const custom = createNightSchedule('America/New_York', '23:58', '06:45');
  const now = new Date('2026-12-12T05:03:00Z');
  const night = custom.currentNight(now);
  assert.equal(night.key, '2026-12-11');
  assert.equal(new Date(night.start).toISOString(), '2026-12-12T04:58:00.000Z');
  assert.equal(new Date(night.end).toISOString(), '2026-12-12T11:45:00.000Z');
  assert.equal(custom.currentNight(new Date('2026-12-12T05:08:00Z')), null);
  assert.equal(createVoiceEnergyReminder({}), null);
});

test('uses the Miot text action and requires explicit success from the speaker', async () => {
  const token = randomUUID();
  const statuses = [null, { code: -1 }, { code: 0 }];
  const speak = createXiaoaiSpeaker({
    url: 'http://homeassistant.local:8123', token, entityId: 'media_player.test_speaker',
    fetchImpl: async (endpoint, options) => {
      assert.equal(endpoint.pathname, '/api/services/xiaomi_miot/intelligent_speaker');
      assert.equal(endpoint.searchParams.has('return_response'), true);
      assert.ok(options.headers.Authorization === `Bearer ${token}`);
      assert.equal(options.redirect, 'error');
      assert.deepEqual(JSON.parse(options.body), {
        entity_id: 'media_player.test_speaker', text: lowText, execute: false
      });
      return Response.json({ service_response: statuses.shift() });
    }
  });
  assert.equal(await speak(lowText), false);
  assert.equal(await speak(lowText), false);
  assert.equal(await speak(lowText), true);
});
