/**
 * 监控告警系统 - Server酱微信推送
 *
 * 环境变量配置:
 *   SERVER_CHAN_KEY       - Server酱SendKey（微信推送）
 *   SERVER_CHAN_EXTRA_KEY - 低余额告警和用电日报的第二个 SendKey（可选）
 *   ALERT_LEVEL           - 告警级别: error | warn | info (默认: warn)
 *
 * 使用:
 *   const alerter = require('./utils/alerter');
 *   await alerter.alert('error', '爬虫连续5次失败');
 *   await alerter.alertLowBattery(0.95, 1);
 */

const https = require('https');
const { crawlerLogger } = require('./logger');

const CONFIG = {
  alertLevel: process.env.ALERT_LEVEL || 'warn',
  hostname: require('os').hostname(),
  cooldownMs: 5 * 60 * 1000
};

const LEVELS = { error: 0, warn: 1, info: 2 };
const THROTTLE = new Map();

function shouldAlert(level) {
  const levelNum = LEVELS[level] ?? 1;
  const configLevelNum = LEVELS[CONFIG.alertLevel] ?? 1;
  return levelNum <= configLevelNum;
}

function isThrottled(key) {
  const last = THROTTLE.get(key);
  if (last && Date.now() - last < CONFIG.cooldownMs) {
    return true;
  }
  THROTTLE.set(key, Date.now());
  return false;
}

function getServerChanKey(recipient) {
  return (recipient === 'extra' ? process.env.SERVER_CHAN_EXTRA_KEY : process.env.SERVER_CHAN_KEY)?.trim();
}

function getServerChanRecipients() {
  const extraKey = getServerChanKey('extra');
  return extraKey && extraKey !== getServerChanKey('primary') ? ['primary', 'extra'] : ['primary'];
}

function sendServerChan(title, message, retryCount) {
  return sendServerChanToRecipient('primary', title, message, retryCount);
}

async function sendServerChanToRecipient(recipient, title, message, retryCount = 2) {
  const key = getServerChanKey(recipient);
  if (!key) {
    crawlerLogger.warn(`Server酱推送被跳过（${recipient}），未配置对应的 SendKey`);
    return false;
  }

  const desp = formatServerChanDesp(message);
  const short = message.substring(0, 64).replace(/\n/g, ' ');

  const body = JSON.stringify({
    title: title.substring(0, 32),
    desp: desp,
    short: short,
    noip: 1
  });

  const options = {
    hostname: 'sctapi.ftqq.com',
    port: 443,
    path: `/${encodeURIComponent(key)}.send`,
    method: 'POST',
    headers: {
      'Content-Type': 'application/json;charset=utf-8',
      'Content-Length': Buffer.byteLength(body)
    },
    timeout: 10000
  };

  for (let attempt = 1; attempt <= retryCount; attempt++) {
    const sent = await new Promise((resolve) => {
      const req = https.request(options, (res) => {
        let data = '';
        res.on('data', chunk => data += chunk);
        res.on('error', () => resolve(false));
        res.on('end', () => {
          try {
            const result = JSON.parse(data);
            const success = result?.code === 0 || result?.errno === 0;
            if (!success) crawlerLogger.warn(`Server酱拒绝推送（${recipient}，HTTP ${res.statusCode}）`);
            resolve(success);
          } catch {
            crawlerLogger.warn(`Server酱响应解析失败（${recipient}，HTTP ${res.statusCode}）`);
            resolve(res.statusCode === 200);
          }
        });
      });
      req.on('error', () => {
        crawlerLogger.warn(`Server酱请求失败（${recipient}）`);
        resolve(false);
      });
      req.on('timeout', () => {
        crawlerLogger.warn(`Server酱请求超时（${recipient}）`);
        resolve(false);
        req.destroy();
      });
      req.end(body);
    }).catch(() => {
      crawlerLogger.warn(`Server酱无法发起请求（${recipient}）`);
      return false;
    });

    if (sent) {
      crawlerLogger.info(`Server酱推送成功（${recipient}）`);
      return true;
    }

    if (attempt < retryCount) {
      const delay = 2000 * attempt;
      crawlerLogger.info(`Server酱推送重试（${recipient}），等待 ${delay}ms`);
      await new Promise(resolve => setTimeout(resolve, delay));
    }
  }

  crawlerLogger.error(`Server酱推送失败（${recipient}），已达最大重试次数 ${retryCount}`);
  return false;
}

function formatServerChanDesp(message) {
  return message
    .replace(/\n/g, '\n\n')
    .replace(/└ /g, '- ')
    .replace(/\[(\w+)\]/g, '**$1**')
    .substring(0, 32768);
}

