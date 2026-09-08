const cron = require('node-cron');
const Usage = require('../models/Usage');
const CrawlerLog = require('../models/CrawlerLog');
const CrawlerHeartbeat = require('../models/CrawlerHeartbeat');
const { sendServerChan } = require('../utils/alerter');
const logger = require('../utils/logger');

function positiveNumber(value, fallback) {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

function formatBeijing(date) {
  return new Date(date).toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai', hour12: false });
}

function diagnoseStaleSource(heartbeat, now = new Date()) {
  if (!heartbeat?.last_heartbeat_at) return '未收到移动端心跳，采集程序可能没有运行';
  const heartbeatAgeMinutes = (now.getTime() - new Date(heartbeat.last_heartbeat_at).getTime()) / 60000;
  if (heartbeatAgeMinutes > 10) return `移动端心跳已中断 ${Math.round(heartbeatAgeMinutes)} 分钟，采集进程可能被停止或冻结`;
  if (heartbeat.status === 'fetch_failed') return `移动端仍在运行，但读取电表网站失败：${heartbeat.detail || '未提供原因'}`;
  if (heartbeat.status === 'upload_failed') return `移动端仍在运行，但上传 Railway 失败：${heartbeat.detail || '未提供原因'}`;
  return '移动端仍有心跳，但没有产生新的有效电量读数';
}

class DataFreshnessMonitor {
  constructor() {
    this.task = null;
    this.running = false;
  }

  async check(now = new Date()) {
    if (this.running) return { status: 'busy' };
    this.running = true;
    try {
      const meterId = process.env.METER_ID || '18100071580';
      const staleAfterMinutes = positiveNumber(process.env.DATA_STALE_ALERT_MINUTES, 30);
      const [latest, heartbeat, lastStaleAlert, lastRecovery] = await Promise.all([
        Usage.findOne({ meter_id: meterId }).sort({ collected_at: -1 }).lean(),
        CrawlerHeartbeat.findOne({}).sort({ last_heartbeat_at: -1 }).lean(),
        CrawlerLog.findOne({ action: 'data_stale_alert', source: 'freshness-monitor' }).sort({ timestamp: -1 }).lean(),
        CrawlerLog.findOne({ action: 'data_recovered', source: 'freshness-monitor' }).sort({ timestamp: -1 }).lean()
      ]);
      if (!latest) return { status: 'empty' };
      const ageMinutes = (now.getTime() - new Date(latest.collected_at).getTime()) / 60000;
      if (ageMinutes > staleAfterMinutes) {
        if (lastStaleAlert && new Date(lastStaleAlert.timestamp) > new Date(latest.collected_at)) {
          return { status: 'stale', alerted: false, ageMinutes };
        }
        const diagnosis = diagnoseStaleSource(heartbeat, now);
        const message = [
          `全屋电量已经 ${Math.round(ageMinutes)} 分钟没有更新。`,
          `最后采集：${formatBeijing(latest.collected_at)}，余额 ${latest.remaining_kwh} kWh。`,
          `初步判断：${diagnosis}。`,
          '',
          '网页将把这段时间标记为数据不完整，不会把断档用电全部计入恢复当天。'
        ].join('\n');
        const sent = await sendServerChan('⚠️ 全屋电量采集中断', message);
        if (sent) {
          await CrawlerLog.addLog({
            level: 'warn', action: 'data_stale_alert', message: diagnosis,
            data: { meter_id: meterId, latest_collected_at: latest.collected_at, age_minutes: Math.round(ageMinutes) },
            source: 'freshness-monitor'
          });
        }
        return { status: 'stale', alerted: sent, ageMinutes };
      }
      const recoveryPending = lastStaleAlert
        && (!lastRecovery || new Date(lastRecovery.timestamp) < new Date(lastStaleAlert.timestamp))
        && new Date(latest.collected_at) > new Date(lastStaleAlert.timestamp);
      if (recoveryPending) {
        const sent = await sendServerChan(
          '✅ 全屋电量采集已恢复',
          `已在 ${formatBeijing(latest.collected_at)} 收到新的电量读数，当前余额 ${latest.remaining_kwh} kWh。断档区间会继续标记为数据不完整。`
        );
        if (sent) {
          await CrawlerLog.addLog({
            level: 'info', action: 'data_recovered', message: '全屋电量采集恢复',
            data: { meter_id: meterId, latest_collected_at: latest.collected_at }, source: 'freshness-monitor'
          });
        }
        return { status: 'recovered', alerted: sent, ageMinutes };
      }
      return { status: 'fresh', ageMinutes };
    } finally {
      this.running = false;
    }
  }

  start() {
    const schedule = process.env.DATA_FRESHNESS_CRON || '*/10 * * * *';
    if (!cron.validate(schedule)) throw new Error(`DATA_FRESHNESS_CRON 无效：${schedule}`);
    this.check().catch(error => logger.warn(`数据新鲜度首次检查失败：${error.message}`));
    this.task = cron.schedule(schedule, () => {
      this.check().catch(error => logger.warn(`数据新鲜度检查失败：${error.message}`));
    }, { timezone: 'Asia/Shanghai' });
    logger.info(`数据新鲜度监控已启动（${schedule}，超过 ${positiveNumber(process.env.DATA_STALE_ALERT_MINUTES, 30)} 分钟告警）`);
  }

  stop() {
    this.task?.stop();
    this.task = null;
  }
}

module.exports = new DataFreshnessMonitor();
module.exports.DataFreshnessMonitor = DataFreshnessMonitor;
module.exports.diagnoseStaleSource = diagnoseStaleSource;
