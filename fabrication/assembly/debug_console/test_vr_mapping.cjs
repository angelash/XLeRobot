// PICO page mapping: buttons, body frame, and parity with vr_kinematics.py.
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const M = require('./platform_static/vr-mapping.js');

const near = (a, b, eps = 1e-4) => assert.ok(Math.abs(a - b) < eps, `${a} != ${b}`);

// Reference values produced by fabrication/assembly/debug_console/vr_kinematics.py.
const python = [
  {q: [0, 40, -30], d: [.03, .02, -.01], p: 10, r: [3.887272, 20.951851, 24.621695, -45.573546], edge: false},
  {q: [20, 60, 10], d: [-.02, 0, .04], p: -15, r: [0, -2.262092, 60.320454, 46.941637], edge: false},
  {q: [0, 40, -30], d: [.3, 0, 0], p: 0, r: [0, 66.593433, -63.560302, 6.966869], edge: true},
];
for (const c of python) {
  const r = M.follow(M.anchor(...c.q), c.d, c.p);
  [r.pan, r.lift, r.elbow, r.wrist].forEach((v, i) => near(v, c.r[i]));
  assert.strictEqual(r.edge, c.edge);
}
// Zero displacement reproduces the anchor; jaw moves by the hand displacement.
const g = M.anchor(0, 40, -30), still = M.follow(g, [0, 0, 0]);
near(still.lift, 0); near(still.elbow, 40); near(still.wrist, -30); near(still.pan, 0);
const up = M.follow(g, [0, 0, .05]), jaw0 = M.jawPoint(0, 40, -30), jaw1 = M.jawPoint(up.lift, up.elbow, up.wrist);
near(jaw1[0], jaw0[0]); near(jaw1[1] - jaw0[1], .05);
assert.throws(() => M.follow(g, [.7, 0, 0]), /0.6/);
assert.throws(() => M.anchor(0, 175, 0));
// The actual folded arm uses the same elbow branch. A calibration offset
// must not reject it, and gripping without displacement must not unfold it.
const folded = [-105.02264757982617, 97.91373294197406, 3.427734375];
const foldedAnchor = M.anchor(...folded), foldedStill = M.follow(foldedAnchor, [0, 0, 0]);
[foldedStill.lift, foldedStill.elbow, foldedStill.wrist].forEach((q, i) => near(q, folded[i]));
const foldedForward = M.follow(foldedAnchor, [.01, 0, 0]);
const foldedJaw0 = M.jawPoint(...folded), foldedJaw1 = M.jawPoint(foldedForward.lift, foldedForward.elbow, foldedForward.wrist);
near(foldedJaw1[0] - foldedJaw0[0], .01); near(foldedJaw1[1], foldedJaw0[1]);

// Buttons: xr-standard and the upstream XLeVR order; the active stick pair wins.
const button = (pressed, value = pressed ? 1 : 0) => ({pressed, value});
const pad = {buttons: [button(false, .4), button(true), button(false), button(true), button(true), button(false)], axes: [0, 0, .5, -.8]};
const standard = M.readPad(pad);
assert.deepStrictEqual([standard.trigger, standard.squeeze, standard.stickPress, standard.primary, standard.secondary],
  [.4, true, true, true, false]);
assert.deepStrictEqual([standard.stickX, standard.stickY], [.5, -.8]);
assert.deepStrictEqual(standard.pressed, [1, 3, 4]);
const upstream = M.readPad(pad, 'xlevr');
assert.deepStrictEqual([upstream.stickPress, upstream.primary, upstream.secondary], [false, true, true]);
assert.deepStrictEqual([M.readPad({buttons: [], axes: [.3, .9]}).stickX, M.readPad({buttons: [], axes: [.3, .9]}).stickY], [.3, .9]);
assert.strictEqual(M.readPad(undefined).trigger, 0);

// Sticks: pushing forward (negative y) drives forward and tilts the head up; left turns left.
assert.deepStrictEqual(M.drive(0, -1), [1, 0]);
assert.deepStrictEqual(M.drive(-1, 0, .5), [0, .5]);
assert.deepStrictEqual(M.drive(.1, .1), [0, 0]);
assert.deepStrictEqual(M.head(1, -1), [1, 1]);

// Body frame: facing -Z, -Z is forward and -X is left; turned 90° left, -X is forward.
const turn = a => [0, Math.sin(a / 2), 0, Math.cos(a / 2)];
near(M.yaw(turn(0)), 0); near(M.yaw(turn(Math.PI / 2)), Math.PI / 2);
assert.deepStrictEqual(M.toBody([0, .1, -.2], 0).map(v => +v.toFixed(6)), [.2, 0, .1]);
assert.deepStrictEqual(M.toBody([-.3, 0, 0], 0).map(v => +v.toFixed(6)), [0, .3, 0]);
assert.deepStrictEqual(M.toBody([-.3, 0, 0], Math.PI / 2).map(v => +v.toFixed(6)), [.3, 0, 0]);

