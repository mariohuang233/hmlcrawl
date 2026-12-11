const { randomUUID } = require('node:crypto');
const { setTimeout: sleep } = require('node:timers/promises');
const AlertState = require('../models/AlertState');
const Usage = require('../models/Usage');
const { getConfig: getBatteryPolicy, isFreshReading } = require('./batteryAlertPolicy');
const {
  MINUTE, RECENT_MINUTES, NIGHT_BOUNDARY_MINUTES, createNightSchedule, validBalance, estimateMinutes, estimateNightUsage
} = require('./voiceEnergyForecast');
const { createXiaoaiSpeaker } = require('./xiaoaiSpeaker');
const { createMicoSpeaker, micoSessionFile } = require('./xiaoaiMicoSpeaker');
const dataEvents = require('./dataEvents');
const logger = require('../utils/logger');

const REPEAT_MS = 10 * MINUTE;
const POLL_MS = 15_000;
const MAX_ATTEMPTS = 3;
const LOW_TEXT = '家里还剩不到一度电，记得充值。';
const BEDTIME_TEXT = '按最近几晚的用电情况，家里的电量可能撑不到明早，睡前记得充值。';

function createVoiceAlertStore(model, meterId) {
  const _id = `xiaoai-energy:${meterId}`;
  return {
    read: () => model.findById(_id).lean(),
    async claim(now) {
      try {
        await model.updateOne({ _id }, { $setOnInsert: { last_sent_at: null } }, { upsert: true });
      } catch (error) {
        if (error.code !== 11000) throw error;
      }
      return model.findOneAndUpdate(
        { _id, $or: [{ locked_until: null }, { locked_until: { $lte: now } }] },
        { $set: { voice_lock_token: randomUUID(), locked_until: new Date(+now + REPEAT_MS) } },
        { new: true }
      ).lean();
    },
    async finish(lease, now, { daily = false, nightKey, failed = false } = {}) {
      const result = await model.updateOne(
        { _id, voice_lock_token: lease.voice_lock_token },
        { $set: {
          voice_lock_token: null,
          locked_until: null,
          voice_retry_after: failed ? new Date(+now + REPEAT_MS) : null,
          last_error: failed ? '小爱音箱未确认接收' : null,
          ...(daily ? { last_sent_at: now } : {}),
          ...(nightKey ? { voice_bedtime_key: nightKey } : {})
        } }
      );
      if (result.matchedCount !== 1) throw new Error('小爱播报状态锁已失效');
    }
  };
}

class VoiceEnergyReminder {
  constructor({
    meterId, schedule, maxKw, maxAgeMinutes, speak,
    usage = Usage, store = createVoiceAlertStore(AlertState, meterId),
    now = () => new Date(), wait = sleep
  }) {
    Object.assign(this, { meterId, schedule, maxKw, maxAgeMinutes, speak, usage, store, now, wait });
    this.running = false;
    this.timer = null;
    this.nightEstimate = null;
  }

  async expectedNightUsage(night) {
    if (this.nightEstimate?.key !== night.key) {
      const nights = this.schedule.comparableNights(night);
      if (nights.length < 3) return null;
      const padding = NIGHT_BOUNDARY_MINUTES * MINUTE;
      const readings = await this.usage.getUsageInRange(this.meterId,
        new Date(nights.at(-1).start - padding), new Date(nights[0].end + padding));
      this.nightEstimate = { key: night.key, kwh: estimateNightUsage(readings, nights, this.maxKw) };
    }
    return this.nightEstimate.kwh;
  }

