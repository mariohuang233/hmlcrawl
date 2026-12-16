const Usage = require('../models/Usage');
const { crawlerLogger } = require('../utils/logger');
const {
  toBeijingTime,
  formatBeijingTime,
  getBeijingHour,
  getBeijingMinute
} = require('../utils/timezone');
const { sendServerChan } = require('../utils/alerter');
const {
  getPreviousDayRange,
  shiftRange,
  calculatePeriodSummary,
  validatePeriodSummary
} = require('./reportAnalytics');
const {
  ReportDataError,
  deliverReport
} = require('./reportNotificationService');
const { getDelivery } = require('./reportDeliveryService');
const { createReportChart, reportMessageWithChart } = require('./reportChart');
const { getDevicePeriodBreakdown } = require('./deviceEnergyAnalytics');
const xiaomiEnergySync = require('./xiaomiEnergySync');

const CONFIG = {
  reportHour: 0,
  reportMinute: 10,
  // 次日00:10汇总前一天；重启后在一小时内允许补发
  startupGraceMinutes: 60,
  // 备份检测间隔(分钟)：用 setInterval 兜底，防止 setTimeout 因容器重启而错过
  backupCheckMinutes: 5
};

let timer = null;
let backupInterval = null;
let sending = false; // 防止并发发送

function calculateSmartRemainingDuration(remainingKwh, dailyStats, hourlyPattern) {
  if (!remainingKwh || remainingKwh <= 0) {
    return { hours: null, days: null, text: '电量已耗尽', method: 'none', confidence: 0 };
  }

  const now = new Date();
  const currentHour = getBeijingHour(now);
  const currentMinute = getBeijingMinute(now);

  const validDailyStats = dailyStats.filter(d => d.usageKwh > 0);
  const hasDailyData = validDailyStats.length > 0;
  const hasHourlyData = hourlyPattern.some(h => h.avgKwh > 0);

  if (!hasDailyData && !hasHourlyData) {
    return { hours: null, days: null, text: '数据不足', method: 'none', confidence: 0 };
  }

  let baseDailyUsage = 0;
  let confidence = 0;

  if (hasDailyData) {
    const weights = validDailyStats.map((_, i) => i + 1);
    const totalWeight = weights.reduce((a, b) => a + b, 0);
    const weightedSum = validDailyStats.reduce((sum, stat, i) => sum + stat.usageKwh * weights[i], 0);
    baseDailyUsage = weightedSum / totalWeight;

    const stdDev = Math.sqrt(validDailyStats.reduce((sum, stat) => sum + Math.pow(stat.usageKwh - baseDailyUsage, 2), 0) / validDailyStats.length);
    const cv = stdDev / baseDailyUsage;

    confidence = Math.min(100, Math.round((1 - cv) * 100));
  } else {
    baseDailyUsage = hourlyPattern.reduce((sum, h) => sum + h.avgKwh, 0);
    confidence = hourlyPattern.filter(h => h.count > 0).length * 4;
  }

  confidence = Math.max(20, Math.min(95, confidence));

  let predictedUsage = 0;
  let hoursRemaining = 0;
  let currentDayUsage = 0;

  if (hasHourlyData) {
    for (let h = currentHour; h < 24; h++) {
      const hourFactor = h === currentHour ? (60 - currentMinute) / 60 : 1;
      predictedUsage += hourlyPattern[h].avgKwh * hourFactor;
      hoursRemaining += hourFactor;
    }

    currentDayUsage = predictedUsage;
  }

  if (currentDayUsage > remainingKwh) {
    const hoursLeftToday = (remainingKwh / (currentDayUsage / hoursRemaining));
    const hours = Math.round(hoursLeftToday * 10) / 10;
    return {
      hours: hours,
      days: 0,
      text: `${hours.toFixed(1)}小时`,
      method: 'hourly',
      confidence: confidence,
      details: {
        baseDaily: baseDailyUsage.toFixed(2),
        todayPredicted: currentDayUsage.toFixed(2),
        hoursRemainingToday: hoursRemaining.toFixed(1)
      }
    };
  }

  const remainingAfterToday = remainingKwh - currentDayUsage;
  const fullDays = Math.floor(remainingAfterToday / baseDailyUsage);
  const remainderKwh = remainingAfterToday % baseDailyUsage;

  let extraHours = 0;
  if (fullDays >= 0 && remainderKwh > 0) {
    const avgHourlyRate = baseDailyUsage / 24;
    extraHours = remainderKwh / avgHourlyRate;
  }

  const totalHours = hoursRemaining + fullDays * 24 + extraHours;

  let text = '';
  if (fullDays >= 1) {
    const remainingHoursInt = Math.round(extraHours);
    if (remainingHoursInt > 0) {
      text = `${fullDays}天${remainingHoursInt}小时`;
    } else {
      text = `${fullDays}天`;
    }
  } else {
    text = `${Math.round(totalHours)}小时`;
  }

  return {
    hours: Math.round(totalHours * 10) / 10,
    days: Math.round((totalHours / 24) * 100) / 100,
    text: text,
    method: 'smart',
    confidence: confidence,
    details: {
      baseDaily: baseDailyUsage.toFixed(2),
      todayPredicted: currentDayUsage.toFixed(2),
      days: fullDays,
      extraHours: Math.round(extraHours),
      remainingAfterToday: remainingAfterToday.toFixed(2)
    }
  };
}

