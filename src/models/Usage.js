const mongoose = require('mongoose');
const { maxTrustedGapMinutes, expectedIntervalMinutes, estimateGapSegments } = require('../utils/usageQuality');

const BEIJING_OFFSET_MS = 8 * 60 * 60 * 1000;

function beijingBucketParts(date) {
  const shifted = new Date(new Date(date).getTime() + BEIJING_OFFSET_MS);
  const weekday = shifted.getUTCDay();
  return {
    key: shifted.toISOString().slice(0, 10),
    hour: shifted.getUTCHours(),
    dayType: weekday === 0 || weekday === 6 ? 'weekend' : 'weekday'
  };
}

function round(value, digits = 3) {
  const factor = 10 ** digits;
  return Math.round(Number(value || 0) * factor) / factor;
}

const usageSchema = new mongoose.Schema({
  meter_id: {
    type: String,
    required: true,
    index: true
  },
  meter_name: {
    type: String,
    required: true
  },
  remaining_kwh: {
    type: Number,
    required: true,
    min: 0,
    max: 1000
  },
  collected_at: {
    type: Date,
    required: true,
    default: Date.now,
    index: true
  },
  crawl_id: {
    type: String,
    trim: true,
    maxlength: 128
  },
  source: {
    type: String,
    trim: true,
    maxlength: 32,
    default: 'unknown'
  },
  format_version: {
    type: String,
    trim: true,
    maxlength: 16
  }
}, {
  timestamps: true
});

// 复合唯一索引：用于去重（同电表同一时刻只能有一条记录）
usageSchema.index({ meter_id: 1, collected_at: -1 }, { unique: true });
usageSchema.index(
  { meter_id: 1, crawl_id: 1 },
  { unique: true, partialFilterExpression: { crawl_id: { $type: 'string' } } }
);

// 静态方法：获取指定时间范围的用电数据
usageSchema.statics.getUsageInRange = function(meterId, startDate, endDate) {
  return this.find({
    meter_id: meterId,
    collected_at: {
      $gte: startDate,
      $lte: endDate
    }
  })
    .select('meter_id meter_name remaining_kwh collected_at source crawl_id')
    .sort({ collected_at: 1 })
    .lean();
};

