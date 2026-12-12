const { LegacySession } = require('./xiaomiHistoryProbe');
const authStore = require('./xiaomiCloudAuthStore');

const PRO_MODEL = 'xiaomi.wifispeaker.lx06';

// LX06 MIoT v1/v2: service 5 intelligent-speaker, action 1 play-text,
// one string input. Deliberately never use execute-text-directive.
class XiaomiCloudSpeaker {
  constructor(config, options = {}) {
    if (!/^\d+$/.test(config.target || '')) throw new Error('直连小米云需要配置 XIAOAI_DEVICE_ID，请先运行 xiaoai:check -- --list');
    this.config = config;
    this.loadAuth = options.loadAuth || (() => authStore.load());
    this.createSession = options.createSession || (auth => LegacySession.fromAuth(auth, (url, init = {}) => fetch(url, {
      ...init,
      signal: init.signal ? AbortSignal.any([init.signal, AbortSignal.timeout(config.timeoutMs)]) : AbortSignal.timeout(config.timeoutMs)
    })));
  }

  async withSession(run) {
    const auth = await this.loadAuth();
    if (!auth) throw new Error('尚未保存小米云会话，请先在项目米家连接页面登录');
    const session = this.createSession(auth);
    try { return await run(session); } finally { session.destroy(); }
  }

  async findTarget(session) {
    const devices = await session.listDevices();
    const device = devices.find(d => String(d.did) === this.config.target);
    if (!device) throw new Error('当前小米账号下未找到指定音箱');
    if (device.model !== PRO_MODEL) throw new Error('直连适配目前仅验证小爱音箱 Pro（xiaomi.wifispeaker.lx06）协议');
    if (device.isOnline !== true && device.isOnline !== 1) throw new Error('小爱音箱离线或在线状态未确认');
    return device;
  }

  async verify() {
    return this.withSession(async session => {
      const device = await this.findTarget(session);
      return { provider: 'xiaomi-cloud', target: String(device.did), model: device.model, name: device.name, online: true };
    });
  }

  async send(text) {
    if (typeof text !== 'string' || !text.trim() || text.length > 500) throw new Error('小爱播报文本无效');
    return this.withSession(async session => {
      await this.findTarget(session);
      const result = await session.apiPost('miotspec/action', {
        params: { did: this.config.target, siid: 5, aiid: 1, in: [text] }
      });
      // apiPost checks the envelope. A second device-level code must also be 0;
      // HTTP 200/envelope success alone is insufficient confirmation.
      if (!result || result.code !== 0 || String(result.did) !== this.config.target || result.siid !== 5 || result.aiid !== 1) {
        throw new Error(`小爱设备未确认文本播报（code=${result?.code ?? 'missing'}）`);
      }
      return { accepted: true };
    });
  }
}

function createSpeaker(config) {
  if (config.provider === 'xiaomi-cloud') return new XiaomiCloudSpeaker(config);
  const { HomeAssistantSpeaker } = require('./xiaoaiSpeaker');
  return new HomeAssistantSpeaker(config);
}

module.exports = { XiaomiCloudSpeaker, createSpeaker, PRO_MODEL };
