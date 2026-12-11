const test = require('node:test');
const assert = require('node:assert/strict');
const { createHash, randomUUID } = require('node:crypto');
const { mkdtemp, readFile, rm, stat } = require('node:fs/promises');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { exchangeMicoSession, startMicoQrLogin } = require('./xiaoaiMicoAuth');
const { createMicoSpeaker, listMicoSpeakers, saveMicoSession } = require('./xiaoaiMicoSpeaker');

const account = 'https://account.xiaomi.com';
const mina = 'https://api2.mina.mi.com';
const userId = '9007199254740993';
const passToken = randomUUID();
const loginDeviceId = randomUUID();

function passport(value, headers) {
  return new Response(`&&&START&&&${JSON.stringify(value)}`, { headers });
}

async function sessionFixture(t, session) {
  const directory = await mkdtemp(join(tmpdir(), 'hmlcrawl-mico-test-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const file = join(directory, 'session.json');
  await saveMicoSession(file, session);
  return file;
}

test('scans with the Mi Home service, retains cookie state and preserves the Xiaomi user ID', async () => {
  let polls = 0;
  const login = await startMicoQrLogin({
    wait: async () => {},
    fetchImpl: async (url, request) => {
      assert.equal(url.origin, account);
      assert.equal(request.redirect, 'error');
      switch (url.pathname) {
        case '/pass/serviceLogin':
          assert.equal(url.searchParams.get('sid'), 'mijia');
          return passport({ _sign: 'test-sign', qs: '?sid=mijia', callback: `${mina}/sts` }, {
            'Set-Cookie': 'qrSession=test-session'
          });
        case '/longPolling/loginUrl':
          assert.equal(url.searchParams.get('_sign'), 'test-sign');
          assert.match(request.headers.Cookie, /qrSession=test-session/);
          return passport({ code: 0, qr: `${account}/test-image`, lp: `${account}/test-poll` });
        case '/test-image':
          return new Response(new Uint8Array([0x89, 0x50, 0x4e, 0x47]), { headers: { 'Content-Type': 'image/png' } });
        case '/test-poll':
          if (++polls === 1) return new Response('');
          return new Response(`&&&START&&&{"code":0,"userId":${userId},"passToken":"${passToken}"}`);
        default:
          assert.fail(`Unexpected account path: ${url.pathname}`);
      }
    }
  });
  assert.equal((await login.getImage()).extension, 'png');
  const session = await login.complete();
  assert.equal(session.userId, userId);
  assert.ok(session.passToken === passToken);
  assert.match(session.loginDeviceId, /^[0-9A-F]{16}$/);
  assert.equal(polls, 2);
});

test('does not follow a QR polling URL outside Xiaomi account domains', async () => {
  const paths = [];
  await assert.rejects(startMicoQrLogin({ fetchImpl: async url => {
    paths.push(url.pathname);
    if (url.pathname === '/pass/serviceLogin') {
      return passport({ _sign: 'sign', qs: 'query', callback: `${mina}/sts` });
    }
    return passport({ code: 0, qr: `${account}/test-image`, lp: 'https://example.com/poll' });
  } }), /意外的请求地址/);
  assert.deepEqual(paths, ['/pass/serviceLogin', '/longPolling/loginUrl']);
});

test('exchanges for a micoapi token with the original nonce and no account cookie sent to STS', async () => {
  const nonce = '9007199254740993123';
  const token = randomUUID();
  const session = await exchangeMicoSession({ userId, passToken, loginDeviceId }, async (url, request) => {
    if (url.origin === account) {
      assert.equal(url.searchParams.get('sid'), 'micoapi');
      assert.ok(request.headers.Cookie.includes(`passToken=${passToken}`));
      return new Response(`&&&START&&&{"code":0,"userId":${userId},"nonce":${nonce},"ssecurity":"test-secret","location":"${mina}/sts?sid=micoapi"}`);
    }
    assert.equal(url.origin, mina);
    assert.equal(request.headers.Cookie, undefined);
    assert.equal(request.redirect, 'manual');
    assert.equal(url.searchParams.get('clientSign'), createHash('sha1').update(`nonce=${nonce}&test-secret`).digest('base64'));
    return new Response(null, { status: 302, headers: { 'Set-Cookie': `serviceToken=${token}` } });
  });
  assert.ok(session.serviceToken === token);
});

test('lists available speakers and plays text only on the saved target after confirmation', async t => {
  const serviceToken = randomUUID();
  const session = { userId, passToken, loginDeviceId, serviceToken, deviceId: 'chosen-speaker' };
  const file = await sessionFixture(t, session);
  const devices = await listMicoSpeakers(session, async (url, request) => {
    assert.equal(url.pathname, '/admin/v2/device_list');
    assert.equal(request.method, 'GET');
    return Response.json({ code: 0, data: [{ deviceID: 'chosen-speaker', name: '书房' }, { deviceID: 'other-speaker' }] });
  });
  assert.equal(devices.length, 2);

  const replies = [{ code: 0, data: '{"code":-1}' }, { code: 0, data: { code: 0 } }];
  const speak = createMicoSpeaker({ file, fetchImpl: async (url, request) => {
    assert.equal(url.href, `${mina}/remote/ubus`);
    assert.equal(request.redirect, 'error');
    assert.ok(request.headers.Cookie === `userId=${userId}; serviceToken=${serviceToken}`);
    assert.equal(request.body.get('deviceId'), 'chosen-speaker');
    assert.equal(request.body.get('method'), 'text_to_speech');
    assert.equal(request.body.get('path'), 'mibrain');
    assert.deepEqual(JSON.parse(request.body.get('message')), { text: '播报测试。' });
    return Response.json(replies.shift());
  } });
  assert.equal(await speak('播报测试。'), false);
  assert.equal(await speak('播报测试。'), true);
  if (process.platform !== 'win32') assert.equal((await stat(file)).mode & 0o777, 0o600);
});

test('renews an explicitly expired speaker token and retries the same selected speaker once', async t => {
  const expiredToken = randomUUID();
  const newToken = randomUUID();
  const file = await sessionFixture(t, { userId, passToken, loginDeviceId, serviceToken: expiredToken, deviceId: 'chosen-speaker' });
  const requests = [];
  const speak = createMicoSpeaker({ file, fetchImpl: async (url, request) => {
    requests.push(url.pathname);
    if (url.pathname === '/pass/serviceLogin') {
      return passport({ code: 0, ssecurity: 'test-secret', nonce: '42', location: `${mina}/sts` });
    }
    if (url.pathname === '/sts') {
      return new Response('ok', { headers: { 'Set-Cookie': `serviceToken=${newToken}` } });
    }
    assert.equal(request.body.get('deviceId'), 'chosen-speaker');
    if (request.headers.Cookie.includes(expiredToken)) return new Response(null, { status: 401 });
    assert.ok(request.headers.Cookie.includes(newToken));
    return Response.json({ code: 0 });
  } });
  assert.equal(await speak('播报测试。'), true);
  assert.deepEqual(requests, ['/remote/ubus', '/pass/serviceLogin', '/sts', '/remote/ubus']);
  const stored = JSON.parse(await readFile(file, 'utf8'));
  assert.equal(stored.deviceId, 'chosen-speaker');
  assert.ok(stored.serviceToken === newToken);
});