async function fetchDailyData(meterId, now = new Date()) {
  try {
    const reportRange = getPreviousDayRange(now);
    const comparisonRange = shiftRange(reportRange, 'day');

    const [reportStats, comparisonStats, dailyStats, hourlyPattern] = await Promise.all([
      calculatePeriodSummary(meterId, reportRange),
      calculatePeriodSummary(meterId, comparisonRange),
      Usage.getDailyUsageStats(meterId, 7),
      Usage.getHourlyUsagePattern(meterId, 7)
    ]);

    const validation = validatePeriodSummary(reportStats);
    if (!validation.valid) {
      return {
        success: false,
        error: validation.reason,
        errorType: 'data_unavailable',
        reportRange,
        dataPoints: reportStats.dataPoints,
        latestCollectedAt: reportStats.latestCollectedAt,
        timestamp: now
      };
    }

    const remaining = calculateSmartRemainingDuration(
      reportStats.remainingKwh,
      dailyStats,
      hourlyPattern
    );

    const avgDailyUsage = dailyStats.filter(d => d.usageKwh > 0).length > 0
      ? dailyStats.filter(d => d.usageKwh > 0).reduce((sum, d) => sum + d.usageKwh, 0) / dailyStats.filter(d => d.usageKwh > 0).length
      : 0;

    const usageDiff = reportStats.totalUsage - comparisonStats.totalUsage;
    const deviceBreakdown = await getDevicePeriodBreakdown(
      reportRange.start,
      reportRange.end,
      reportStats.totalUsage
    );

    return {
      success: true,
      todayUsage: reportStats.totalUsage,
      yesterdayUsage: comparisonStats.totalUsage,
      usageDiff: Math.round(usageDiff * 100) / 100,
      deviceBreakdown,
      remainingKwh: reportStats.remainingKwh,
      remainingDuration: remaining,
      avgDailyUsage: Math.round(avgDailyUsage * 100) / 100,
      dailyStats,
      hourlyPattern,
      todayHourlyUsage: reportStats.hourlyUsage,
      reportRange,
      reportDate: reportRange.periodKey,
      dataPoints: reportStats.dataPoints,
      coveragePercent: reportStats.coveragePercent,
      effectiveCoveragePercent: reportStats.effectiveCoveragePercent,
      estimatedKwh: reportStats.estimatedKwh,
      resolvedGapCount: reportStats.resolvedGapCount,
      estimateConfidence: reportStats.estimateConfidence,
      latestCollectedAt: reportStats.latestCollectedAt,
      timestamp: now
    };
  } catch (error) {
    crawlerLogger.error(`获取每日数据失败: ${error.message}`);
    return {
      success: false,
      error: error.message,
      timestamp: new Date()
    };
  }
}