// 在 MongoDB 内完成相邻读数差值和时间分桶，避免把数万条原始记录传回 Railway。
usageSchema.statics.getUsageBuckets = async function(meterId, startDate, endDate, granularity = 'day') {
  const maxGapMs = maxTrustedGapMinutes() * 60 * 1000;
  const hourlyBuckets = await this.aggregate([
    {
      $match: {
        meter_id: meterId,
        collected_at: { $gte: startDate, $lte: endDate }
      }
    },
    {
      $setWindowFields: {
        partitionBy: '$meter_id',
        sortBy: { collected_at: 1 },
        output: {
          previousRemainingKwh: { $shift: { output: '$remaining_kwh', by: -1, default: null } },
          previousCollectedAt: { $shift: { output: '$collected_at', by: -1, default: null } }
        }
      }
    },
    {
      $project: {
        collected_at: 1,
        remaining_kwh: 1,
        previousCollectedAt: 1,
        previousRemainingKwh: 1,
        usedKwh: { $subtract: ['$previousRemainingKwh', '$remaining_kwh'] },
        gapMs: { $subtract: ['$collected_at', '$previousCollectedAt'] }
      }
    },
    { $match: { previousRemainingKwh: { $ne: null }, usedKwh: { $gte: 0 }, gapMs: { $gte: 0 } } },
    {
      $group: {
        _id: {
          key: { $dateToString: { date: '$collected_at', format: '%Y-%m-%d', timezone: 'Asia/Shanghai' } },
          hour: { $hour: { date: '$collected_at', timezone: 'Asia/Shanghai' } }
        },
        used_kwh: { $sum: { $cond: [{ $lte: ['$gapMs', maxGapMs] }, '$usedKwh', 0] } },
        gap_count: { $sum: { $cond: [{ $gt: ['$gapMs', maxGapMs] }, 1, 0] } },
        interval_count: { $sum: 1 },
        valid_interval_count: { $sum: { $cond: [{ $lte: ['$gapMs', maxGapMs] }, 1, 0] } },
        max_gap_minutes: { $max: { $divide: ['$gapMs', 60000] } },
        gap_windows: {
          $push: {
            $cond: [
              { $gt: ['$gapMs', maxGapMs] },
              {
                previousCollectedAt: '$previousCollectedAt',
                collected_at: '$collected_at',
                previousRemainingKwh: '$previousRemainingKwh',
                remainingKwh: '$remaining_kwh',
                usageKwh: '$usedKwh'
              },
              null
            ]
          }
        }
      }
    },
    {
      $project: {
        _id: 0,
        key: '$_id.key',
        hour: '$_id.hour',
        used_kwh: { $round: ['$used_kwh', 3] },
        gap_count: 1,
        interval_count: 1,
        valid_interval_count: 1,
        max_gap_minutes: { $round: ['$max_gap_minutes', 1] },
        gap_windows: 1
      }
    },
    { $sort: { key: 1, hour: 1 } }
  ]).option({ allowDiskUse: true });

  const profileTotals = new Map();
  const addProfile = (profileKey, value) => {
    const entry = profileTotals.get(profileKey) || { total: 0, samples: 0 };
    entry.total += value;
    entry.samples++;
    profileTotals.set(profileKey, entry);
  };
  hourlyBuckets.forEach(bucket => {
    if (Number(bucket.valid_interval_count || 0) <= 0) return;
    const [year, month, dayOfMonth] = bucket.key.split('-').map(Number);
    const day = new Date(Date.UTC(year, month - 1, dayOfMonth)).getUTCDay();
    const dayType = day === 0 || day === 6 ? 'weekend' : 'weekday';
    const value = Math.max(0, Number(bucket.used_kwh || 0));
    addProfile(`${dayType}:${bucket.hour}`, value);
    addProfile(`all:${bucket.hour}`, value);
  });
  const historicalProfile = Object.fromEntries([...profileTotals.entries()].map(([key, entry]) => [
    key,
    { kwhPerHour: entry.total / entry.samples, samples: entry.samples }
  ]));

  const byHour = new Map(hourlyBuckets.map(bucket => [`${bucket.key}:${bucket.hour}`, {
    ...bucket,
    measured_kwh: Number(bucket.used_kwh || 0),
    estimated_kwh: 0,
    uncertain_kwh: 0,
    resolved_gap_count: 0,
    unresolved_gap_count: 0,
    estimated_interval_count: 0,
    estimate_confidence_total: 0
  }]));
  const ensureBucket = parts => {
    const id = `${parts.key}:${parts.hour}`;
    if (!byHour.has(id)) {
      byHour.set(id, {
        key: parts.key,
        hour: parts.hour,
        used_kwh: 0,
        measured_kwh: 0,
        estimated_kwh: 0,
        uncertain_kwh: 0,
        gap_count: 0,
        resolved_gap_count: 0,
        unresolved_gap_count: 0,
        interval_count: 0,
        valid_interval_count: 0,
        estimated_interval_count: 0,
        max_gap_minutes: 0,
        estimate_confidence_total: 0,
        gap_windows: []
      });
    }
    return byHour.get(id);
  };

  for (const sourceBucket of hourlyBuckets) {
    const windows = (sourceBucket.gap_windows || []).filter(Boolean);
    for (const gap of windows) {
      const estimation = estimateGapSegments(
        { collected_at: gap.previousCollectedAt, remaining_kwh: gap.previousRemainingKwh },
        { collected_at: gap.collected_at, remaining_kwh: gap.remainingKwh },
        historicalProfile,
        { slotMinutes: expectedIntervalMinutes() }
      );
      if (!estimation.resolved) {
        const target = ensureBucket(beijingBucketParts(gap.collected_at));
        target.uncertain_kwh += Number(gap.usageKwh || 0);
        target.unresolved_gap_count++;
        continue;
      }
      estimation.segments.forEach(segment => {
        const midpoint = new Date((segment.start.getTime() + segment.end.getTime()) / 2);
        if (segment.end <= startDate || segment.start >= endDate) return;
        const target = ensureBucket(beijingBucketParts(midpoint));
        target.estimated_kwh += segment.usageKwh;
        target.estimate_confidence_total += segment.usageKwh * estimation.confidence;
        target.estimated_interval_count++;
      });
      ensureBucket(beijingBucketParts(gap.collected_at)).resolved_gap_count++;
    }
  }

  const normalized = [...byHour.values()].map(bucket => {
    const estimated = Number(bucket.estimated_kwh || 0);
    return {
      key: bucket.key,
      hour: bucket.hour,
      used_kwh: Number(bucket.measured_kwh || 0) + estimated,
      measured_kwh: Number(bucket.measured_kwh || 0),
      estimated_kwh: estimated,
      uncertain_kwh: Number(bucket.uncertain_kwh || 0),
      gap_count: Number(bucket.gap_count || 0),
      resolved_gap_count: Number(bucket.resolved_gap_count || 0),
      unresolved_gap_count: Number(bucket.unresolved_gap_count || 0),
      interval_count: Number(bucket.interval_count || 0),
      valid_interval_count: Number(bucket.valid_interval_count || 0),
      estimated_interval_count: Number(bucket.estimated_interval_count || 0),
      max_gap_minutes: Number(bucket.max_gap_minutes || 0),
      estimate_confidence: estimated > 0 ? Math.round(bucket.estimate_confidence_total / estimated) : null,
      complete: Number(bucket.unresolved_gap_count || 0) === 0
    };
  }).filter(bucket => {
    const start = new Date(`${bucket.key}T${String(bucket.hour).padStart(2, '0')}:00:00.000+08:00`);
    return start <= endDate && new Date(start.getTime() + 3600000) > startDate;
  }).sort((a, b) => a.key.localeCompare(b.key) || a.hour - b.hour);

  if (granularity === 'hour') return normalized.map(bucket => ({
    ...bucket,
    used_kwh: round(bucket.used_kwh),
    measured_kwh: round(bucket.measured_kwh),
    estimated_kwh: round(bucket.estimated_kwh),
    uncertain_kwh: round(bucket.uncertain_kwh)
  }));
  const grouped = new Map();
  normalized.forEach(bucket => {
    const key = granularity === 'month' ? bucket.key.slice(0, 7) : bucket.key;
    const target = grouped.get(key) || {
      key,
      used_kwh: 0, measured_kwh: 0, estimated_kwh: 0, uncertain_kwh: 0,
      gap_count: 0, resolved_gap_count: 0, unresolved_gap_count: 0,
      interval_count: 0, valid_interval_count: 0, estimated_interval_count: 0,
      max_gap_minutes: 0, estimate_confidence_total: 0
    };
    ['used_kwh', 'measured_kwh', 'estimated_kwh', 'uncertain_kwh', 'gap_count',
      'resolved_gap_count', 'unresolved_gap_count', 'interval_count', 'valid_interval_count',
      'estimated_interval_count'].forEach(field => { target[field] += Number(bucket[field] || 0); });
    target.max_gap_minutes = Math.max(target.max_gap_minutes, bucket.max_gap_minutes);
    target.estimate_confidence_total += Number(bucket.estimated_kwh || 0) * Number(bucket.estimate_confidence || 0);
    grouped.set(key, target);
  });
  return [...grouped.values()].map(bucket => ({
    ...bucket,
    used_kwh: round(bucket.used_kwh),
    measured_kwh: round(bucket.measured_kwh),
    estimated_kwh: round(bucket.estimated_kwh),
    uncertain_kwh: round(bucket.uncertain_kwh),
    estimate_confidence: bucket.estimated_kwh > 0
      ? Math.round(bucket.estimate_confidence_total / bucket.estimated_kwh)
      : null,
    complete: bucket.unresolved_gap_count === 0,
    estimate_confidence_total: undefined
  })).sort((a, b) => a.key.localeCompare(b.key));
};

