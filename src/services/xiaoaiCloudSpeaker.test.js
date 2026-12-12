const test = require('node:test');
const assert = require('node:assert/strict');
const { XiaomiCloudSpeaker, createSpeaker, PRO_MODEL } = require('./xiaoaiCloudSpeaker');
const { getConfig } = require('./xiaoaiAlertPolicy');
const { LegacySession } = require('./xiaomiHistoryProbe');

const config = () => getConfig({ XIAOAI_PROVIDER: 'xiaomi-cloud', XIAOAI_DEVICE_ID: '12345' });
function fixture() {
  const f = { destroyed: 0, authLoads: 0, calls: [],
    devices: [{ did: '12345', model: PRO_MODEL, name: '音箱', isOnline: true }],
    result: { did: '12345', siid: 5, aiid: 1, code: 0 } };
  f.speaker = new XiaomiCloudSpeaker(config(), {
    loadAuth: async () => { f.authLoads++; return { test: true }; },
    createSession: () => ({
      listDevices: async () => f.devices,
      apiPost: async (...args) => { f.calls.push(args); return f.result; },
      destroy: () => { f.destroyed++; }
    })
  });
  return f;
}

test('cloud provider needs no HA credentials and submits only the Pro text playback action', async () => {
  const f = fixture();
  assert.equal(config().target, '12345');
  assert.ok(createSpeaker(config()) instanceof XiaomiCloudSpeaker);
  assert.deepEqual(await f.speaker.send('请充值'), { accepted: true });
  assert.deepEqual(f.calls, [['miotspec/action', { params: { did: '12345', siid: 5, aiid: 1, in: ['请充值'] } }]]);
  assert.equal(f.destroyed, 1);
  assert.equal(f.authLoads, 1);
});

test('cloud verification is read-only and reloads the saved session after reauthorization', async () => {
  const f = fixture();
  assert.equal((await f.speaker.verify()).model, PRO_MODEL);
  assert.equal(f.calls.length, 0);
  await f.speaker.verify();
  assert.equal(f.authLoads, 2);
  assert.equal(f.destroyed, 2);
});

test('cloud refuses missing, offline, unknown-online and unsupported devices without sending', async () => {
  for (const device of [null, { isOnline: false }, { isOnline: undefined }, { model: 'xiaomi.wifispeaker.other' }]) {
    const f = fixture();
    f.devices = device ? [{ ...f.devices[0], ...device }] : [];
    await assert.rejects(f.speaker.send('测试'));
    assert.equal(f.calls.length, 0);
    assert.equal(f.destroyed, 1);
  }
  const missing = new XiaomiCloudSpeaker(config(), { loadAuth: async () => null });
  await assert.rejects(missing.send('测试'), /登录/);
});

test('cloud requires a matching successful device acknowledgement, not just an HTTP success', async () => {
  for (const change of [{ code: -704220025 }, { code: undefined }, { did: 'another' }, { siid: 6 }, { aiid: 5 }]) {
    const f = fixture();
    Object.assign(f.result, change);
    await assert.rejects(f.speaker.send('测试'), /未确认/);
    assert.equal(f.destroyed, 1);
  }
  const f = fixture();
  f.result = null;
  await assert.rejects(f.speaker.send('测试'), /未确认/);
});

test('cloud validates provider, explicit target and text', async () => {
  assert.throws(() => getConfig({ XIAOAI_PROVIDER: 'unknown' }), /接入方式/);
  assert.throws(() => new XiaomiCloudSpeaker({ ...config(), target: null }), /DEVICE_ID/);
  const f = fixture();
  await assert.rejects(f.speaker.send(''), /文本/);
  await assert.rejects(f.speaker.send('a'.repeat(501)), /文本/);
  assert.equal(f.authLoads, 0);
});

test('shared-home inventory exposes speakers while keeping the energy target filter unchanged', async t => {
  const session = new LegacySession('', '');
  t.mock.method(session, 'apiPost', async path => {
    if (path === 'home/device_list') return { list: [{ did: 'plug', model: 'cuco.plug.v3' }] };
    if (path === 'v2/homeroom/gethome_merged') return { homelist: [{ id: 'home', uid: '123' }] };
    if (path === 'v2/home/home_device_list') return {
      device_info: [{ did: '12345', model: PRO_MODEL, isOnline: true }], has_more: false
    };
    throw new Error('Unexpected inventory request');
  });
  assert.equal((await session.listDevices()).length, 2);
  const energy = await session.targetDevices();
  assert.equal(energy.scannedCount, 2);
  assert.deepEqual(energy.targets.map(d => d.did), ['plug']);
  session.destroy();
});
