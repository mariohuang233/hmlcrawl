require('dotenv').config({ path: process.env.LOCAL_ENV_PATH || '.env.local' });
const { getConfig } = require('../src/services/xiaoaiAlertPolicy');
const mongoose = require('mongoose');
const { createSpeaker, PRO_MODEL } = require('../src/services/xiaoaiCloudSpeaker');
const authStore = require('../src/services/xiaomiCloudAuthStore');
const { LegacySession } = require('../src/services/xiaomiHistoryProbe');

async function main() {
  const config = getConfig();
  try {
    if (config.provider === 'xiaomi-cloud' || process.argv.includes('--list')) {
      await mongoose.connect(process.env.MONGO_URI, { family: 4, serverSelectionTimeoutMS: 15000, connectTimeoutMS: 8000 });
    }
    if (process.argv.includes('--list')) {
      const auth = await authStore.load();
      if (!auth) throw new Error('请先在项目米家连接页面登录小米账号');
      const session = LegacySession.fromAuth(auth);
      try {
        const devices = await session.listDevices();
        console.log(devices.filter(d => d.model === PRO_MODEL).map(d => ({
          did: d.did, name: d.name, model: d.model, online: d.isOnline
        })));
      } finally { session.destroy(); }
      return;
    }
    const speaker = createSpeaker(config);
    console.log(await speaker.verify());
    if (process.argv.includes('--speak')) {
      await speaker.send('这是一条家庭用电语音提醒测试。');
      console.log('播报接口已确认接收，请在家确认指定音箱实际发声。');
    }
  } finally {
    await mongoose.disconnect();
  }
}

main().catch(error => { console.error(error.message); process.exitCode = 1; });
