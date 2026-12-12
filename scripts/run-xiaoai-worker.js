require('dotenv').config({ path: process.env.LOCAL_ENV_PATH || '.env.local' });
const mongoose = require('mongoose');
const logger = require('../src/utils/logger');
const alerts = require('../src/services/xiaoaiAlertService');
const { getConfig } = require('../src/services/xiaoaiAlertPolicy');
const { createSpeaker } = require('../src/services/xiaoaiCloudSpeaker');

let stopping = false;
let retry = null;

async function connect() {
  if (stopping) return;
  try {
    await mongoose.connect(process.env.MONGO_URI, {
      family: 4, serverSelectionTimeoutMS: 15000, connectTimeoutMS: 8000, maxPoolSize: 3
    });
    if (!stopping) alerts.start();
  } catch (error) {
    logger.warn(`小爱常驻进程连接失败，十秒后重试：${error.message}`);
    if (!stopping) retry = setTimeout(connect, 10000);
  }
}

async function stop() {
  if (stopping) return;
  stopping = true;
  clearTimeout(retry);
  alerts.stop();
  const deadline = Date.now() + 45000;
  while (alerts.running && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 250));
  await mongoose.disconnect();
}

try {
  const config = getConfig();
  if (!config.enabled || !process.env.MONGO_URI) throw new Error('请配置 MONGO_URI 并开启 XIAOAI_ALERT_ENABLED');
  createSpeaker(config); // Validate configuration before entering the reconnect loop.
  mongoose.connection.on('disconnected', () => alerts.stop());
  mongoose.connection.on('reconnected', () => { if (!stopping) alerts.start(); });
  mongoose.connection.on('error', error => logger.warn(`小爱进程数据库连接异常：${error.message}`));
  process.on('SIGINT', () => stop().catch(error => logger.error(error.message)));
  process.on('SIGTERM', () => stop().catch(error => logger.error(error.message)));
  connect();
} catch (error) {
  logger.error(error.message);
  process.exitCode = 1;
}
