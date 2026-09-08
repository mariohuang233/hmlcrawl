const test = require('node:test');
const assert = require('node:assert/strict');
const { diagnoseStaleSource } = require('./dataFreshnessMonitor');

test('distinguishes a stopped mobile process from a live fetch failure', () => {
  const now = new Date('2026-09-08T13:40:00Z');
  assert.match(diagnoseStaleSource(null, now), /未收到移动端心跳/);
  assert.match(diagnoseStaleSource({
    last_heartbeat_at: new Date('2026-09-08T13:20:00Z'), status: 'alive'
  }, now), /进程可能被停止或冻结/);
  assert.match(diagnoseStaleSource({
    last_heartbeat_at: new Date('2026-09-08T13:38:00Z'), status: 'fetch_failed', detail: 'timeout'
  }, now), /读取电表网站失败：timeout/);
});
