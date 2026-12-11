const { randomBytes } = require('node:crypto');
const { mkdtemp, readFile, rename, rm, writeFile } = require('node:fs/promises');
const { homedir } = require('node:os');
const { dirname, join, resolve } = require('node:path');
const { safeCookie, exchangeMicoSession } = require('./xiaoaiMicoAuth');

const MINA = 'https://api2.mina.mi.com';
const MINA_AGENT = 'MiHome/6.0.103 (com.xiaomi.mihome; build:6.0.103.1; iOS 14.4.0) Alamofire/6.0.103 MICO/iOSApp/appStore/6.0.103';

function micoSessionFile(env = process.env) {
  return resolve(env.XIAOAI_MICO_SESSION_FILE || join(homedir(), '.hmlcrawl-xiaoai.json'));
}

function validSpeakerId(value) {
  return typeof value === 'string' && /^[\w-]{1,128}$/.test(value);
}

async function readMicoSession(file) {
  const session = JSON.parse(await readFile(file, 'utf8'));
  if (!/^\d+$/.test(session?.userId) || !safeCookie(session.serviceToken) || !validSpeakerId(session.deviceId)) {
    throw new Error('小爱音箱会话或设备无效，请重新扫码');
  }
  return session;
}

async function saveMicoSession(file, session) {
  const directory = await mkdtemp(join(dirname(file), '.hmlcrawl-xiaoai-'));
  const temporary = join(directory, 'session.json');
  try {
    await writeFile(temporary, JSON.stringify(session), { flag: 'wx', mode: 0o600 });
    await rename(temporary, file);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

async function minaRequest(fetchImpl, path, session, params, method = 'GET') {
  if (!/^\d+$/.test(session.userId) || !safeCookie(session.serviceToken)) {
    throw new Error('小爱音箱会话无效，请重新扫码');
  }
  const url = new URL(path, MINA);
  const form = new URLSearchParams({ ...params, requestId: `app_ios_${randomBytes(15).toString('hex')}` });
  const headers = {
    'User-Agent': MINA_AGENT,
    Cookie: `userId=${session.userId}; serviceToken=${session.serviceToken}`
  };
  if (method === 'GET') url.search = form.toString();
  const response = await fetchImpl(url, {
    method, headers, body: method === 'POST' ? form : undefined,
    redirect: 'error', signal: AbortSignal.timeout(8000)
  });
  if (response.status === 401 || response.status === 403) return { expired: true };
  if (!response.ok) return {};
  const result = await response.json();
  return {
    expired: result?.code === 401 || (result?.code !== 0 && /auth|service.?token/i.test(result?.message || '')),
    accepted: result?.code === 0,
    data: result?.data
  };
}

async function listMicoSpeakers(session, fetchImpl = global.fetch) {
  const result = await minaRequest(fetchImpl, '/admin/v2/device_list', session, { master: '0' });
  if (!result.accepted || !Array.isArray(result.data)) throw new Error('小米未返回音箱列表');
  return result.data.filter(device => validSpeakerId(device?.deviceID));
}

function createMicoSpeaker({ file, fetchImpl = global.fetch }) {
  async function send(session, text) {
    return minaRequest(fetchImpl, '/remote/ubus', session, {
      deviceId: session.deviceId,
      path: 'mibrain',
      method: 'text_to_speech',
      message: JSON.stringify({ text })
    }, 'POST');
  }

  return async function speak(text) {
    try {
      let session = await readMicoSession(file);
      let reply = await send(session, text);
      if (reply.expired) {
        session = await exchangeMicoSession(session, fetchImpl);
        await saveMicoSession(file, session);
        reply = await send(session, text);
      }
      if (!reply.accepted || reply.data === false) return false;
      const detail = typeof reply.data === 'string' && reply.data.trimStart().startsWith('{')
        ? JSON.parse(reply.data)
        : reply.data;
      return (detail?.code == null || detail.code === 0) && !detail?.error;
    } catch {
      // Keep cookies, URLs containing signatures, and upstream response bodies out of logs.
      return false;
    }
  };
}

module.exports = { createMicoSpeaker, listMicoSpeakers, micoSessionFile, saveMicoSession };
