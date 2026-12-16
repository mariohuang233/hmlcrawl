const test = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { EventEmitter } = require('node:events');
const https = require('node:https');
const AlertState = require('../models/AlertState');
const CrawlerLog = require('../models/CrawlerLog');
const ReportDelivery = require('../models/ReportDelivery');
const alerter = require('../utils/alerter');
const { crawlerLogger } = require('../utils/logger');
const { processReading } = require('./batteryAlertService');
const { deliverReport } = require('./reportNotificationService');

function setEnv(t, name, value) {
  const previous = process.env[name];
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
  t.after(() => {
    if (previous === undefined) delete process.env[name];
    else process.env[name] = previous;
  });
}

function mockServerChan(t, extra = 'different') {
  const primaryKey = randomUUID();
  const extraKey = extra === 'same' ? primaryKey : extra === 'different' ? randomUUID() : undefined;
  setEnv(t, 'SERVER_CHAN_KEY', primaryKey);
  setEnv(t, 'SERVER_CHAN_EXTRA_KEY', extraKey);

  const calls = [];
  const failures = { primary: 0, extra: 0 };
  const logs = [];
  for (const level of ['info', 'warn', 'error']) {
    t.mock.method(crawlerLogger, level, message => logs.push(String(message)));
  }
  const setTimeout = global.setTimeout;
  t.mock.method(global, 'setTimeout', (callback, delay, ...args) => {
    if (delay === 2000) {
      queueMicrotask(() => callback(...args));
      return;
    }
    return setTimeout(callback, delay, ...args);
  });
  t.mock.method(https, 'request', (options, respond) => {
    assert.equal(options.hostname, 'sctapi.ftqq.com');
    const recipient = options.path === `/${primaryKey}.send` ? 'primary'
      : extraKey && options.path === `/${extraKey}.send` ? 'extra' : null;
    assert.ok(recipient, 'request must use one of the configured recipients');

    const request = new EventEmitter();
    request.end = body => {
      const { title, desp } = JSON.parse(body);
      calls.push({
        recipient, title, hasAuthorizationLink: desp.includes('/history-probe/access/'),
        chartUrl: desp.match(/!\[[^\]]+\]\((https:\/\/[^)]+)\)/)?.[1]
      });
      const failed = failures[recipient] > 0;
      if (failed) failures[recipient] -= 1;
      queueMicrotask(() => {
        const response = new EventEmitter();
        response.statusCode = failed ? 503 : 200;
        respond(response);
        response.emit('data', JSON.stringify(failed
          ? { code: 1, message: options.path }
          : { code: 0 }));
        response.emit('end');
      });
    };
    return request;
  });
  t.after(() => {
    const keys = [primaryKey, extraKey].filter(Boolean);
    assert.ok(!logs.some(log => keys.some(key => log.includes(key))), 'SendKeys must stay out of logs');
  });

  return { calls, failures };
}

function mockDeliveryState(t) {
  const alerts = new Map();
  const reports = new Map();
  t.mock.method(CrawlerLog, 'addLog', async () => {});
  t.mock.method(AlertState, 'updateOne', async ({ _id }, { $set, $setOnInsert }) => {
    if (!alerts.has(_id)) alerts.set(_id, { ...$setOnInsert });
    Object.assign(alerts.get(_id), $set);
  });
  t.mock.method(AlertState, 'findOneAndUpdate', async ({ _id, $and }, { $set }) => {
    const state = alerts.get(_id);
    const cutoff = $and[0].$or[1].last_sent_at.$lte;
    if ((state.last_sent_at && state.last_sent_at > cutoff) || state.locked_until > new Date()) return null;
    Object.assign(state, $set);
    return { ...state };
  });
  t.mock.method(ReportDelivery, 'updateOne', async ({ _id, lock_token }, { $set, $setOnInsert }) => {
    if (!reports.has(_id)) reports.set(_id, { ...$setOnInsert });
    const report = reports.get(_id);
    if (lock_token && report.lock_token !== lock_token) return { modifiedCount: 0 };
    Object.assign(report, $set);
    return { modifiedCount: 1 };
  });
  t.mock.method(ReportDelivery, 'findOneAndUpdate', ({ _id }, { $set }) => ({
    async lean() {
      const report = reports.get(_id);
      if (report.status === 'sent' || report.locked_until > new Date()) return null;
      Object.assign(report, $set);
      return { ...report };
    }
  }));
}

function dailyReport() {
  return {
    reportType: 'daily',
    meterId: 'test-meter',
    periodKey: '2026-12-10',
    buildReport: async () => ({ title: '用电日报', message: '用电日报正文' })
  };
}

function lowBalanceReading() {
  return { remainingKwh: 0.45, meterId: randomUUID(), source: 'cloud-crawler' };
}

for (const [extra, recipients] of [
  ['absent', ['primary']],
  ['different', ['extra', 'primary']],
  ['same', ['primary']]
]) {
  test(`sends both eligible notifications with ${extra} extra configuration`, async t => {
    const { calls } = mockServerChan(t, extra);
    mockDeliveryState(t);

    const daily = dailyReport();
    daily.buildReport = t.mock.fn(daily.buildReport);
    assert.equal((await deliverReport(daily)).sent, true);
    assert.equal(daily.buildReport.mock.callCount(), 1);
    assert.equal((await processReading(lowBalanceReading())).status, 'sent');

    for (const title of [/用电日报/, /电量不足/]) {
      assert.deepEqual(calls.filter(call => title.test(call.title)).map(call => call.recipient).sort(), recipients);
    }
  });
}

