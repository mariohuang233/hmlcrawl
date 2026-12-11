require('dotenv').config({ path: process.env.LOCAL_ENV_PATH || '.env.local' });
const { getConfig } = require('../src/services/xiaoaiAlertPolicy');
const { HomeAssistantSpeaker } = require('../src/services/xiaoaiSpeaker');

async function main() {
  const speaker = new HomeAssistantSpeaker(getConfig());
  console.log(await speaker.verify());
  if (process.argv.includes('--speak')) {
    await speaker.send('这是一条家庭用电语音提醒测试。');
    console.log('Home Assistant 已接收，请在家确认指定音箱实际发声。');
  }
}

main().catch(error => { console.error(error.message); process.exitCode = 1; });