// 静态方法：获取最新的用电数据
usageSchema.statics.getLatestUsage = function(meterId, latestAllowedAt = new Date()) {
  return this.findOne({
    meter_id: meterId,
    collected_at: { $lte: latestAllowedAt }
  })
    .select('meter_id meter_name remaining_kwh collected_at source crawl_id')
    .sort({ collected_at: -1 })
    .lean();
};

// 静态方法：计算用电量统计（使用聚合查询优化性能）
usageSchema.statics.calculateUsageStats = async function(meterId, startDate, endDate) {
  try {
    // 使用MongoDB聚合查询直接在数据库端计算统计信息
    const result = await this.aggregate([
      // 1. 筛选指定时间段和电表的数据
      {
        $match: {
          meter_id: meterId,
          collected_at: {
            $gte: startDate,
            $lte: endDate
          }
        }
      },
      // 2. 按时间升序排序
      {
        $sort: { collected_at: 1 }
      },
      // 3. 计算相邻记录的电量差值
      {
        $group: {
          _id: null,
          data: { $push: '$$ROOT' },
          dataPoints: { $sum: 1 }
        }
      },
      // 4. 使用$reduce计算总用电量和有效数据点
      {
        $project: {
          dataPoints: 1,
          stats: {
            $reduce: {
              input: { $slice: ['$data', 1, { $size: '$data' }] }, // 从第二个元素开始
              initialValue: {
                prev: { $arrayElemAt: ['$data', 0] }, // 第一个元素作为初始值
                totalUsage: 0,
                validPoints: 0
              },
              in: {
                prev: '$$this',
                totalUsage: {
                  $cond: {
                    if: { $gte: [{ $subtract: ['$$value.prev.remaining_kwh', '$$this.remaining_kwh'] }, 0] },
                    then: { $add: ['$$value.totalUsage', { $subtract: ['$$value.prev.remaining_kwh', '$$this.remaining_kwh'] }] },
                    else: '$$value.totalUsage'
                  }
                },
                validPoints: {
                  $cond: {
                    if: { $gte: [{ $subtract: ['$$value.prev.remaining_kwh', '$$this.remaining_kwh'] }, 0] },
                    then: { $add: ['$$value.validPoints', 1] },
                    else: '$$value.validPoints'
                  }
                }
              }
            }
          }
        }
      },
      // 5. 最终计算并格式化结果
      {
        $project: {
          dataPoints: 1,
          totalUsage: {
            $round: ['$stats.totalUsage', 2]
          },
          averageUsage: {
            $cond: {
              if: { $gt: ['$stats.validPoints', 0] },
              then: { $round: [{ $divide: ['$stats.totalUsage', '$stats.validPoints'] }, 2] },
              else: 0
            }
          },
          validPoints: '$stats.validPoints'
        }
      }
    ]).exec();

    if (result.length === 0 || result[0].dataPoints < 2) {
      return {
        totalUsage: 0,
        averageUsage: 0,
        dataPoints: result.length > 0 ? result[0].dataPoints : 0,
        validPoints: 0
      };
    }

    return result[0];
  } catch (error) {
    // 异常情况下回退到原来的实现
    console.error('聚合查询失败，回退到传统计算:', error.message);
    
    const data = await this.getUsageInRange(meterId, startDate, endDate);
    
    if (data.length < 2) {
      return {
        totalUsage: 0,
        averageUsage: 0,
        dataPoints: data.length,
        validPoints: 0
      };
    }

    let totalUsage = 0;
    let validPoints = 0;

    for (let i = 1; i < data.length; i++) {
      const prev = data[i - 1];
      const curr = data[i];
      const diff = prev.remaining_kwh - curr.remaining_kwh;
      
      // 如果差值为负，说明是充值，不计入用电量
      if (diff >= 0) {
        totalUsage += diff;
        validPoints++;
      }
    }

    return {
      totalUsage: Math.round(totalUsage * 100) / 100, // 保留2位小数
      averageUsage: validPoints > 0 ? Math.round((totalUsage / validPoints) * 100) / 100 : 0,
      dataPoints: data.length,
      validPoints
    };
  }
};

