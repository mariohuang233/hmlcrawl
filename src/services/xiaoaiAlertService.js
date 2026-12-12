const { randomUUID, createHash } = require('crypto');
const cron = require('node-cron');
const AlertState = require('../models/AlertState');
const Usage = require('../models/Usage');
const dataEvents = require('./dataEvents');
const logger = require('../utils/logger');
const { getConfig, evaluate, validReading, bedtimeWindow, MINUTE } = require('./xiaoaiAlertPolicy');
const { createSpeaker } = require('./xiaoaiCloudSpeaker');

const LEASE_MS = 120000;

class MongoVoiceState {
  async acquire(id, now, token) {
    try {
      await AlertState.updateOne({ _id: id }, { $setOnInsert: { last_sent_at: null, locked_until: null } }, { upsert: true });
    } catch (error) {
      if (error.code !== 11000) throw error; // Concurrent first initialization.
    }
    return AlertState.findOneAndUpdate({
      _id: id,
      $and: [
        { $or: [{ locked_until: null }, { locked_until: { $lte: now } }] },
        { $or: [{ retry_after: null }, { retry_after: { $lte: now } }] }
      ]
    }, { $set: { lock_token: token, locked_until: new Date(+now + LEASE_MS) } }, { new: true }).lean();
  }

  async renew(id, token, now) {
    const result = await AlertState.updateOne({ _id: id, lock_token: token, locked_until: { $gt: now } }, {
      $set: { locked_until: new Date(+now + LEASE_MS) }
    });
    return result.matchedCount === 1;
  }

  async save(id, token, fields) {
    const result = await AlertState.updateOne({ _id: id, lock_token: token }, { $set: fields });
    if (result.matchedCount !== 1) throw new Error('小爱提醒发送锁已失效');
  }

  async release(id, token) {
    await AlertState.updateOne({ _id: id, lock_token: token }, { $set: { locked_until: null, lock_token: null } });
  }
}

async function loadReadings(config, now) {
  // Always read the newest row, including an invalid/offline row. Do not silently
  // fall back to an older positive balance when the current observation is bad.
  const latest = await Usage.findOne({ meter_id: config.meterId }).sort({ collected_at: -1 }).lean();
  if (!validReading(latest, config, now)) return { latest, readings: [] };
  const historyMinutes = bedtimeWindow(now, config) ? (config.historyDays + 1) * 24 * 60 : config.recentMinutes;
  const start = new Date(Math.min(+now, +new Date(latest.collected_at)) - historyMinutes * MINUTE);
  const readings = await Usage.getUsageInRange(config.meterId, start, new Date(Math.max(+now, +new Date(latest.collected_at))));
  return { latest, readings };
}

class XiaoaiAlertService {
  constructor(options = {}) {
    this.config = options.config;
    this.store = options.store || new MongoVoiceState();
    this.load = options.load || loadReadings;
    this.speaker = options.speaker;
    this.clock = options.clock || (() => new Date());
    this.sleep = options.sleep || (ms => new Promise(resolve => setTimeout(resolve, ms)));
    this.task = null;
    this.running = false;
    this.lastCheckAt = null;
    this.lastStatus = null;
    this.onReading = event => {
      if (!event?.meterId || event.meterId === (this.config || getConfig()).meterId) this.runCheck();
    };
  }

  runCheck() {
    return this.check().then(result => {
      this.lastCheckAt = this.clock();
      this.lastStatus = result.status;
    }).catch(error => {
      this.lastStatus = 'error';
      logger.warn(`小爱语音提醒检查失败：${error.message}`);
    });
  }

  async check() {
    const config = this.config || getConfig();
    if (!config.enabled) return { status: 'disabled' };
    if (this.running) return { status: 'busy' };
    this.running = true;
    const id = `xiaoai:${config.meterId}:${createHash('sha256').update(config.target || '').digest('hex').slice(0, 16)}`;
    const token = randomUUID();
    let acquired = false;
    let accepted = false;
    let persisted = false;
    try {
      const speaker = this.speaker || createSpeaker(config);
      const state = await this.store.acquire(id, this.clock(), token);
      if (!state) return { status: 'cooldown_or_locked' };
      acquired = true;
      for (let attempt = 1; attempt <= config.attempts; attempt++) {
        // Reload and recompute before EVERY attempt, including retries after a
        // recharge. An event payload or previously queued utterance is not used.
        const input = await this.load(config, this.clock());
        const now = this.clock();
        const decision = evaluate({ ...input, now, config });
        if (!decision.valid) return { status: 'invalid_or_stale' };
        const dailyDue = decision.daily && (!state.last_sent_at || now - new Date(state.last_sent_at) >= config.cooldownMs);
        const bedtimeDue = decision.bedtime && state.bedtime_date !== decision.nightKey;
        if (!dailyDue && !bedtimeDue) return { status: decision.daily ? 'cooldown' : 'clear' };
        if (!await this.store.renew(id, token, now)) return { status: 'lease_lost' };
        const text = decision.daily ? decision.dailyText : decision.bedtimeText;
        try {
          const result = await speaker.send(text);
          if (result?.accepted !== true) throw new Error('音箱接口未确认接收');
          accepted = true;
        } catch (error) {
          if (attempt < config.attempts) {
            await this.sleep(config.retryDelayMs * attempt);
            continue;
          }
          await this.store.save(id, token, {
            last_error: error.message, retry_after: new Date(+this.clock() + MINUTE)
          });
          return { status: 'failed', attempts: attempt };
        }
        const sentAt = this.clock();
        // Both states are written atomically after acknowledgement. Keep these
        // writes OUTSIDE the retry block: a DB failure must not resend a speech.
        await this.store.save(id, token, {
          ...(decision.daily ? { last_sent_at: sentAt } : {}),
          ...(bedtimeDue ? { bedtime_date: decision.nightKey, bedtime_sent_at: sentAt } : {}),
          last_value: input.latest.remaining_kwh, last_error: null, retry_after: null
        });
        persisted = true;
        logger.info(`小爱语音提醒已接收：daily=${decision.daily}, bedtime=${bedtimeDue}`);
        return { status: 'sent', daily: decision.daily, bedtime: bedtimeDue, text, attempts: attempt };
      }
    } finally {
      // On a post-acceptance DB error leave the lease in place until expiry,
      // reducing duplicates during transient DB outages.
      this.running = false;
      if (acquired && (!accepted || persisted)) await this.store.release(id, token);
    }
  }

  start() {
    if (this.task) return;
    if (!this.config && process.env.XIAOAI_ALERT_ENABLED !== 'true') return;
    const config = this.config || getConfig();
    if (!config.enabled) return;
    this.speaker = this.speaker || createSpeaker(config);
    dataEvents.on('reading:stored', this.onReading);
    // Poll also sees readings written by other processes (Railway/mobile), and
    // checks 22:30 independently of the ten-minute collection schedule.
    this.task = cron.schedule('* * * * *', () => this.runCheck(), { timezone: config.timezone });
    this.runCheck();
    logger.info(`小爱语音提醒已启动，家庭时区 ${config.timezone}，睡前 ${config.bedtime} / 起床 ${config.wakeTime}`);
  }

  stop() {
    this.task?.stop();
    this.task = null;
    dataEvents.off('reading:stored', this.onReading);
  }
}

module.exports = new XiaoaiAlertService();
module.exports.XiaoaiAlertService = XiaoaiAlertService;
module.exports.MongoVoiceState = MongoVoiceState;
module.exports.loadReadings = loadReadings;