function generateReportMessage(data) {
  if (!data.success) {
    return {
      title: '⚠️ 用电日报获取失败',
      message: `数据获取失败，请检查系统状态。\n\n错误信息: ${data.error}`
    };
  }

  const beijingDate = toBeijingTime(data.reportRange?.start || data.timestamp);
  const year = beijingDate.getUTCFullYear();
  const month = beijingDate.getUTCMonth() + 1;
  const day = beijingDate.getUTCDate();
  const weekdays = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'];
  const weekday = weekdays[beijingDate.getUTCDay()];
  
  const dateStr = `${month}月${day}日（${weekday}）`;
  const duration = data.remainingDuration;

  let message = `📊 用电日报 · ${dateStr}\n\n`;

  let compareText = '';
  if (data.yesterdayUsage > 0) {
    if (data.usageDiff > 0) {
      compareText = `相较昨天 +${data.usageDiff.toFixed(1)} 度`;
    } else if (data.usageDiff < 0) {
      compareText = `相较昨天 ${data.usageDiff.toFixed(1)} 度`;
    } else {
      compareText = '与昨天持平';
    }
  } else {
    compareText = `日均 ${data.avgDailyUsage.toFixed(2)} 度`;
  }
  message += ` 💡 昨日用电 ${data.todayUsage.toFixed(2)} 度 ｜ ${compareText.replace('昨天', '前一天')}\n`;
  if (data.deviceBreakdown) {
    const total = Number(data.todayUsage || 0);
    const percent = value => total > 0 ? Math.round(Number(value || 0) / total * 100) : 0;
    message += ` ❄️ 空调 ${Number(data.deviceBreakdown.air_conditioner_kwh || 0).toFixed(2)} 度（${percent(data.deviceBreakdown.air_conditioner_kwh)}%）\n`;
    message += ` 🚿 热水器 ${Number(data.deviceBreakdown.water_heater_kwh || 0).toFixed(2)} 度（${percent(data.deviceBreakdown.water_heater_kwh)}%）\n`;
    message += ` 🏠 其他电器 ${Number(data.deviceBreakdown.other_kwh || 0).toFixed(2)} 度（${percent(data.deviceBreakdown.other_kwh)}%）\n`;
  }
  if (Number(data.estimatedKwh || 0) > 0) {
    message += ` 🧩 含缺口估算 ${Number(data.estimatedKwh).toFixed(2)} 度（${Number(data.resolvedGapCount || 0)} 处，置信度 ${Number(data.estimateConfidence || 0)}%）\n`;
  }
  
  const predictedTime = duration.hours !== null ? new Date(data.timestamp.getTime() + duration.hours * 60 * 60 * 1000) : null;
  let timeText = '';
  if (predictedTime) {
    const predBeijing = toBeijingTime(predictedTime);
    const currBeijing = toBeijingTime(data.timestamp);
    
    const predYear = predBeijing.getUTCFullYear();
    const predMonth = predBeijing.getUTCMonth() + 1;
    const predDay = predBeijing.getUTCDate();
    const predHour = predBeijing.getUTCHours();
    const predMinute = predBeijing.getUTCMinutes();
    
    const currYear = currBeijing.getUTCFullYear();
    const currMonth = currBeijing.getUTCMonth() + 1;
    const currDay = currBeijing.getUTCDate();
    
    let datePrefix = '';
    if (predYear !== currYear) {
      datePrefix = `${predYear}.${predMonth}.${predDay}`;
    } else if (predMonth !== currMonth) {
      datePrefix = `${predMonth}.${predDay}`;
    } else {
      const dayDiff = predDay - currDay;
      if (dayDiff === 0) {
        datePrefix = '今天';
      } else if (dayDiff === 1) {
        datePrefix = '明天';
      } else if (dayDiff === 2) {
        datePrefix = '后天';
      } else {
        datePrefix = `${predMonth}.${predDay}`;
      }
    }
    
    let periodText = '';
    if (predHour >= 0 && predHour < 6) {
      periodText = `凌晨 ${predHour}:${predMinute.toString().padStart(2, '0')}`;
    } else if (predHour >= 6 && predHour < 12) {
      periodText = `上午 ${predHour}:${predMinute.toString().padStart(2, '0')}`;
    } else if (predHour === 12) {
      periodText = '中午 12:00';
    } else if (predHour > 12 && predHour < 18) {
      periodText = `下午 ${predHour - 12}:${predMinute.toString().padStart(2, '0')}`;
    } else {
      periodText = `晚上 ${predHour - 12}:${predMinute.toString().padStart(2, '0')}`;
    }
    
    timeText = `${datePrefix} ${periodText}`;
  }
  
  if (timeText) {
    message += ` 🔋 余额 ${data.remainingKwh.toFixed(2)} 度 ⬇️ 预计可用到${timeText}\n\n`;
  } else {
    message += ` 🔋 余额 ${data.remainingKwh.toFixed(2)} 度\n\n`;
  }

  message += ` ━━━━━━━━━━━━━━━━━━━━━━\n`;
  message += ` 📈 昨日用电分布\n\n`;

  const hourlyData = data.todayHourlyUsage || data.hourlyPattern;
  const getValue = (h) => h.kwh !== undefined ? h.kwh : h.avgKwh;

  const nightUsage = hourlyData.slice(0, 6).reduce((sum, h) => sum + getValue(h), 0);
  const morningUsage = hourlyData.slice(6, 12).reduce((sum, h) => sum + getValue(h), 0);
  const noonUsage = hourlyData.slice(12, 18).reduce((sum, h) => sum + getValue(h), 0);
  const eveningUsage = hourlyData.slice(18, 24).reduce((sum, h) => sum + getValue(h), 0);
  
  const totalPeriodUsage = nightUsage + morningUsage + noonUsage + eveningUsage;
  const eveningPercentage = totalPeriodUsage > 0 ? Math.round(eveningUsage / totalPeriodUsage * 100) : 0;
  
  message += ` 🌌 0:00-6:00   深夜  ${nightUsage.toFixed(2)}度\n`;
  message += ` 🌅 6:00-12:00  早间  ${morningUsage.toFixed(2)}度\n`;
  message += ` ☀️ 12:00-18:00 午间  ${noonUsage.toFixed(2)}度\n`;
  message += ` 🌙 18:00-24:00 晚间  ${eveningUsage.toFixed(2)}度`;
  if (eveningPercentage > 50) {
    message += ` ⬆️ 占全天${eveningPercentage}%`;
  }
  message += `\n\n`;

  const hourlyUsageList = hourlyData.map(h => ({
    hour: h.hour,
    usage: getValue(h)
  })).sort((a, b) => b.usage - a.usage);
  
  const top3 = hourlyUsageList.slice(0, 3);
  if (top3.length > 0 && top3[0].usage > 0) {
    message += ` 🔥 用电 TOP3\n`;
    top3.forEach((item, index) => {
      const icons = ['1️⃣', '2️⃣', '3️⃣'];
      const hourStart = item.hour;
      const hourEnd = (item.hour + 1) % 24;
      message += ` ${icons[index]} ${hourStart}:00-${hourEnd}:00  ${item.usage.toFixed(1)}度\n`;
    });
    message += `\n`;
  }

  const rechargeUrl = `https://www.wap.cnyiot.com/nat/pay.aspx?mid=${process.env.METER_ID || '18100071580'}`;
  message += ` 👉 [点击充值](${rechargeUrl})\n`;
  if (data.latestCollectedAt) {
    message += ` 📅 最新采集 ${formatBeijingTime(data.latestCollectedAt, 'datetime')}`;
  } else {
    message += ` 📅 统计截止 23:59`;
  }
  if (data.coveragePercent !== undefined) {
    message += ` ｜ 实采完整率 ${data.coveragePercent}%`;
    if (Number(data.estimatedKwh || 0) > 0 && data.effectiveCoveragePercent !== undefined) {
      message += `，补全后 ${data.effectiveCoveragePercent}%`;
    }
  }

  return {
    title: `📊 用电日报 · ${dateStr}`,
    message,
    chart: createReportChart('daily', {
      range: data.reportRange, total: data.todayUsage, balance: data.remainingKwh, buckets: data.todayHourlyUsage
    })
  };
}