usageSchema.statics.getDailyUsageStats = async function(meterId, daysCount = 7) {
  try {
    const now = new Date();
    const todayStart = new Date(now.getTime() + 8 * 60 * 60 * 1000);
    todayStart.setHours(0, 0, 0, 0);
    todayStart.setTime(todayStart.getTime() - 8 * 60 * 60 * 1000);

    const startDate = new Date(todayStart.getTime() - daysCount * 24 * 60 * 60 * 1000);

    const buckets = await this.getUsageBuckets(meterId, startDate, now, 'day');
    const dailyUsage = new Map(buckets.map(bucket => [bucket.key, bucket]));

    const result = [];
    for (let i = daysCount - 1; i >= 0; i--) {
      const date = new Date(todayStart.getTime() - i * 24 * 60 * 60 * 1000);
      const beijingDate = new Date(date.getTime() + 8 * 60 * 60 * 1000);
      const dateStr = beijingDate.toISOString().split('T')[0];

      result.push({
        date: dateStr,
        usageKwh: round(dailyUsage.get(dateStr)?.used_kwh, 2),
        estimatedKwh: round(dailyUsage.get(dateStr)?.estimated_kwh, 2),
        estimateConfidence: dailyUsage.get(dateStr)?.estimate_confidence ?? null,
        complete: dailyUsage.get(dateStr)?.complete ?? true,
        dayOfWeek: beijingDate.getDay()
      });
    }

    return result;
  } catch (error) {
    console.error('获取每日用电量统计失败:', error.message);
    return [];
  }
};

