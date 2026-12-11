function createXiaoaiSpeaker({ url, token, entityId, fetchImpl = global.fetch }) {
  const base = new URL(url);
  if (!['http:', 'https:'].includes(base.protocol) || base.username || base.password || base.search || base.hash) {
    throw new Error('小爱播报需要不含凭据和查询参数的 Home Assistant HTTP(S) 地址');
  }
  if (!token?.trim() || !/^media_player\.[a-z0-9_]+$/.test(entityId || '')) {
    throw new Error('请配置 Home Assistant Token 和小爱 media_player 实体');
  }
  base.pathname = base.pathname.replace(/\/?$/, '/');
  const endpoint = new URL('api/services/xiaomi_miot/intelligent_speaker?return_response', base);

  return async function speak(text) {
    try {
      const response = await fetchImpl(endpoint, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token.trim()}`,
          'Content-Type': 'application/json'
        },
        body: JSON.stringify({ entity_id: entityId, text, execute: false }),
        redirect: 'error',
        signal: AbortSignal.timeout(8000)
      });
      if (!response.ok) return false;
      const { service_response: result } = await response.json();
      return result?.code === 0 && !result.error;
    } catch {
      // Transport errors can contain request metadata. The caller logs only delivery status.
      return false;
    }
  };
}

module.exports = { createXiaoaiSpeaker };
