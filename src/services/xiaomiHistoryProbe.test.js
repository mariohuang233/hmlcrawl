const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const { LegacySession, _test } = require('./xiaomiHistoryProbe');

test('RC4 codec discards the Xiaomi prefix stream and round-trips bytes', () => {
  const key = crypto.randomBytes(32);
  const plaintext = Buffer.from('{"code":0,"result":[]}');
  const encrypted = _test.rc4(key, plaintext);
  assert.notDeepEqual(encrypted, plaintext);
  assert.deepEqual(_test.rc4(key, encrypted), plaintext);
});

test('extracts numeric energy values from Xiaomi stored JSON formats', () => {
  assert.equal(_test.parseStoredValue('[400]'), 400);
  assert.equal(_test.parseStoredValue('[[600]]'), 600);
  assert.equal(_test.parseStoredValue('0.6'), 0.6);
  assert.equal(_test.parseStoredValue('not-a-number'), null);
});

test('extracts the first daily statistic and uses Beijing midnight', () => {
  assert.equal(_test.parseStatisticsValue('[40,999]'), 40);
  assert.equal(_test.parseStatisticsValue('[60]'), 60);
  assert.equal(
    _test.beijingTodayStartSeconds(Date.parse('2026-08-11T14:30:00Z')),
    Date.parse('2026-08-10T16:00:00Z') / 1000
  );
});

test('signed nonce follows SHA-256 over decoded security and nonce', () => {
  const security = Buffer.from('security').toString('base64');
  const nonce = Buffer.from('123456789012').toString('base64');
  const expected = crypto.createHash('sha256')
    .update(Buffer.concat([Buffer.from('security'), Buffer.from('123456789012')]))
    .digest('base64');
  assert.equal(_test.signedNonce(security, nonce), expected);
});

test('normalizes current Xiaomi phone and email verification pages to identity list', () => {
  for (const page of ['authStart', 'verifyPhone', 'verifyEmail']) {
    assert.equal(
      _test.identityListUrl(`https://account.xiaomi.com/fe/service/identity/${page}?sid=xiaomiio&context=abc`),
      'https://account.xiaomi.com/identity/list?sid=xiaomiio&context=abc'
    );
  }
  assert.equal(_test.identityListUrl('https://example.com/fe/service/identity/verifyPhone?context=abc'), null);
  assert.equal(_test.identityListUrl('https://account.xiaomi.com/fe/service/account/home'), null);
});

test('keeps the signing key from the Xiaomi verification redirect until STS sets the session cookies', async () => {
  const signingKey = Buffer.from('verified-session-secret').toString('base64');
  const account = 'https://account.xiaomi.com';
  const redirect = (location, headers = {}) => new Response(null, {
    status: 302,
    headers: { ...headers, Location: location }
  });
  const calls = [];
  const session = new LegacySession('test-user', 'test-password', async (url, options) => {
    const { pathname } = new URL(url);
    calls.push(pathname);
    assert.equal(options.redirect, 'manual');
    switch (pathname) {
      case '/pass/serviceLogin':
        return Response.json({ _sign: 'test-sign' });
      case '/pass/serviceLoginAuth2':
        return Response.json({
          code: 81003,
          notificationUrl: '/fe/service/identity/verifyPhone?sid=xiaomiio&context=test'
        });
      case '/identity/list':
        return Response.json({ options: [4] }, { headers: { 'Set-Cookie': 'identity_session=test-session' } });
      case '/identity/auth/verifyPhone':
        assert.equal(options.body.get('ticket'), '123456');
        assert.match(options.headers.get('cookie'), /identity_session=test-session/);
        return Response.json({ code: 0, location: `${account}/identity/result/check?context=test` });
      case '/identity/result/check':
        return redirect('/pass/serviceLoginAuth2/end?context=test');
      case '/pass/serviceLoginAuth2/end':
        return redirect('https://sts.api.io.mi.com/sts?context=test', {
          'Extension-Pragma': JSON.stringify({ ssecurity: signingKey })
        });
      case '/sts':
        return new Response('ok', { headers: [
          ['Set-Cookie', 'serviceToken=test-service-token'],
          ['Set-Cookie', 'userId=1234']
        ] });
      default:
        assert.fail(`Unexpected Xiaomi request path: ${pathname}`);
    }
  });

  assert.equal((await session.login()).status, 'verification');
  assert.deepEqual(await session.loginWithTicket('123456'), { status: 'authenticated' });
  const { ssecurity, serviceToken, userId } = session.exportAuth();
  assert.deepEqual({ ssecurity, serviceToken, userId }, {
    ssecurity: signingKey, serviceToken: 'test-service-token', userId: '1234'
  });
  assert.equal(calls.filter(path => path === '/pass/serviceLogin').length, 1);
});

test('recognizes an expired Xiaomi service token hidden behind HTTP 426', async () => {
  const session = LegacySession.fromAuth({
    deviceId: 'device-id',
    userId: 'user-id',
    ssecurity: Buffer.from('security').toString('base64'),
    serviceToken: 'expired-token'
  }, async () => new Response('{"code":0,"message":"SERVICETOKEN_EXPIRED"}', {
    status: 426,
    headers: { 'Content-Type': 'application/json' }
  }));

  await assert.rejects(
    () => session.apiPost('home/device_list', {}),
    error => error.kind === 'credentials'
      && error.code === 'SERVICETOKEN_EXPIRED'
      && error.message === '米家登录已过期，请重新连接'
  );
});