async function sendDailyReport() {
  // 防止并发重复发送
  if (sending) {
    crawlerLogger.info(`已有报告发送任务进行中，跳过本次`);
    return false;
  }
  sending = true;

  try {
    const now = new Date();
    const meterId = process.env.METER_ID || '18100071580';
    const reportRange = getPreviousDayRange(now);
    crawlerLogger.info(`开始发送 ${reportRange.periodKey} 每日用电报告...`);

    const result = await deliverReport({
      reportType: 'daily',
      meterId,
      periodKey: reportRange.periodKey,
      buildReport: async () => {
        await xiaomiEnergySync.sync({ forceDays: 32 }).catch(error => {
          crawlerLogger.warn(`日报生成前同步米家设备失败，将使用已有设备数据：${error.message}`);
        });
        const data = await fetchDailyData(meterId, now);
        if (!data.success) {
          throw new ReportDataError(data.error, {
            dataPoints: data.dataPoints,
            latestCollectedAt: data.latestCollectedAt
          });
        }
        return generateReportMessage(data);
      }
    });
    return result.sent;
  } finally {
    sending = false;
  }
}

/**
 * 计算距离下一次报告的延迟(毫秒)
 * 关键：必须用 Date.UTC + 北京日期分量计算，再减8h得到真实UTC时刻。
 * 旧实现用 setHours/setMinutes 会按服务器本地时区解释，在 UTC 服务器(Railway)上
 * 会导致触发时间偏移数小时，甚至产生负延迟→1秒死循环。
 */
