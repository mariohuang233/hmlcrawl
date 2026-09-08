const test = require('node:test');
const assert = require('node:assert/strict');
const { missingTodayModels } = require('./xiaomiEnergySync');

test('requires a current daily reading from both Xiaomi target devices', () => {
  const result = {
    readings: [
      { model: 'lumi.acpartner.mcn02', candidates: [{ isToday: true, kwh: 0.642 }] },
      { model: 'cuco.plug.v3', candidates: [{ isToday: false, kwh: 1.18 }] }
    ]
  };
  assert.deepEqual(missingTodayModels(result), ['cuco.plug.v3']);
  result.readings[1].candidates.unshift({ isToday: true, kwh: 0.31 });
  assert.deepEqual(missingTodayModels(result), []);
});