function formatAlert(level, message, details = {}) {
  const emoji = { error: '🚨', warn: '⚠️', info: 'ℹ️' };
  const ts = new Date().toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai' });
  let text = `${emoji[level] || '📢'} [${level.toUpperCase()}] 电量监控告警\n`;
  text += `└ 主机: ${CONFIG.hostname}\n`;
  text += `└ 时间: ${ts}\n`;
  text += `└ 消息: ${message}\n`;

  if (details.remaining_kwh !== undefined) {
    text += `└ 电量: ${details.remaining_kwh} kWh\n`;
  }
  if (details.threshold !== undefined) {
    text += `└ 阈值: ${details.threshold} kWh\n`;
  }
  if (details.source) {
    text += `└ 来源: ${details.source}\n`;
  }
  if (details.meter_id) {
    text += `└ 电表: ${details.meter_id}\n`;
  }
  if (details.collected_at) {
    const collectedAt = new Date(details.collected_at);
    if (!Number.isNaN(collectedAt.getTime())) {
      text += `└ 采集: ${collectedAt.toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai' })}\n`;
    }
  }
  if (details.uptime !== undefined) {
    text += `└ 运行: ${Math.round(details.uptime / 3600)}小时\n`;
  }
  if (details.duration !== undefined) {
    text += `└ 耗时: ${details.duration}ms\n`;
  }
  if (details.error) {
    text += `└ 错误: ${details.error}\n`;
  }
  if (details.stack) {
    text += `\n${details.stack.substring(0, 500)}`;
  }

  return text;
}

async function alert(level, message, details = {}, recipient = 'primary') {
  if (!shouldAlert(level)) return false;

  const throttleKey = details.throttleKey || `${level}:${message}`;
  if (isThrottled(recipient === 'extra' ? `${throttleKey}:extra` : throttleKey)) {
    return false;
  }

  crawlerLogger.info(`[ALERT:${level}] ${message}`);

  const text = details.preformatted ? message : formatAlert(level, message, details);
  const title = details.title ||
    `${level.toUpperCase()} - ${message.substring(0, 30)}${message.length > 30 ? '...' : ''}`;
  
  const sent = await sendServerChanToRecipient(recipient, title, text);
  
  if (sent) {
    crawlerLogger.info(`Server酱告警已发送`);
  } else {
    crawlerLogger.warn(`Server酱告警发送失败`);
  }

  return sent;
}

async function alertCrawlSuccess(stats) {
  return alert('info', '爬取成功', stats);
}

async function alertCrawlFailed(stats) {
  return alert('error', '爬取失败，已达最大重试次数', stats);
}

async function alertMemoryHigh(memMB) {
  return alert('warn', `内存使用过高: ${memMB}MB`, { uptime: process.uptime() });
}

function formatKwh(value) {
  const numericValue = Number(value);
  return Number.isFinite(numericValue)
    ? numericValue.toFixed(2).replace(/\.?0+$/, '')
    : String(value);
}

function buildLowBatteryNotification(remainingKwh, threshold = 1, details = {}) {
  const remainingText = formatKwh(remainingKwh);
  const thresholdText = formatKwh(threshold);
  const meterId = details.meter_id || process.env.METER_ID || '18100071580';
  const rechargeUrl = `https://www.wap.cnyiot.com/nat/pay.aspx?mid=${encodeURIComponent(meterId)}`;
  const sourceLabels = {
    'mobile-crawler': '移动端爬虫',
    'local-crawler': '本地爬虫',
    'cloud-crawler': '云端爬虫'
  };

  const lines = [
    `🔋 当前余额：${remainingText} 度`,
    `⚠️ 已低于 ${thresholdText} 度提醒线`
  ];

  if (details.collected_at) {
    const collectedAt = new Date(details.collected_at);
    if (!Number.isNaN(collectedAt.getTime())) {
      lines.push(`🕒 采集时间：${collectedAt.toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai' })}`);
    }
  }

  if (details.source) {
    lines.push(`📡 数据来源：${sourceLabels[details.source] || details.source}`);
  }

  lines.push(
    '',
    `👉 [立即充值](${rechargeUrl})`,
    '',
    '如已完成充值，无需重复操作；余额恢复后系统会自动停止低电提醒。'
  );

  return {
    title: `🔴 电量不足｜仅剩 ${remainingText} 度`,
    message: lines.join('\n'),
    rechargeUrl
  };
}

async function alertLowBattery(remainingKwh, threshold = 1, details = {}, recipient = 'primary') {
  const notification = buildLowBatteryNotification(remainingKwh, threshold, details);
  return alert('error', notification.message, {
    ...details,
    remaining_kwh: remainingKwh,
    threshold: threshold,
    title: notification.title,
    preformatted: true,
    throttleKey: `low-battery:${details.meter_id || process.env.METER_ID || 'default'}`
  }, recipient);
}

async function alertCrawlerRestarted() {
  return alert('warn', '爬虫进程已重启', { uptime: 0 });
}

async function alertMongoDisconnected() {
  return alert('error', 'MongoDB 连接断开', { uptime: process.uptime() });
}

function getConfig() {
  const configured = Boolean(getServerChanKey('primary'));
  return {
    configured,
    channels: configured ? ['serverchan'] : [],
    alertLevel: CONFIG.alertLevel,
    hostname: CONFIG.hostname
  };
}

module.exports = {
  alert,
  alertCrawlSuccess,
  alertCrawlFailed,
  alertMemoryHigh,
  alertLowBattery,
  alertCrawlerRestarted,
  alertMongoDisconnected,
  buildLowBatteryNotification,
  getConfig,
  sendServerChan,
  sendServerChanToRecipient,
  getServerChanRecipients
};