function calculateNextReportDelay(now = new Date()) {
  const beijingNow = toBeijingTime(now); // 偏移后的 Date，其 UTC 分量即北京日期/时间分量

  // 目标：北京时间次日 00:10 汇总前一天，先构造北京时间再减8h换算为真实 UTC 时刻
  let targetUtcMs = Date.UTC(
    beijingNow.getUTCFullYear(),
    beijingNow.getUTCMonth(),
    beijingNow.getUTCDate(),
    CONFIG.reportHour,
    CONFIG.reportMinute,
    0, 0
  ) - 8 * 60 * 60 * 1000;

  // 若目标时刻已过，顺延到明天同一时刻
  if (targetUtcMs <= now.getTime()) {
    targetUtcMs += 24 * 60 * 60 * 1000;
  }

  return Math.max(1000, targetUtcMs - now.getTime());
}

function scheduleReport() {
  clearTimeout(timer);

  const delay = calculateNextReportDelay();
  const delayMinutes = Math.round(delay / 60000);
  const nextFire = new Date(Date.now() + delay);

  crawlerLogger.info(`距离下次报告还有 ${delayMinutes} 分钟，将在 ${formatBeijingTime(nextFire, 'datetime')} (北京时间) 触发`);

  timer = setTimeout(() => {
    sendDailyReport().catch(err => {
      crawlerLogger.error(`发送报告时发生未捕获错误: ${err.message}`);
    });
    // 重新调度下一次（无论本次成功与否）
    scheduleReport();
  }, delay);
}

/**
 * 备份兜底检测：每隔几分钟检查一次
 * 场景：容器在 00:10 附近重启，setTimeout 错过窗口。
 * 仅当当前北京时间已过报告时间、当天未发送、且在宽限窗口内时补发。
 */
function startBackupChecker() {
  if (backupInterval) return;

  backupInterval = setInterval(() => {
    try {
      const now = new Date();
      const beijingHour = getBeijingHour(now);
      const beijingMinute = getBeijingMinute(now);
      // 当前北京时间已过 00:10 ?
      const passedReportTime =
        beijingHour > CONFIG.reportHour ||
        (beijingHour === CONFIG.reportHour && beijingMinute >= CONFIG.reportMinute);

      if (!passedReportTime) return;

      // 计算距离 00:10 已过多少分钟
      const beijingNow = toBeijingTime(now);
      const reportUtcMs = Date.UTC(
        beijingNow.getUTCFullYear(),
        beijingNow.getUTCMonth(),
        beijingNow.getUTCDate(),
        CONFIG.reportHour,
        CONFIG.reportMinute, 0, 0
      ) - 8 * 60 * 60 * 1000;
      const elapsedMinutes = (now.getTime() - reportUtcMs) / 60000;

      if (elapsedMinutes <= CONFIG.startupGraceMinutes) {
        crawlerLogger.info(`备份检测：当天未发送且已过报告时间 ${Math.round(elapsedMinutes)} 分钟，触发补发`);
        sendDailyReport().catch(err => {
          crawlerLogger.error(`备份补发失败: ${err.message}`);
        });
      } else {
        // 超过宽限窗口后等待下一次人工触发，避免全天反复查询
        return;
      }
    } catch (err) {
      crawlerLogger.error(`备份检测异常: ${err.message}`);
    }
  }, CONFIG.backupCheckMinutes * 60 * 1000);
}

function start() {
  if (timer) {
    crawlerLogger.warn(`每日报告服务已在运行`);
    return;
  }

  const hasServerChanKey = !!process.env.SERVER_CHAN_KEY;
  const beijingTime = formatBeijingTime(new Date(), 'datetime');

  crawlerLogger.info(`==============================`);
  crawlerLogger.info(`每日报告服务启动`);
  crawlerLogger.info(`当前北京时间: ${beijingTime}`);
  crawlerLogger.info(`报告时间: 每天 ${CONFIG.reportHour}:${CONFIG.reportMinute.toString().padStart(2, '0')} 汇总前一天 (北京时间)`);
  crawlerLogger.info(`Server酱推送: ${hasServerChanKey ? '✅ 已配置' : '❌ 未配置(SERVER_CHAN_KEY)'}`);
  crawlerLogger.info(`数据源 MeterID: ${process.env.METER_ID || '18100071580 (默认)'}`);
  crawlerLogger.info(`==============================`);

  if (!hasServerChanKey) {
    crawlerLogger.error(`⚠️⚠️⚠️ 关键：未配置 SERVER_CHAN_KEY 环境变量，每日报告将无法推送到微信！请在 Railway Variables 中设置。`);
  }

  scheduleReport();
  startBackupChecker();
}