usageSchema.statics.getHourlyUsagePattern = async function(meterId, daysCount = 7) {
  try {
    const now = new Date();
    const todayStart = new Date(now.getTime() + 8 * 60 * 60 * 1000);
    todayStart.setHours(0, 0, 0, 0);
    todayStart.setTime(todayStart.getTime() - 8 * 60 * 60 * 1000);

    const startDate = new Date(todayStart.getTime() - daysCount * 24 * 60 * 60 * 1000);

    const buckets = await this.getUsageBuckets(meterId, startDate, now, 'hour');
    const hourlyPattern = Array.from({ length: 24 }, () => ({ total: 0, estimated: 0, days: new Set() }));
    buckets.forEach(bucket => {
      hourlyPattern[bucket.hour].total += Number(bucket.used_kwh || 0);
      hourlyPattern[bucket.hour].estimated += Number(bucket.estimated_kwh || 0);
      hourlyPattern[bucket.hour].days.add(bucket.key);
    });

    return hourlyPattern.map(h => ({
      hour: h.hour !== undefined ? h.hour : hourlyPattern.indexOf(h),
      avgKwh: h.days.size > 0 ? round(h.total / h.days.size, 2) : 0,
      estimatedKwh: round(h.estimated, 2),
      count: h.days.size
    }));
  } catch (error) {
    console.error('获取用电时段模式失败:', error.message);
    return Array.from({ length: 24 }, (_, i) => ({ hour: i, avgKwh: 0, count: 0 }));
  }
};

// 获取今天实际的小时用电分布
usageSchema.statics.getTodayHourlyUsage = async function(meterId) {
  try {
    const now = new Date();
    const todayStart = new Date(now.getTime() + 8 * 60 * 60 * 1000);
    todayStart.setHours(0, 0, 0, 0);
    todayStart.setTime(todayStart.getTime() - 8 * 60 * 60 * 1000);

    const buckets = await this.getUsageBuckets(meterId, todayStart, now, 'hour');
    const byHour = new Map(buckets.map(bucket => [bucket.hour, bucket]));
    const hourlyUsage = Array.from({ length: 24 }, (_, hour) => {
      const bucket = byHour.get(hour);
      return {
        hour,
        kwh: round(bucket?.used_kwh, 2),
        estimatedKwh: round(bucket?.estimated_kwh, 2),
        estimateConfidence: bucket?.estimate_confidence ?? null,
        count: Number(bucket?.valid_interval_count || 0) + Number(bucket?.estimated_interval_count || 0)
      };
    });

    return hourlyUsage.map(h => ({
      hour: h.hour,
      kwh: round(h.kwh, 2),
      estimatedKwh: round(h.estimatedKwh, 2),
      estimateConfidence: h.estimateConfidence,
      count: h.count
    }));
  } catch (error) {
    console.error('获取今日小时用电分布失败:', error.message);
    return Array.from({ length: 24 }, (_, i) => ({ hour: i, kwh: 0, count: 0 }));
  }
};

