const express = require('express');
const mongoose = require('mongoose');
const cors = require('cors');
const helmet = require('helmet');
const morgan = require('morgan');
const path = require('path');
const compression = require('compression');
require('dotenv').config({ path: process.env.LOCAL_ENV_PATH || '.env.local' });

const logger = require('./src/utils/logger');
const crawler = require('./src/crawler/crawler');
const apiRoutes = require('./src/api/routes');
const { CHART_PATH } = require('./src/services/reportChart');
const dailyReport = require('./src/services/dailyReport');
const summaryReport = require('./src/services/summaryReport');
const xiaomiEnergySync = require('./src/services/xiaomiEnergySync');
const dataFreshnessMonitor = require('./src/services/dataFreshnessMonitor');
const xiaoaiAlertService = require('./src/services/xiaoaiAlertService');
// 云端环境检测
const IS_RAILWAY = !!process.env.RAILWAY_SERVICE_NAME || !!process.env.RAILWAY_STATIC_URL;
const IS_ZEABUR = !!process.env.ZEABUR_SERVICE_NAME || !!process.env.ZEABUR_DOMAIN;
const IS_RENDER = !!process.env.RENDER || process.env.RENDER === 'true';
const IS_VERCEL = !!process.env.VERCEL || process.env.VERCEL === '1';
const IS_CLOUD = IS_RAILWAY || IS_ZEABUR || IS_RENDER || IS_VERCEL;

// 云端始终启用爬虫，本地需要显式设置 ENABLE_CRAWLER=true
const ENABLE_CRAWLER = process.env.ENABLE_CRAWLER === undefined
  ? IS_CLOUD
  : process.env.ENABLE_CRAWLER === 'true';

const app = express();

const PORT = process.env.PORT || 3000;

app.use(helmet({
  contentSecurityPolicy: {
    directives: {
      defaultSrc: ["'self'"],
      scriptSrc: ["'self'", "'unsafe-inline'"],
      styleSrc: ["'self'", "'unsafe-inline'"],
      imgSrc: ["'self'", "data:", "http:", "https:"]
    }
  }
}));
app.use(compression());
app.use(cors({
  origin: true,
  methods: ['GET', 'POST', 'PUT', 'DELETE'],
  credentials: true
}));
app.use(morgan('combined', {
  skip: req => {
    const url = String(req.originalUrl || '');
    return url.startsWith('/assets/') || url === '/health' || url === '/ping' ||
      url.startsWith('/api/webhook/') || url.startsWith('/api/xiaomi/history-probe') || url.startsWith(CHART_PATH);
  },
  stream: { write: message => logger.info(message.trim()) }
}));
app.use(express.json({ limit: '1mb' }));
app.use(express.urlencoded({ extended: true, limit: '1mb' }));

app.get('/health', (req, res) => {
  const databaseReady = mongoose.connection.readyState === 1;
  res.status(databaseReady ? 200 : 503).json({
    status: databaseReady ? 'ok' : 'degraded',
    timestamp: new Date().toISOString(),
    uptime: process.uptime(),
    mongodb: mongoose.connection.readyState === 1 ? 'connected' : 'disconnected',
    crawler: ENABLE_CRAWLER ? 'enabled' : 'disabled',
    xiaoai: {
      enabled: process.env.XIAOAI_ALERT_ENABLED === 'true',
      provider: process.env.XIAOAI_PROVIDER || 'home-assistant',
      scheduler_running: Boolean(xiaoaiAlertService.task),
      last_check_at: xiaoaiAlertService.lastCheckAt,
      last_status: xiaoaiAlertService.lastStatus
    },
    environment: IS_RENDER ? 'render' : IS_RAILWAY ? 'railway' : IS_ZEABUR ? 'zeabur' : IS_VERCEL ? 'vercel' : 'local',
    node_version: process.version
  });
});

app.get('/ping', (req, res) => {
  res.status(200).send('pong');
});

app.use('/api', apiRoutes);

app.use(express.static(path.join(__dirname, 'frontend/build'), {
  maxAge: '1d',
  etag: true,
  lastModified: true,
  cacheControl: true,
  setHeaders: (res, filePath) => {
    if (filePath.includes(`${path.sep}assets${path.sep}`)) {
      res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
    } else if (filePath.endsWith('.html')) {
      res.setHeader('Cache-Control', 'no-cache');
    }
  }
}));

app.get('*', (req, res) => {
  const indexPath = path.join(__dirname, 'frontend/build', 'index.html');
  res.sendFile(indexPath, { headers: { 'Cache-Control': 'no-cache' } });
});

