class HomeAssistantSpeaker {
  constructor(config, request = fetch) {
    this.config = config;
    this.request = request;
    const { baseUrl, token, target, service, ttsEntity } = config;
    if (!baseUrl || !token || !target) throw new Error('小爱提醒缺少 HA 地址、令牌或音箱实体');
    const url = new URL(baseUrl);
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
      throw new Error('小爱 HA 地址必须是无凭据、无查询参数的 HTTP(S) URL');
    }
    if (!['xiaomi_miot.intelligent_speaker', 'tts.speak'].includes(service)) {
      throw new Error('小爱播报支持 xiaomi_miot.intelligent_speaker 或 tts.speak');
    }
    if (!/^media_player\.[\w]+$/.test(target)) throw new Error('小爱目标必须是 media_player 实体');
    if (service === 'tts.speak' && !/^tts\.[\w]+$/.test(ttsEntity || '')) throw new Error('tts.speak 缺少 TTS 实体');
  }

  async call(path, body) {
    const response = await this.request(`${this.config.baseUrl}/api/${path}`, {
      method: body ? 'POST' : 'GET',
      headers: { Authorization: `Bearer ${this.config.token}`, 'Content-Type': 'application/json' },
      ...(body ? { body: JSON.stringify(body) } : {}),
      signal: AbortSignal.timeout(this.config.timeoutMs),
      redirect: 'error'
    });
    if (!response.ok) throw new Error(`Home Assistant HTTP ${response.status}`);
    return response.json();
  }

  async verify() {
    const services = await this.call('services');
    const [domain, name] = this.config.service.split('.');
    if (!Array.isArray(services) || !services.some(s => s.domain === domain && s.services?.[name])) {
      throw new Error('Home Assistant 未提供配置的文本播报服务');
    }
    const state = await this.call(`states/${encodeURIComponent(this.config.target)}`);
    if (!state?.entity_id || ['unknown', 'unavailable'].includes(state.state)) throw new Error('目标音箱离线或不存在');
    if (this.config.service === 'tts.speak') {
      const tts = await this.call(`states/${encodeURIComponent(this.config.ttsEntity)}`);
      if (!tts?.entity_id || ['unknown', 'unavailable'].includes(tts.state)) throw new Error('TTS 实体不可用');
    }
    return { target: state.entity_id, service: this.config.service };
  }

  async send(text) {
    await this.verify();
    const { service, target, ttsEntity } = this.config;
    const body = service === 'tts.speak'
      ? { entity_id: ttsEntity, media_player_entity_id: target, message: text }
      : { entity_id: target, text, execute: false, silent: false, throw: true };
    const result = await this.call(`services/${service.replace('.', '/')}`, body);
    if (!Array.isArray(result)) throw new Error('Home Assistant 未返回有效的服务接收响应');
    // A successful synchronous service response confirms acceptance, not audibility.
    return { accepted: true };
  }
}

module.exports = { HomeAssistantSpeaker };
