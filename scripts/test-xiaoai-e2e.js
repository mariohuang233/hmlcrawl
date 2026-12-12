require('dotenv').config({ path: process.env.LOCAL_ENV_PATH || '.env.local' });
const assert = require('node:assert/strict');
const { randomUUID, createHash } = require('crypto');
const mongoose = require('mongoose');
const AlertState = require('../src/models/AlertState');
const { getConfig, MINUTE } = require('../src/services/xiaoaiAlertPolicy');
const { createSpeaker } = require('../src/services/xiaoaiCloudSpeaker');
const { XiaoaiAlertService } = require('../src/services/xiaoaiAlertService');

async function main() {
  if (!process.argv.includes('--speak')) throw new Error('此验收会真实播报一次；请加 --speak 明确执行');
  const config = { ...getConfig(), enabled: true, meterId: `xiaoai-e2e-${randomUUID()}` };
  const stateId = `xiaoai:${config.meterId}:${createHash('sha256').update(config.target || '').digest('hex').slice(0, 16)}`;
  const realSpeaker = createSpeaker(config);
  let now = new Date();
  let remaining = 0.8;
  let sends = 0;
  const events = [];
  const options = {
    config, clock: () => new Date(now),
    load: async () => ({ latest: { remaining_kwh: remaining, collected_at: now }, readings: [] }),
    speaker: { send: async text => {
      sends++;
      assert.equal(text, '家里还剩不到一度电，记得充值。');
      // Exercise the real sender once without claiming a fictitious low balance.
      return realSpeaker.send('家庭用电提醒端到端测试成功，自动提醒和重启去重功能正在验证。');
    } }
  };
  try {
    await mongoose.connect(process.env.MONGO_URI, { family: 4, serverSelectionTimeoutMS: 15000, connectTimeoutMS: 8000 });
    let service = new XiaoaiAlertService(options);
    const first = await service.check();
    assert.equal(first.status, 'sent');
    events.push('低余额触发后真实设备确认接收');
    const stored = await AlertState.findById(stateId).lean();
    assert.ok(stored.last_sent_at);
    assert.equal(stored.locked_until, null);
    events.push('真实 MongoDB 保存发送时间并释放锁');
    service = new XiaoaiAlertService(options);
    assert.equal((await service.check()).status, 'cooldown');
    assert.equal(sends, 1);
    events.push('新服务实例读取持久状态，不重复播报');
    now = new Date(+now + 10 * MINUTE);
    remaining = 20;
    assert.equal((await service.check()).status, 'clear');
    assert.equal(sends, 1);
    events.push('充值恢复后重新读取并停止');
    console.log(JSON.stringify({ success: true, spoken: sends, checks: events, productionUsageChanged: false }, null, 2));
  } finally {
    if (mongoose.connection.readyState === 1) {
      // This exact random test record was created by this invocation only.
      await AlertState.deleteOne({ _id: stateId });
    }
    await mongoose.disconnect();
  }
}

main().catch(error => { console.error(error.message); process.exitCode = 1; });