  async notification(state, now) {
    if (state?.voice_retry_after > now) return null;
    const night = this.schedule.currentNight(now);
    const bedtimeDue = night && state?.voice_bedtime_key !== night.key;
    const dailyDue = !state?.last_sent_at || now - state.last_sent_at >= REPEAT_MS;
    if (!dailyDue && !bedtimeDue) return null;

    const readings = await this.usage.getUsageInRange(
      this.meterId, new Date(+now - RECENT_MINUTES * MINUTE), now);
    const latest = readings.at(-1);
    if (!latest || !validBalance(latest.remaining_kwh) || !isFreshReading(latest.collected_at, this.maxAgeMinutes, now)) {
      return null;
    }

    const minutes = estimateMinutes(readings, this.maxKw, this.maxAgeMinutes);
    const nearlyDepleted = minutes !== null && minutes < 60;
    const daily = nearlyDepleted || latest.remaining_kwh < 1;
    const nightKwh = bedtimeDue ? await this.expectedNightUsage(night) : null;
    const nightKey = nightKwh !== null && latest.remaining_kwh < nightKwh ? night.key : undefined;
    if (!(daily && dailyDue) && !nightKey) return null;

    const text = nearlyDepleted
      ? `按最近的用电速度，家里的电量预计还能用 ${Math.max(1, Math.min(59, Math.round(minutes)))} 分钟，记得充值。`
      : nightKey ? BEDTIME_TEXT : LOW_TEXT;
    return { text, daily, nightKey };
  }

  async check() {
    if (this.running) return 'busy';
    this.running = true;
    try {
      const now = this.now();
      const state = await this.store.read();
      if (state?.locked_until > now || !await this.notification(state, now)) return 'idle';
      const lease = await this.store.claim(this.now());
      if (!lease) return 'busy';

      let accepted = false;
      let failed = false;
      try {
        for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
          const notification = await this.notification(lease, this.now());
          if (!notification) return 'idle';
          accepted = await this.speak(notification.text);
          if (accepted) {
            await this.store.finish(lease, this.now(), notification);
            return 'sent';
          }
          if (attempt < MAX_ATTEMPTS) await this.wait(1000 * attempt);
        }
        failed = true;
        return 'failed';
      } finally {
        // If the device accepted but MongoDB could not record it, leave the lease to expire.
        if (!accepted) await this.store.finish(lease, this.now(), { failed });
      }
    } finally {
      this.running = false;
    }
  }

  onReading = ({ meterId }) => {
    if (meterId === this.meterId) this.runCheck();
  };

  runCheck() {
    this.check().then(status => {
      if (status === 'sent') logger.info('小爱低电量播报已确认接收');
      if (status === 'failed') logger.warn('小爱低电量播报重试结束，音箱未确认接收');
    }).catch(() => logger.warn('小爱低电量检查或状态保存失败'));
  }

  start() {
    if (this.timer) return;
    this.timer = setInterval(() => this.runCheck(), POLL_MS);
    dataEvents.on('reading:stored', this.onReading);
    logger.info('小爱低电量监听已启动');
    this.runCheck();
  }

  stop() {
    clearInterval(this.timer);
    this.timer = null;
    dataEvents.off('reading:stored', this.onReading);
  }
}

function createVoiceEnergyReminder(env = process.env) {
  if (env.XIAOAI_VOICE_ENABLED !== 'true') return null;
  if (!env.METER_ID) throw new Error('启用小爱播报需要设置 METER_ID');
  const maxKw = Number(env.XIAOAI_MAX_TRUSTED_KW ?? 12);
  if (!Number.isFinite(maxKw) || maxKw <= 0) throw new Error('XIAOAI_MAX_TRUSTED_KW 必须是正数');
  const provider = env.XIAOAI_VOICE_PROVIDER || 'home-assistant';
  if (provider !== 'home-assistant' && provider !== 'mico') throw new Error('XIAOAI_VOICE_PROVIDER 必须是 home-assistant 或 mico');
  const speak = provider === 'mico'
    ? createMicoSpeaker({ file: micoSessionFile(env) })
    : createXiaoaiSpeaker({
      url: env.XIAOAI_HA_URL, token: env.XIAOAI_HA_TOKEN, entityId: env.XIAOAI_SPEAKER_ENTITY
    });

  return new VoiceEnergyReminder({
    meterId: env.METER_ID,
    schedule: createNightSchedule(env.XIAOAI_TIME_ZONE || 'Asia/Shanghai',
      env.XIAOAI_BEDTIME || '22:30', env.XIAOAI_WAKE_TIME || '07:00'),
    maxKw,
    maxAgeMinutes: getBatteryPolicy().maxDataAgeMinutes,
    speak
  });
}

module.exports = { VoiceEnergyReminder, createVoiceEnergyReminder, createVoiceAlertStore };