function stop() {
  if (timer) {
    clearTimeout(timer);
    timer = null;
    crawlerLogger.info(`每日报告定时器已停止`);
  }
  if (backupInterval) {
    clearInterval(backupInterval);
    backupInterval = null;
    crawlerLogger.info(`备份检测器已停止`);
  }
}

async function testReport(useMockData = true) {
  crawlerLogger.info(`测试每日报告发送... (模式: ${useMockData ? '模拟数据' : '真实数据'})`);

  let data;
  if (useMockData) {
    const mockDailyStats = [
      { date: '2026-07-06', usageKwh: 3.2, dayOfWeek: 0 },
      { date: '2026-07-07', usageKwh: 4.1, dayOfWeek: 1 },
      { date: '2026-07-08', usageKwh: 3.8, dayOfWeek: 2 },
      { date: '2026-07-09', usageKwh: 4.5, dayOfWeek: 3 },
      { date: '2026-07-10', usageKwh: 3.6, dayOfWeek: 4 },
      { date: '2026-07-11', usageKwh: 4.2, dayOfWeek: 5 },
      { date: '2026-07-12', usageKwh: 3.7, dayOfWeek: 6 }
    ];

    const mockHourlyPattern = Array.from({ length: 24 }, (_, i) => ({
      hour: i,
      avgKwh: i >= 22 || i <= 6 ? 0.08 : (i >= 8 && i <= 11) || (i >= 18 && i <= 21) ? 0.25 : 0.15,
      count: 7
    }));

    const remaining = calculateSmartRemainingDuration(26.03, mockDailyStats, mockHourlyPattern);

    data = {
      success: true,
      todayUsage: 3.74,
      yesterdayUsage: 3.41,
      usageDiff: 0.33,
      remainingKwh: 26.03,
      remainingDuration: remaining,
      avgDailyUsage: 3.87,
      dailyStats: mockDailyStats,
      hourlyPattern: mockHourlyPattern,
      todayHourlyUsage: mockHourlyPattern.map(item => ({
        hour: item.hour,
        kwh: item.avgKwh,
        count: item.count
      })),
      reportRange: getPreviousDayRange(new Date()),
      coveragePercent: 100,
      latestCollectedAt: getPreviousDayRange(new Date()).end,
      timestamp: new Date()
    };
  } else {
    const meterId = process.env.METER_ID || '18100071580';
    data = await fetchDailyData(meterId);
  }

  const report = generateReportMessage(data);

  crawlerLogger.info(`测试报告标题: ${report.title}`);
  crawlerLogger.info(`测试报告内容:\n${report.message}`);

  const sent = await sendServerChan(report.title, reportMessageWithChart(report));

  if (sent) {
    crawlerLogger.info(`测试报告发送成功`);
  } else {
    crawlerLogger.error(`测试报告发送失败，请检查 SERVER_CHAN_KEY 配置与网络`);
  }

  return { sent, report };
}

async function getStatus() {
  const now = new Date();
  const nextDelay = calculateNextReportDelay();
  const meterId = process.env.METER_ID || '18100071580';
  const reportRange = getPreviousDayRange(now);
  const delivery = await getDelivery('daily', meterId, reportRange.periodKey);
  return {
    running: !!timer,
    backupCheckerRunning: !!backupInterval,
    latestPeriod: reportRange.periodKey,
    latestDeliveryStatus: delivery?.status || 'pending',
    alreadySent: delivery?.status === 'sent',
    reportTime: `${CONFIG.reportHour}:${CONFIG.reportMinute.toString().padStart(2, '0')} 汇总前一天 (北京时间)`,
    nextFireBeijingTime: formatBeijingTime(new Date(Date.now() + nextDelay), 'datetime'),
    minutesUntilNextFire: Math.round(nextDelay / 60000),
    serverChanConfigured: !!process.env.SERVER_CHAN_KEY,
    meterId
  };
}

module.exports = {
  start,
  stop,
  testReport,
  getStatus,
  sendDailyReport,
  fetchDailyData,
  generateReportMessage,
  calculateNextReportDelay,
  calculateSmartRemainingDuration
};
