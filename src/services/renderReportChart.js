const path = require('node:path');
const { CHART_TITLES } = require('./reportChart');

const WIDTH = 520;
const HEIGHT = 326;
const SCALE = 2;
const FONT = 'Hmlcrawl Report Sans';
const colors = {
  paper: '#f1f6f4', text: '#142d28', muted: '#526963', grid: '#d5e3df',
  measured: '#087d6e', estimated: '#d68b27', missing: '#9daea8'
};
let createCanvas;

function canvasFactory() {
  if (!createCanvas) {
    const canvas = require('@napi-rs/canvas');
    const font = path.join(__dirname, '../assets/fonts/report-sans.otf');
    if (!canvas.GlobalFonts.registerFromPath(font, FONT)) throw new Error('无法加载报表字体');
    createCanvas = canvas.createCanvas;
  }
  return createCanvas;
}

function write(context, value, x, y, { size = 15, color = colors.text, align = 'left' } = {}) {
  context.font = `${size}px "${FONT}"`;
  context.fillStyle = color;
  context.textAlign = align;
  context.fillText(value, x, y);
}

function tickStep(peak) {
  const ideal = (peak || 1) / 4;
  const magnitude = 10 ** Math.floor(Math.log10(ideal));
  return Math.max(0.01, [1, 2, 2.5, 5, 10].find(step => step * magnitude >= ideal) * magnitude);
}

function bucketLabel(chart, index) {
  if (chart.kind === 'daily') return `${String(index).padStart(2, '0')}:00`;
  const date = new Date(Date.parse(`${chart.from}T00:00:00Z`) + index * 86_400_000);
  return chart.kind === 'weekly' ? `${date.getUTCMonth() + 1}/${date.getUTCDate()}` : String(date.getUTCDate());
}

function drawBars(context, chart) {
  const left = 63, top = 145, width = 430, height = 112;
  const baseline = top + height;
  const peak = Math.max(...chart.series.map(point => point ? point[0] + point[1] : 0));
  const step = tickStep(peak);
  const scale = height / (step * 4);
  const band = width / chart.series.length;
  const barWidth = Math.min(band * 0.72, 54);
  const labelEvery = chart.kind === 'daily' ? 4 : chart.kind === 'monthly' ? 5 : 1;

  context.lineWidth = 1;
  for (let tick = 0; tick <= 4; tick++) {
    const y = baseline - tick * height / 4;
    context.strokeStyle = colors.grid;
    context.beginPath();
    context.moveTo(left, y);
    context.lineTo(left + width, y);
    context.stroke();
    const value = String(Math.round(tick * step * 100) / 100);
    write(context, value, left - 8, y + 5, { size: 13, color: colors.muted, align: 'right' });
  }

  chart.series.forEach((point, index) => {
    const center = left + band * (index + 0.5);
    const visibleLast = index === chart.series.length - 1 && index % labelEvery >= 3;
    if (index % labelEvery === 0 || visibleLast) {
      write(context, bucketLabel(chart, index), center, baseline + 22, { size: 13, color: colors.muted, align: 'center' });
    }
    const x = center - barWidth / 2;
    if (!point) {
      context.fillStyle = colors.missing;
      context.fillRect(center - 3, baseline - 3, 6, 2);
      return;
    }
    const [measured, estimated] = point;
    const measuredHeight = measured * scale;
    context.fillStyle = colors.measured;
    if (measured || !estimated) context.fillRect(x, baseline - Math.max(2, measuredHeight), barWidth, Math.max(2, measuredHeight));
    if (estimated) {
      context.fillStyle = colors.estimated;
      const estimatedHeight = estimated * scale;
      context.fillRect(x, baseline - measuredHeight - estimatedHeight, barWidth, estimatedHeight);
    }
  });
}

function renderReportChart(chart) {
  const canvas = canvasFactory()(WIDTH * SCALE, HEIGHT * SCALE);
  const c = canvas.getContext('2d');
  c.scale(SCALE, SCALE);
  c.fillStyle = colors.paper;
  c.fillRect(0, 0, WIDTH, HEIGHT);
  c.fillStyle = colors.measured;
  c.fillRect(0, 0, WIDTH, 5);
  write(c, CHART_TITLES[chart.kind], 26, 39, { size: 25 });
  const period = chart.from === chart.to ? chart.from : `${chart.from} — ${chart.to}`;
  write(c, period, 494, 37, { size: 14, color: colors.muted, align: 'right' });

  write(c, '本期用电', 27, 67, { size: 14, color: colors.muted });
  write(c, chart.total.toFixed(2), 25, 106, { size: 39 });
  const totalWidth = c.measureText(chart.total.toFixed(2)).width;
  write(c, 'kWh', 34 + totalWidth, 105, { size: 16, color: colors.muted });
  write(c, '期末余额', 492, 67, { size: 14, color: colors.muted, align: 'right' });
  write(c, chart.balance === null ? '—' : `${chart.balance.toFixed(2)} kWh`, 492, 103, { size: 24, align: 'right' });
  write(c, 'kWh', 25, 127, { size: 13, color: colors.muted });
  drawBars(c, chart);

  const legend = [['实采', colors.measured, 27], ['缺口估算', colors.estimated, 106], ['无有效数据', colors.missing, 219]];
  for (const [label, color, x] of legend) {
    c.fillStyle = color;
    c.fillRect(x, 296, 11, 11);
    write(c, label, x + 17, 307, { size: 13, color: colors.muted });
  }
  return canvas.toBuffer('image/png');
}

module.exports = { renderReportChart };