usageSchema.statics.getRechargeHistory = async function(meterId, limit = 50) {
  try {
    const requestedLimit = Number(limit);
    const safeLimit = Number.isFinite(requestedLimit) && requestedLimit > 0
      ? Math.min(Math.floor(requestedLimit), 200)
      : 50;
    const [result = {}] = await this.aggregate([
      { $match: { meter_id: meterId } },
      {
        $setWindowFields: {
          partitionBy: '$meter_id',
          sortBy: { collected_at: 1 },
          output: {
            previousRemainingKwh: {
              $shift: { output: '$remaining_kwh', by: -1, default: null }
            },
            previousMeterName: {
              $shift: { output: '$meter_name', by: -1, default: null }
            }
          }
        }
      },
      {
        $project: {
          _id: 0,
          time: '$collected_at',
          amountKwh: { $subtract: ['$remaining_kwh', '$previousRemainingKwh'] },
          beforeKwh: '$previousRemainingKwh',
          afterKwh: '$remaining_kwh',
          meter_name: { $ifNull: ['$meter_name', '$previousMeterName'] }
        }
      },
      { $match: { amountKwh: { $gt: 0.1 } } },
      {
        $facet: {
          summary: [{
            $group: {
              _id: null,
              total: { $sum: 1 },
              totalRechargeKwh: { $sum: '$amountKwh' }
            }
          }],
          records: [
            { $sort: { time: -1 } },
            { $limit: safeLimit + 1 }
          ]
        }
      }
    ]);

    const summary = result.summary?.[0] || { total: 0, totalRechargeKwh: 0 };
    const rechargeRecords = (result.records || []).map(recharge => ({
      ...recharge,
      amountKwh: Math.round(recharge.amountKwh * 100) / 100,
      beforeKwh: Math.round(recharge.beforeKwh * 100) / 100,
      afterKwh: Math.round(recharge.afterKwh * 100) / 100
    }));

    const enrichedRecharges = rechargeRecords.slice(0, safeLimit).map((recharge, index) => {
      const previousRecharge = rechargeRecords[index + 1];
      if (!previousRecharge) {
        return {
          ...recharge,
          previousRechargeTime: null,
          intervalSincePreviousMs: null,
          cycleConsumedKwh: null,
          cycleDailyUsageKwh: null
        };
      }

      const intervalSincePreviousMs =
        new Date(recharge.time).getTime() - new Date(previousRecharge.time).getTime();
      const cycleConsumedKwh = Math.max(
        0,
        Math.round((previousRecharge.afterKwh - recharge.beforeKwh) * 100) / 100
      );
      const intervalDays = intervalSincePreviousMs / (24 * 60 * 60 * 1000);

      return {
        ...recharge,
        previousRechargeTime: previousRecharge.time,
        intervalSincePreviousMs,
        cycleConsumedKwh,
        cycleDailyUsageKwh: intervalDays > 0
          ? Math.round((cycleConsumedKwh / intervalDays) * 100) / 100
          : null
      };
    });

    return {
      total: summary.total,
      totalRechargeKwh: Math.round(summary.totalRechargeKwh * 100) / 100,
      records: enrichedRecharges
    };
  } catch (error) {
    console.error('获取充值记录失败:', error.message);
    return {
      total: 0,
      totalRechargeKwh: 0,
      records: [],
      error: error.message
    };
  }
};

module.exports = mongoose.model('Usage', usageSchema);
