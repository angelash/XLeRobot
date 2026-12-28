const assert = require('node:assert/strict');
const mapping = require('./platform_static/vr-mapping.js');
let checked = 0;
for (let lift = -105; lift <= 85; lift += 5) {
  for (let elbow = -85; elbow <= 105; elbow += 5) {
    for (let wrist = -90; wrist <= 90; wrist += 10) {
      let grip;
      try { grip = mapping.anchor(lift, elbow, wrist); }
      catch { continue; }
      checked++;
      assert.deepEqual(mapping.follow(grip, [0, 0, 0]), {pan: 0, lift, elbow, wrist, edge: false});
      const near = mapping.follow(grip, [1e-10, 0, 0]);
      assert.ok(Math.max(Math.abs(near.lift - lift), Math.abs(near.elbow - elbow),
                         Math.abs(near.wrist - wrist)) < 1e-4);
    }
  }
}
assert.equal(checked, 20407);
console.log('Stationary and near-zero clutch checks', checked);