test('retries only the failed recipient and delivers the same chart to both', async t => {
  const { calls, failures } = mockServerChan(t);
  setEnv(t, 'PUBLIC_BASE_URL', 'https://dashboard.example.com');
  setEnv(t, 'REPORT_CHART_SECRET', randomUUID());
  mockDeliveryState(t);
  failures.extra = 1;

  const daily = dailyReport();
  const buildReport = daily.buildReport;
  daily.buildReport = async () => ({
    ...await buildReport(),
    chart: { kind: 'daily', from: '2026-12-10', to: '2026-12-10', total: 1, balance: null, series: [[1, 0]] }
  });
  assert.equal((await deliverReport(daily)).sent, true);
  assert.deepEqual(calls.map(call => call.recipient).sort(), ['extra', 'extra', 'primary']);
  assert.match(calls[0].chartUrl, /^https:\/\/dashboard\.example\.com\/api\/report-charts\/.+\.png$/);
  assert.ok(calls.every(call => call.chartUrl === calls[0].chartUrl));
  assert.equal((await deliverReport(dailyReport())).status, 'duplicate_or_locked');
  assert.equal(calls.length, 3);
});

for (const recipient of ['primary', 'extra']) {
  test(`a later delivery retries only ${recipient} after its initial attempts fail`, async t => {
    t.mock.timers.enable({ apis: ['Date'], now: new Date('2026-12-11T08:00:00Z') });
    const { calls, failures } = mockServerChan(t);
    mockDeliveryState(t);
    failures[recipient] = 4;

    const daily = dailyReport();
    const reading = lowBalanceReading();
    assert.equal((await deliverReport(daily)).sent, true);
    assert.equal((await processReading(reading)).status, 'sent');
    const initial = calls.length;
    assert.equal(initial, 6);

    // Keep the successful path in its existing cooldown, but allow the failed path's short throttle to expire.
    t.mock.timers.tick(5 * 60 * 1000 + 1);
    assert.equal((await deliverReport(daily)).sent, true);
    assert.equal((await processReading(reading)).status, 'sent');
    assert.deepEqual(calls.slice(initial).map(call => call.recipient), [recipient, recipient]);
    assert.equal((await processReading(reading)).status, 'cooldown');
    assert.equal((await deliverReport(daily)).status, 'duplicate_or_locked');
    assert.equal(calls.length, initial + 2);
  });
}

test('weekly and monthly reports and crawler alerts go to the primary recipient', async t => {
  const { calls } = mockServerChan(t);
  mockDeliveryState(t);
  for (const reportType of ['weekly', 'monthly']) {
    assert.equal((await deliverReport({ ...dailyReport(), reportType })).sent, true);
  }
  assert.equal(await alerter.alertCrawlFailed({}), true);
  assert.deepEqual(calls.map(call => call.recipient), ['primary', 'primary', 'primary']);
});

test('both Xiaomi authorization links go to the primary recipient', async t => {
  const { calls } = mockServerChan(t);
  setEnv(t, 'PUBLIC_BASE_URL', 'https://dashboard.example.com');
  setEnv(t, 'XIAOMI_REAUTH_SECRET', randomUUID());
  const setInterval = global.setInterval;
  const intervalMock = t.mock.method(global, 'setInterval', (...args) => setInterval(...args).unref());
  const router = require('../api/routes');
  intervalMock.mock.restore();
  const { XiaomiEnergySync } = require('./xiaomiEnergySync');
  const cloudAuth = require('./xiaomiCloudAuthStore');
  const { LegacySession } = require('./xiaomiHistoryProbe');
  t.mock.method(cloudAuth, 'load', async () => ({}));
  t.mock.method(cloudAuth, 'status', async () => ({}));
  t.mock.method(cloudAuth, 'markReauthRequired', async () => {});
  t.mock.method(cloudAuth, 'claimReauthAlert', async () => true);
  t.mock.method(LegacySession, 'fromAuth', () => ({
    async readEnergy() {
      throw Object.assign(new Error('session expired'), { kind: 'credentials' });
    },
    destroy() {}
  }));

  const { route } = router.stack.find(layer => layer.route?.path === '/xiaomi/history-probe/request-access');
  const status = await new Promise((resolve, reject) => {
    route.dispatch({ method: 'POST' }, {
      statusCode: 200,
      status(code) { this.statusCode = code; return this; },
      send() { resolve(this.statusCode); },
      json() { resolve(this.statusCode); }
    }, reject);
  });
  assert.equal(status, 200);
  await assert.rejects(new XiaomiEnergySync().sync(), /session expired/);
  assert.deepEqual(calls.map(({ recipient, title, hasAuthorizationLink }) => [recipient, title, hasAuthorizationLink]), [
    ['primary', '米家安全授权链接', true],
    ['primary', '米家授权已过期', true]
  ]);
});
