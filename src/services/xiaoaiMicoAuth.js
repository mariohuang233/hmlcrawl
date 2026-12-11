const { createHash, randomBytes } = require('node:crypto');
const { setTimeout: sleep } = require('node:timers/promises');

const ACCOUNT = 'https://account.xiaomi.com';
const ACCOUNT_AGENT = 'APP/com.xiaomi.mihome APPV/6.0.103 iosPassportSDK/3.9.0 iOS/14.4 miHSTS';
const STS_HOSTS = new Set(['api2.mina.mi.com', 'api.mina.mi.com']);

function checkedUrl(value, allowedHost, base) {
  const url = new URL(value, base);
  if (url.protocol !== 'https:' || url.username || url.password || url.port || !allowedHost(url.hostname)) {
    throw new Error('小米登录返回了意外的请求地址');
  }
  return url;
}

const accountHost = host => host === 'account.xiaomi.com' || host.endsWith('.account.xiaomi.com');

function safeCookie(value) {
  // RFC 6265 cookie-octet, excluding separators and control characters.
  return typeof value === 'string' && /^[\x21\x23-\x2B\x2D-\x3A\x3C-\x5B\x5D-\x7E]+$/.test(value);
}

function responseCookies(response, cookies = new Map()) {
  for (const header of response.headers.getSetCookie()) {
    const match = /^([A-Za-z0-9_-]+)=([^;]*)/.exec(header);
    if (match && safeCookie(match[2])) cookies.set(match[1], match[2]);
  }
  return cookies;
}

function accountJson(text) {
  // Xiaomi can return integers larger than Number.MAX_SAFE_INTEGER.
  return JSON.parse(text.trim().replace(/^&&&START&&&/, ''), (key, value, context) =>
    ['nonce', 'userId', 'cUserId'].includes(key) && typeof value === 'number' ? context.source : value);
}

function serviceLoginUrl(sid) {
  const url = new URL('/pass/serviceLogin', ACCOUNT);
  url.search = new URLSearchParams({ sid, _json: 'true' });
  return url;
}

function cookieHeader(cookies) {
  return [...cookies].map(([key, value]) => `${key}=${value}`).join('; ');
}

async function accountRequest(fetchImpl, url, cookies, timeout = 12_000) {
  const response = await fetchImpl(checkedUrl(url, accountHost), {
    headers: { 'User-Agent': ACCOUNT_AGENT, Cookie: cookieHeader(cookies) },
    redirect: 'error',
    signal: AbortSignal.timeout(timeout)
  });
  if (!response.ok) throw new Error(`小米账号服务拒绝请求（HTTP ${response.status}）`);
  responseCookies(response, cookies);
  return response;
}

async function startMicoQrLogin({ fetchImpl = global.fetch, wait = sleep, now = Date.now } = {}) {
  const loginDeviceId = randomBytes(8).toString('hex').toUpperCase();
  const cookies = new Map([['sdkVersion', '3.8.6'], ['deviceId', loginDeviceId]]);
  const initial = accountJson(await (await accountRequest(fetchImpl, serviceLoginUrl('mijia'), cookies)).text());
  if (![initial._sign, initial.qs, initial.callback].every(value => typeof value === 'string' && value)) {
    throw new Error('无法取得小米扫码登录参数');
  }
  const login = new URL('/longPolling/loginUrl', ACCOUNT);
  login.search = new URLSearchParams({
    _qrsize: '300', sid: 'mijia', _json: 'true', _sign: initial._sign,
    qs: initial.qs, callback: initial.callback, _dc: String(now())
  });
  const qr = accountJson(await (await accountRequest(fetchImpl, login, cookies)).text());
  if (qr.code !== 0 || !qr.qr || !qr.lp) throw new Error('无法创建小米扫码会话');
  const imageUrl = checkedUrl(qr.qr, accountHost);
  const pollUrl = checkedUrl(qr.lp, accountHost);
  const deadline = now() + 1000 * Math.min(300, Math.max(30, Number(qr.timeout) || 180));

  async function getImage() {
    const response = await accountRequest(fetchImpl, imageUrl, cookies);
    const type = response.headers.get('content-type')?.split(';')[0];
    if (type !== 'image/png' && type !== 'image/jpeg') throw new Error('小米验证码图片格式无法识别');
    const image = Buffer.from(await response.arrayBuffer());
    if (!image.length || image.length > 2 * 1024 * 1024) throw new Error('小米验证码图片无效');
    return { image, extension: type === 'image/png' ? 'png' : 'jpg' };
  }

  async function complete() {
    while (now() < deadline) {
      let response;
      try {
        response = await accountRequest(fetchImpl, pollUrl, cookies, Math.min(35_000, deadline - now()));
      } catch (error) {
        if (error.name === 'TimeoutError') continue;
        throw error;
      }
      const text = await response.text();
      if (!text.trim()) {
        await wait(750);
        continue;
      }
      const result = accountJson(text);
      if (result.notificationUrl || result.captchaUrl || result.securityStatus === 16) {
        throw new Error('小米需要额外验证，请在小米账号界面完成后重试');
      }
      if (result.code !== 0) throw new Error('小米未确认扫码登录，请重新扫码');
      if (/^\d+$/.test(result.userId || '') && safeCookie(result.passToken)) {
        return {
          userId: result.userId,
          passToken: result.passToken,
          loginDeviceId: cookies.get('deviceId') || loginDeviceId,
          ...(safeCookie(result.cUserId) ? { cUserId: result.cUserId } : {})
        };
      }
      await wait(750);
    }
    throw new Error('小米扫码已过期，请重新扫码');
  }

  return { getImage, complete };
}

async function exchangeMicoSession(session, fetchImpl = global.fetch) {
  if (!/^\d+$/.test(session.userId) || !safeCookie(session.passToken) || !safeCookie(session.loginDeviceId)) {
    throw new Error('小爱扫码会话无效，请重新扫码');
  }
  const cookies = new Map([
    ['sdkVersion', '3.8.6'], ['deviceId', session.loginDeviceId],
    ['userId', session.userId], ['passToken', session.passToken]
  ]);
  if (safeCookie(session.cUserId)) cookies.set('cUserId', session.cUserId);
  const response = await accountRequest(fetchImpl, serviceLoginUrl('micoapi'), cookies);
  const auth = accountJson(await response.text());
  if (auth.code !== 0 || !auth.location || !auth.nonce || !auth.ssecurity ||
      (auth.userId && auth.userId !== session.userId)) {
    throw new Error('小米未签发音箱会话，请重新扫码');
  }

  const stsHost = host => STS_HOSTS.has(host);
  let url = checkedUrl(auth.location, stsHost);
  url.searchParams.set('clientSign', createHash('sha1').update(`nonce=${auth.nonce}&${auth.ssecurity}`).digest('base64'));
  for (let hop = 0; hop < 5; hop++) {
    const reply = await fetchImpl(url, {
      headers: { 'User-Agent': ACCOUNT_AGENT },
      redirect: 'manual',
      signal: AbortSignal.timeout(8000)
    });
    const serviceToken = responseCookies(reply).get('serviceToken');
    if (serviceToken && reply.status < 400) {
      return {
        ...session,
        passToken: safeCookie(auth.passToken) ? auth.passToken : cookies.get('passToken'),
        serviceToken
      };
    }
    const next = reply.headers.get('location');
    if (!next || reply.status < 300 || reply.status >= 400) break;
    url = checkedUrl(next, stsHost, url);
  }
  throw new Error('小米未签发音箱令牌，请重新扫码');
}

module.exports = { safeCookie, startMicoQrLogin, exchangeMicoSession };
