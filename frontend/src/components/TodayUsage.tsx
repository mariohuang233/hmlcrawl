import React, { useState, useEffect, useMemo, useCallback } from 'react';
import Chart from './Chart';
import { useIntersectionObserver } from '../hooks/useIntersectionObserver';
import { ColorTheme, getChartTheme } from '../utils/chartTheme';
import { createSparseCategoryInterval } from '../utils/chartAxis';
import ChartCardHeader from './ChartCardHeader';
import { fetchAPI, formatErrorMessage } from '../utils/api';
import { DeviceBreakdown, normalizeDeviceBreakdown } from '../utils/deviceEnergy';
import type { TodayTrendData } from '../types/dashboard';

interface TodayData {
  hour: number;
  used_kwh: number;
  yesterday_used_kwh: number;
  avg_used_kwh: number;
  vs_yesterday: number;
  vs_avg: number;
  device_breakdown?: DeviceBreakdown;
  measured_kwh?: number;
  estimated_kwh?: number;
  estimate_confidence?: number | null;
}

interface TodayUsageProps {
  isMobile?: boolean;
  refreshKey?: number;
  theme?: ColorTheme;
  initialData?: TodayTrendData[];
}

const TodayUsage: React.FC<TodayUsageProps> = React.memo(({ isMobile = false, refreshKey = 0, theme = 'light', initialData }) => {
  const [data, setData] = useState<TodayData[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  
  const { elementRef, hasTriggered } = useIntersectionObserver({
    threshold: 0.2,
    rootMargin: '0px 0px -50px 0px'
  });

  const fetchData = useCallback(async () => {
    try {
      setLoading(true);
      const responseData = await fetchAPI<TodayData[]>('/api/trend/today');
      setData(responseData);
      setError(null);
    } catch (error) {
      console.error('Error fetching today usage:', error);
      setError(formatErrorMessage(error));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    if (initialData) {
      setData(initialData);
      setError(null);
      setLoading(false);
      return;
    }
    fetchData();
  }, [fetchData, initialData, refreshKey]);
  
  const colors = useMemo(() => getChartTheme(theme), [theme]);
  const todayTotal = useMemo(
    () => data.reduce((total, item) => total + (Number(item.used_kwh) || 0), 0),
    [data]
  );
  const latestActiveIndex = useMemo(
    () => data.reduce((latest, item, index) => item.used_kwh > 0 ? index : latest, -1),
    [data]
  );
  const deviceBreakdown = useMemo(
    () => normalizeDeviceBreakdown(data.find(item => item.device_breakdown)?.device_breakdown),
    [data]
  );

  const chartOption = useMemo(() => ({
    animation: hasTriggered,
    animationDuration: 220,
    animationDurationUpdate: 160,
    animationEasing: 'cubicOut',
    tooltip: {
      trigger: 'axis',
      triggerOn: 'mousemove|click',
      confine: true,
      enterable: false,
      hideDelay: 40,
      backgroundColor: colors.tooltipBackground,
      borderColor: colors.tooltipBorder,
      borderWidth: 1,
      borderRadius: 10,
      padding: isMobile ? 10 : 12,
      textStyle: {
        color: colors.text,
        fontFamily: 'inherit',
        fontSize: isMobile ? 11 : 12
      },
      extraCssText: colors.tooltipShadow,
      formatter: (params: any) => {
        const point = params[0];
        const dataItem = data[point.dataIndex];
        const vsYesterday = dataItem.vs_yesterday;
        const vsAvg = dataItem.vs_avg;
        const estimated = Number(dataItem.estimated_kwh || 0);
        const measured = Number(dataItem.measured_kwh ?? Math.max(0, dataItem.used_kwh - estimated));
        
        const vsYesterdayText = vsYesterday === 0 ? '持平' : 
          (vsYesterday > 0 ? `+${vsYesterday}%` : `${vsYesterday}%`);
        const vsYesterdayColor = vsYesterday === 0 ? colors.muted :
          (vsYesterday > 0 ? colors.accent : colors.positive);
        
        const vsAvgText = vsAvg === 0 ? '持平' : 
          (vsAvg > 0 ? `+${vsAvg}%` : `${vsAvg}%`);
        const vsAvgColor = vsAvg === 0 ? colors.muted :
          (vsAvg > 0 ? colors.accent : colors.positive);
        
        return `
          <div style="min-width:${isMobile ? 148 : 172}px">
            <div style="margin-bottom:7px;font-weight:700;color:${colors.textStrong}">${point.axisValue}</div>
            <div style="display:flex;justify-content:space-between;gap:16px;margin-bottom:4px;color:${colors.muted}">
              <span>今日合计</span><strong style="color:${colors.textStrong}">${dataItem.used_kwh} kWh</strong>
            </div>
            ${estimated > 0 ? `<div style="display:flex;justify-content:space-between;gap:16px;margin-bottom:4px;color:${colors.muted}"><span>实测 / 估算</span><span>${measured} / <strong style="color:${colors.estimate}">${estimated} kWh</strong></span></div><div style="margin-bottom:4px;color:${colors.muted}">缺口估算${dataItem.estimate_confidence ? ` · 置信度 ${dataItem.estimate_confidence}%` : ''}</div>` : ''}
            <div style="display:flex;justify-content:space-between;gap:16px;color:${colors.muted}">
              <span>较昨日</span><strong style="color:${vsYesterdayColor}">${vsYesterdayText}</strong>
            </div>
            <div style="display:flex;justify-content:space-between;gap:16px;color:${colors.muted}">
              <span>较平均</span><strong style="color:${vsAvgColor}">${vsAvgText}</strong>
            </div>
          </div>
        `;
      }
    },
    legend: {
      data: ['实测用电', '缺口估算'],
      top: 0,
      itemWidth: 12,
      itemHeight: 7,
      textStyle: { color: colors.muted, fontFamily: 'inherit', fontSize: isMobile ? 10 : 11 }
    },
    xAxis: {
      type: 'category',
      data: data.map(item => `${item.hour}时`),
      axisLabel: {
        interval: createSparseCategoryInterval(data.length, isMobile ? 6 : 8),
        hideOverlap: true,
        showMinLabel: true,
        showMaxLabel: true,
        margin: isMobile ? 9 : 11,
        color: colors.muted,
        fontFamily: 'inherit',
        fontSize: isMobile ? 10 : 11,
        rotate: 0
      },
      axisLine: {
        lineStyle: {
          color: colors.axis
        }
      },
      axisTick: {
        lineStyle: {
          color: colors.axis
        }
      }
    },
    yAxis: {
      type: 'value',
      name: '用电量 (kWh)',
      nameTextStyle: {
        color: colors.muted,
        fontFamily: 'inherit',
        fontSize: isMobile ? 9 : 11
      },
      axisLabel: {
        color: colors.muted,
        fontFamily: 'inherit',
        fontSize: isMobile ? 9 : 11
      },
      axisLine: {
        lineStyle: {
          color: colors.axis
        }
      },
      axisTick: {
        lineStyle: {
          color: colors.axis
        }
      },
      splitLine: {
        lineStyle: {
          color: colors.grid,
          type: 'solid'
        }
      }
    },
    series: [
      {
        name: '实测用电',
        type: 'bar',
        stack: 'usage',
        data: data.map((item, index) => ({
          value: item.measured_kwh ?? Math.max(0, item.used_kwh - Number(item.estimated_kwh || 0)),
          itemStyle: {
            color: index === latestActiveIndex ? colors.series : colors.seriesMuted
          }
        })),
        barMaxWidth: isMobile ? 12 : 18,
        barMinHeight: 2,
        itemStyle: {
          color: colors.seriesMuted,
          borderRadius: [6, 6, 0, 0]
        },
        emphasis: {
          itemStyle: {
            color: colors.series
          }
        },
        animationDelay: 0,
        animationDuration: 220,
        animationEasing: 'cubicOut'
      },
      {
        name: '缺口估算',
        type: 'bar',
        stack: 'usage',
        data: data.map(item => Number(item.estimated_kwh || 0)),
        barMaxWidth: isMobile ? 12 : 18,
        itemStyle: {
          color: colors.estimateMuted,
          borderColor: colors.estimate,
          borderWidth: 1,
          borderType: 'dashed',
          borderRadius: [6, 6, 0, 0],
          decal: { symbol: 'rect', dashArrayX: [1, 2], dashArrayY: [3, 2], color: colors.estimate }
        },
        z: 4
      }
    ],
    grid: {
      left: isMobile ? 42 : 54,
      right: isMobile ? 12 : 20,
      bottom: isMobile ? 28 : 34,
      top: 34,
      containLabel: true
    }
  }), [colors, data, hasTriggered, isMobile, latestActiveIndex]);

  if (loading) {
    return (
      <div className={`card ${hasTriggered ? 'animate-in' : ''}`} ref={elementRef as React.RefObject<HTMLDivElement>}>
        <h2 className="card-title">今日用电分布</h2>
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', height: '300px' }}>
          <div className="loading-spinner"></div>
        </div>
      </div>
    );
  }

  if (error) {
    return (
      <div className={`card ${hasTriggered ? 'animate-in' : ''}`} ref={elementRef as React.RefObject<HTMLDivElement>}>
        <h2 className="card-title">今日用电分布</h2>
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', height: '300px', color: '#f43f5e' }}>
          <p>{error}</p>
        </div>
      </div>
    );
  }

  return (
    <div className={`card chart-card ${hasTriggered ? 'animate-in' : ''}`} ref={elementRef as React.RefObject<HTMLDivElement>}>
      <ChartCardHeader
        title="今日用电"
        description="按小时查看"
        value={`${todayTotal.toFixed(2)} kWh`}
      />
      <Chart
        ariaLabel="今日逐小时用电量对比图"
        summary={`图表按小时展示今日、昨日和历史平均用电量，今日累计 ${todayTotal.toFixed(2)} kWh。`}
        option={chartOption} 
        style={{ height: isMobile ? '230px' : '300px' }}
        className="chart-container"
        notMerge={false}
        lazyUpdate={true}
      />
      <div className="today-device-strip" aria-label="今日设备用电构成">
        <span className="tone-cool"><small>空调</small><strong>{deviceBreakdown.available ? deviceBreakdown.air_conditioner_kwh.toFixed(2) : '--'}</strong><em>{deviceBreakdown.available ? 'kWh' : '待同步'}</em></span>
        <span className="tone-warm"><small>热水器</small><strong>{deviceBreakdown.available ? deviceBreakdown.water_heater_kwh.toFixed(2) : '--'}</strong><em>{deviceBreakdown.available ? 'kWh' : '待同步'}</em></span>
        <span className="tone-neutral"><small>其他</small><strong>{deviceBreakdown.available ? deviceBreakdown.other_kwh.toFixed(2) : '--'}</strong><em>{deviceBreakdown.available ? 'kWh' : '待同步'}</em></span>
      </div>
    </div>
  );
});

export default TodayUsage;
