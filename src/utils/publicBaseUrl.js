function publicBaseUrl(env = process.env) {
  for (const configured of [env.PUBLIC_BASE_URL, env.RAILWAY_PUBLIC_DOMAIN, env.RAILWAY_STATIC_URL]) {
    const value = String(configured || '').trim();
    if (!value) continue;
    try {
      const url = new URL(value.includes('://') ? value : `https://${value}`);
      if (['http:', 'https:'].includes(url.protocol) && !url.username && !url.password) return url.origin;
    } catch {
      // Try the next configured deployment address.
    }
  }
  return null;
}

module.exports = { publicBaseUrl };