app.use((error, req, res, next) => {
  if (error.originalError) {
    logger.error('全局错误处理 - 原始错误:', error.originalError);
  } else {
    logger.error('全局错误处理 - 错误:', error);
  }
  
  const statusCode = error.statusCode || 500;
  const errorMessage = error.message || '服务器内部错误';
  const errorType = error.errorType || 'internal_error';
  
  res.status(statusCode).json({
    error: errorType,
    message: errorMessage,
    status: statusCode,
    timestamp: new Date().toISOString(),
    path: req.originalUrl,
    method: req.method,
    ...(process.env.NODE_ENV === 'development' && error.stack ? { stack: error.stack.split('\n') } : {})
  });
});

app.use((req, res) => {
  res.status(404).json({
    error: 'not_found',
    message: '请求的API端点不存在',
    status: 404,
    timestamp: new Date().toISOString(),
    path: req.originalUrl,
    method: req.method
  });
});

const MONGO_URI = process.env.MONGO_URI || 'mongodb://localhost:27017/electricity';

if (!MONGO_URI) {
  logger.error('错误: 未配置MONGO_URI环境变量');
  process.exit(1);
}

const mongooseOptions = {
  useNewUrlParser: true,
  useUnifiedTopology: true,
  serverSelectionTimeoutMS: 5000,
  socketTimeoutMS: 45000,
  connectTimeoutMS: 10000,
  heartbeatFrequencyMS: 10000,
  maxPoolSize: 20,
  minPoolSize: 1,
  waitQueueTimeoutMS: 15000
};

const server = app.listen(PORT, '0.0.0.0', () => {
  logger.info(`服务器已启动在端口 ${PORT}`);
  logger.info(`健康检查端点: http://localhost:${PORT}/health`);
  logger.info(`环境: ${process.env.NODE_ENV || 'development'}`);

  if (IS_CLOUD && ENABLE_CRAWLER) {
    const cloudName = IS_RENDER ? 'Render' : IS_RAILWAY ? 'Railway' : IS_ZEABUR ? 'Zeabur' : 'Vercel';
    logger.info(`==============================`);
    logger.info(`${cloudName} 云端保障爬虫已激活`);
    logger.info(`爬虫将按每10分钟一次的周期进行采集`);
    logger.info(`同时作为本地爬虫的备份保障`);
    logger.info(`==============================`);
  }
});

mongoose.connect(MONGO_URI, mongooseOptions)
.then(() => {
  logger.info('MongoDB连接成功');
  logger.info(`连接地址: ${MONGO_URI.replace(/\/\/.*@/, '//***@')}`);

  dailyReport.start();
  summaryReport.start();
  xiaomiEnergySync.start();
  dataFreshnessMonitor.start();
  try { xiaoaiAlertService.start(); } catch (error) { logger.warn(`小爱提醒未启动：${error.message}`); }
  logger.info('日报、周报、月报通知服务已启动');

  if (IS_CLOUD && ENABLE_CRAWLER) {
    const cloudName = IS_RENDER ? 'Render' : IS_RAILWAY ? 'Railway' : IS_ZEABUR ? 'Zeabur' : 'Vercel';
    logger.info(`${cloudName} 云端实例: 自动启动保障爬虫`);
    crawler.start();
    if (!IS_RENDER) {
      crawler.startCloudBackup?.();
    } else {
      logger.info('Render 环境: 使用 Cron Job 定时触发爬虫，跳过内置备份');
    }
  } else if (ENABLE_CRAWLER) {
    logger.info('ENABLE_CRAWLER=true，启动定时爬虫');
    crawler.start();
  } else {
    logger.info('ENABLE_CRAWLER=false，当前实例不自动启动爬虫');
  }
})
.catch((error) => {
  logger.error('MongoDB连接失败:', error.message);
  logger.error('请确保MongoDB正在运行并且连接字符串正确');
  logger.warn('服务器将继续运行，但数据功能将不可用');
});

mongoose.connection.on('error', (err) => {
  logger.error('MongoDB运行时错误:', err.message);
});

mongoose.connection.on('disconnected', () => {
  logger.warn('MongoDB连接已断开');
});

let isShuttingDown = false;
const gracefulShutdown = (signal) => {
  if (isShuttingDown) return;
  isShuttingDown = true;
  logger.info(`收到${signal}信号，正在关闭服务器...`);
  dailyReport.stop();
  summaryReport.stop();
  xiaomiEnergySync.stop();
  dataFreshnessMonitor.stop();
  xiaoaiAlertService.stop();
  
  server.close(async () => {
    logger.info('HTTP服务器已关闭');
    await mongoose.connection.close(false);
    logger.info('MongoDB连接已关闭');
    process.exit(0);
  });
  
  setTimeout(() => {
    logger.error('无法优雅关闭，强制退出');
    process.exit(1);
  }, 10000);
};

process.on('SIGTERM', () => gracefulShutdown('SIGTERM'));
process.on('SIGINT', () => gracefulShutdown('SIGINT'));

module.exports = app;
