const { mkdtemp, rm, writeFile } = require('node:fs/promises');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { createInterface } = require('node:readline/promises');
const { stdin, stdout } = require('node:process');
require('dotenv').config({ path: process.env.LOCAL_ENV_PATH || '.env.local' });

const { startMicoQrLogin, exchangeMicoSession } = require('../src/services/xiaoaiMicoAuth');
const {
  createMicoSpeaker, listMicoSpeakers, micoSessionFile, saveMicoSession
} = require('../src/services/xiaoaiMicoSpeaker');

async function main() {
  const file = micoSessionFile();
  if (process.argv[2] === '--test') {
    const speak = createMicoSpeaker({ file });
    const accepted = await speak('小爱低电量提醒测试。');
    console.log(accepted ? '音箱接口已确认接收测试播报。' : '音箱接口未确认播报，请检查音箱在线状态或重新扫码。');
    return accepted ? 0 : 1;
  }
  if (!stdin.isTTY) throw new Error('请在家庭端的交互式终端完成扫码');

  const login = await startMicoQrLogin();
  const { image, extension } = await login.getImage();
  const directory = await mkdtemp(join(tmpdir(), 'hmlcrawl-xiaoai-'));
  let credentials;
  try {
    const qr = join(directory, `xiaomi-scan.${extension}`);
    await writeFile(qr, image, { flag: 'wx', mode: 0o600 });
    console.log(`请打开此电脑上的二维码图片，再用绑定音箱的米家账号扫码并确认登录。\n${qr}`);
    credentials = await login.complete();
  } finally {
    await rm(directory, { recursive: true, force: true });
  }

  const session = await exchangeMicoSession(credentials);
  const devices = await listMicoSpeakers(session);
  if (!devices.length) throw new Error('该账号没有可用的小爱音箱');
  devices.forEach((device, index) => {
    const label = JSON.stringify(String(device.name || '小爱音箱'));
    const model = JSON.stringify(String(device.hardware || '型号未返回'));
    console.log(`${index + 1}. ${label}（${model}）`);
  });
  const terminal = createInterface({ input: stdin, output: stdout });
  try {
    const index = Number(await terminal.question('请输入要接收提醒的音箱编号：')) - 1;
    if (!Number.isInteger(index) || !devices[index]) throw new Error('音箱编号无效，请重新运行');
    await saveMicoSession(file, { ...session, deviceId: devices[index].deviceID });
    console.log('已在家庭端保存指定音箱的授权。可使用 npm run xiaoai:setup -- --test 验证播报。');
  } finally {
    terminal.close();
  }
  return 0;
}

main().then(code => { process.exitCode = code; }).catch(error => {
  // Show local setup instructions while suppressing network errors that may contain credentials.
  console.error(/^(小米|小爱|无法|请在|该账号|音箱编号)/.test(error.message)
    ? error.message : '小爱接入失败，请检查家庭端网络、本地文件权限和扫码状态。');
  process.exitCode = 1;
});