// Orientation: pointing up is positive pitch; turning the hand clockwise is positive roll.
const about = (axis, a) => [axis[0] * Math.sin(a / 2), axis[1] * Math.sin(a / 2), axis[2] * Math.sin(a / 2), Math.cos(a / 2)];
near(M.orientation(about([1, 0, 0], Math.PI / 6)).pitch, 30);
const clockwise = M.orientation(about([0, 0, -1], Math.PI / 9));
near(clockwise.roll, 20); assert.ok(clockwise.rollValid);
assert.strictEqual(M.orientation(about([1, 0, 0], 1.45)).rollValid, false);
near(M.wrap(190), -170); near(M.wrap(-190), 170);

// Lifting through vertical is pitch, not a sudden half turn of the wrist.
let previous={pitch:0,roll:0,yaw:0};
for(const degrees of [0,30,70,84,87,89,90,91,93,96,105,130,170]){
  previous=M.relativeOrientation(about([1,0,0],degrees*Math.PI/180),[0,0,0,1],previous);
  near(previous.pitch,degrees);near(previous.roll,0);near(previous.yaw,0);
}
const multiply=(a,b)=>[a[3]*b[0]+a[0]*b[3]+a[1]*b[2]-a[2]*b[1],
  a[3]*b[1]-a[0]*b[2]+a[1]*b[3]+a[2]*b[0],
  a[3]*b[2]+a[0]*b[1]-a[1]*b[0]+a[2]*b[3],
  a[3]*b[3]-a[0]*b[0]-a[1]*b[1]-a[2]*b[2]];
previous={pitch:0,roll:0,yaw:0};
for(const degrees of [0,30,70,84,87,89,90,91,93,96,110]){
  const q=multiply(turn(Math.PI/6),multiply(about([1,0,0],degrees*Math.PI/180),about([0,0,-1],Math.PI/9)));
  previous=M.relativeOrientation(q,[0,0,0,1],previous);
  near(previous.pitch,degrees);near(previous.roll,20);near(previous.yaw,30);
}
const grip=multiply(turn(.8),multiply(about([1,0,0],1.2),about([0,0,-1],.5)));
const neutral=M.relativeOrientation(grip,grip);near(neutral.pitch,0);near(neutral.roll,0);
const twisted=M.relativeOrientation(multiply(grip,about([0,0,-1],Math.PI/3)),grip);
near(twisted.pitch,0);near(twisted.roll,60);
near(M.relativeOrientation(grip.map(v=>-v),grip).roll,0);
// Yaw alone must not turn into pitch, including after pointing backwards.
previous={pitch:0,roll:0,yaw:0};
for(const degrees of [0,45,80,95,130,170]){
  previous=M.relativeOrientation(turn(degrees*Math.PI/180),[0,0,0,1],previous);
  near(previous.pitch,0);near(previous.roll,0);
}
// The roll branch stays continuous at the angle representation boundary.
previous={pitch:0,roll:0,yaw:0};
for(const degrees of [0,60,120,170,179,181,190]){
  previous=M.relativeOrientation(about([0,0,-1],degrees*Math.PI/180),[0,0,0,1],previous);
  near(previous.roll,degrees);near(previous.pitch,0);
}

// The page loads only local scripts and keeps the controls the guide describes.
const html = fs.readFileSync(path.join(__dirname, 'platform_static/vr.html'), 'utf8');
assert.ok(!/https?:\/\//.test(html.replace(/https:\/\/…:8770\/vr\//, '')), 'no external resources');
for (const id of ['enter', 'stop', 'scale', 'ratio', 'orient', 'scheme']) assert.ok(html.includes(`id="${id}"`), id);
assert.ok(!html.includes('id="confirm"'), 'manual VR does not require a safety checkbox');
const app = fs.readFileSync(path.join(__dirname, 'platform_static/vr.js'), 'utf8');
assert.ok(app.includes("'/api/web/vr-input'") && app.includes("mode: 'vr'"));
assert.ok(!app.includes('AbortSignal.timeout('), 'older headset browsers lack AbortSignal.timeout');
new Function(app);
// All views use one 3D skeleton. A pan changes top/front positions, not height.
const q = {lift: 0, elbow: 40, wrist: -30, pan: 0};
const straight = M.armPoints('left', q), turned = M.armPoints('left', {...q, pan: 30});
near(straight[4][1], .16); near(turned[4][2], straight[4][2]);
assert.ok(turned[4][1] > straight[4][1]);
assert.deepStrictEqual(M.project([.2, .1, .3], 'front'), [-.1, -.3]);
assert.deepStrictEqual(M.project([.2, .1, .3], 'side'), [.2, -.3]);
assert.deepStrictEqual(M.project([.2, .1, .3], 'top'), [-.1, -.2]);
console.log('VR mapping PASS: kinematics parity, buttons, sticks, body frame, orientation, page');
