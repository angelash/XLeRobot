// Exercise the real VR page with synthetic WebXR/HTTP; no hardware or browser extension.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const M = require('./platform_static/vr-mapping.js');
const C = require('./platform_static/vr-controls.js');
const U = require('./platform_static/vr-update.js');
const Model = require('./platform_static/vr-model.js');
const Preview = require('./platform_static/vr-preview.js');
const source = fs.readFileSync(path.join(__dirname, 'platform_static/vr.js'), 'utf8');

const settle = async () => { for (let i = 0; i < 16; i++) await Promise.resolve(); };
const eventTarget = () => ({
  listeners: {},
  addEventListener(name, callback) { (this.listeners[name] ||= []).push(callback); },
  emit(name) { return Promise.all((this.listeners[name] || []).map(fn => fn())); },
});

async function page({delayStart = false, preview = false, feedback = null,release = null} = {}) {
  const nodes = new Map(), calls = [], drawn = [];
  const drawing = new Proxy({measureText: s => ({width: s.length * 10}), fillText: s => drawn.push(s)},
    {get: (o, k) => o[k] || (() => {})});
  const node = () => ({...eventTarget(), value: '', checked: false, hidden: false, width: 1536, height: 640,
    getContext: () => drawing,
    classList: {toggle() {}}, querySelector() { return this; }});
  const gl = new Proxy({getAttribLocation: () => 0},
    {get: (o, k) => o[k] || (() => ({}))});
  const document = {...eventTarget(), hidden: false,
    getElementById(id) { if (!nodes.has(id)) nodes.set(id, node()); return nodes.get(id); },
    querySelectorAll() { return []; },
    createElement() { return {getContext: name => name === '2d' ? drawing : gl}; }};
  if(release)document.getElementById('vr-release').content=release;
  let serverVersion=release;
  const inputs = ['left', 'right'].map(handedness => ({handedness, gripSpace: {handedness},
    gamepad: {axes: [0, 0, 0, 0], buttons: Array.from({length: 6}, () => ({pressed: false, value: 0}))}}));
  const session = {...eventTarget(), visibilityState: 'visible', inputSources: inputs,
    renderState: {baseLayer: {framebuffer: {}, getViewport: () => ({x: 0, y: 0, width: 1, height: 1})}},
    requestAnimationFrame(fn) { this.frame = fn; },
    async requestReferenceSpace() { return {}; },
    updateRenderState() {}, async end() { await this.emit('end'); }};
  let resolveStart;
  const startReply = () => ({active: true, mode: 'vr', session_id: 'mock-session', vr: {arms: {}, feedback}});
  const fetch = async (url, opts = {}) => {
    const body = opts.body && JSON.parse(opts.body);
    if (opts.method === 'POST') calls.push({url, body});
    let data = {active: false, channels: {}, feedback};
    if(url==='/api/platform/vr-version')data={schema:1,version:serverVersion};
    if (url === '/api/web/start') {
      data = delayStart ? await new Promise(resolve => { resolveStart = () => resolve(startReply()); }) : startReply();
    } else if (url === '/api/web/vr-input') data = {active: true, mode: 'vr', vr: {arms: {}, feedback}};
    return {ok: !url.includes('/camera/'), status: 503, json: async () => data};
  };
  const window = {...eventTarget(), VRMapping: M, VRControls: C, VRUpdates:U, VRModel: Model, VRPreview: Preview, isSecureContext: true};
  const navigations=[];
  const location={protocol:'http:',hostname:'localhost',href:'http://localhost/vr/',replace:url=>navigations.push(url)};
  const context = {window, document, navigator: {xr: {
    isSessionSupported: async () => true, requestSession: async () => session}},
    localStorage: {getItem: () => null, setItem() {}}, location, URL,
    fetch, performance: {now: () => 0}, AbortController, setTimeout() {}, setInterval() {},
    XRWebGLLayer: function () {}, Float32Array, Uint8Array, console};
  vm.runInNewContext(source, context, {filename: 'vr.js'});
  await settle();
  const api = window.XLeRobotVR;
  api.settings.mode = preview ? 'preview' : 'robot';
  await document.getElementById('enter').emit('click');
  const transform = {position: {x: 0, y: 1.6, z: 0}, orientation: {x: 0, y: 0, z: 0, w: 1}};
  const viewer = {transform, views: []};
  return {api, session, calls, document, window, drawn, viewer,navigations,
    setVersion(version){serverVersion=version;},
    async frame(time, visible = true, missing = null) {
      session.frame(time, {getViewerPose: () => visible ? viewer : null,
        getPose: space => space.handedness===missing ? null : ({transform})});
      await settle();
    },
    button(side, index, pressed) { Object.assign(inputs.find(source=>source.handedness===side).gamepad.buttons[index],
      {pressed, value: pressed ? 1 : 0}); },
    stick(side, x, y) { inputs.find(source=>source.handedness===side).gamepad.axes = [0, 0, x, y]; },
    resolveStart: async () => { resolveStart(); await settle(); },
  };
}

async function arm(p) {
  await p.frame(0);
  p.stick('right', .3, 0); await p.frame(1600);
  p.stick('right', 0, 0); await p.frame(1650);
}

const tests = {
  async 'a retained XR page detects a new release, keeps live control, and reloads after XR ends'() {
    const p=await page({release:'a'.repeat(16)});await arm(p);
    assert.equal(p.api.state().control,true);
    p.setVersion('b'.repeat(16));await p.window.emit('focus');await settle();
    assert.equal(p.api.state().updates.pending,true);assert.equal(p.navigations.length,0);
    assert.equal(p.api.state().control,true);
    await p.session.end();await settle();
    assert.equal(p.calls.filter(c=>c.url==='/api/web/stop').length,1);
    assert.deepEqual(p.navigations,['http://localhost/vr/?v='+'b'.repeat(16)]);
  },
  async 'a page restored from the background updates while idle without starting robot control'() {
    const p=await page({release:'a'.repeat(16)});await p.session.end();await settle();
    p.calls.length=0;p.setVersion('b'.repeat(16));
    await p.window.emit('pageshow');await settle();
    assert.equal(p.navigations.length,1);assert.equal(p.calls.length,0);
  },
  async 'a cancelled slow start completes its exact stop before an update reloads'() {
    const p=await page({release:'a'.repeat(16),delayStart:true});await arm(p);
    assert.equal(p.api.state().starting,true);
    p.setVersion('b'.repeat(16));await p.window.emit('focus');await settle();
    await p.session.end();assert.equal(p.navigations.length,0);
    await p.resolveStart();await settle();
    assert.equal(p.calls.filter(c=>c.url==='/api/web/stop').length,1);
    assert.equal(p.navigations.length,1);
  },
  async 'stick press cycles real speed multipliers and wraps at the configured ceiling'() {
    const p=await page({preview:true}); await p.frame(0);
    const values=[];
    for(let i=0;i<6;i++) {
      p.button('left',3,true);await p.frame(100+i*200);
      p.button('left',3,false);await p.frame(200+i*200);values.push(p.api.payload().scale);
    }
    assert.deepEqual(values,[1,2,3,4,5,.5]);
  },
  async 'holding only X or A returns its own arm without a thumbstick press'() {
    const p=await page(); await arm(p);
    const scale=p.api.settings.scale;
    p.button('left',4,true);await p.frame(1700);
    assert.equal(p.api.payload().home.left,undefined);
    await p.frame(2300);
    const input=p.api.payload();
    assert.equal(input.home.left,true);assert.equal(input.home.right,undefined);
    assert.equal(input.arms.left,null);assert.equal(input.grip.left,null);
    assert.ok(input.base.every(x=>x===0));assert.equal(input.scale,scale);
    await p.frame(3500);assert.equal(p.api.state().jogMode,false);
    p.button('left',4,false);await p.frame(3600);
    assert.equal(p.api.payload().home.left,undefined);
    p.button('right',4,true);await p.frame(3700);await p.frame(4300);
    assert.equal(p.api.payload().home.right,true);
    assert.equal(p.api.payload().grip.right,null);
    p.button('right',5,true);await p.frame(4400);
    assert.equal(p.api.state().control,false);
  },
  async 'a short X tap toggles joint mode while a long X hold never toggles it on release'() {
    const p=await page({preview:true});await p.frame(0);
    p.button('left',4,true);await p.frame(100);
    p.button('left',4,false);await p.frame(200);
    assert.equal(p.api.state().jogMode,true);await p.frame(250);
    p.button('left',4,true);await p.frame(300);await p.frame(900);
    assert.equal(p.api.payload().home.left,true);
    p.button('left',4,false);await p.frame(1000);
    assert.equal(p.api.state().jogMode,true);assert.equal(p.api.settings.scale,.5);
    p.button('left',4,true);await p.frame(1100);
    p.button('left',4,false);await p.frame(1200);
    assert.equal(p.api.state().jogMode,false);
  },
  async 'tracking loss cancels a home action until that hand releases the old button'() {
    const p=await page();await arm(p);
    p.button('left',4,true);await p.frame(1700);await p.frame(2300);
    assert.equal(p.api.payload().home.left,true);
    const hand=p.session.inputSources.shift();await p.frame(2400);
    assert.equal(p.api.payload().home.left,undefined);
    p.session.inputSources.unshift(hand);await p.frame(2500);await p.frame(3200);
    assert.equal(p.api.payload().home.left,undefined);
    p.button('left',4,false);await p.frame(3300);
    p.button('left',4,true);await p.frame(3400);await p.frame(4000);
    assert.equal(p.api.payload().home.left,true);
  },
  async 'offline home animation folds the selected arm without moving the other arm or gripper'() {
    const p=await page({preview:true});await p.frame(0);
    p.api.sim.left.grip=.6;
    const right=JSON.stringify(p.api.sim.right);
    p.button('left',4,true);
    for(let i=1;i<160;i++)await p.frame(i*100);
    for(const [key,value] of Object.entries(C.HOME))assert.ok(Math.abs(p.api.sim.left[key]-value)<.01);
    assert.equal(p.api.sim.left.grip,.6);assert.equal(JSON.stringify(p.api.sim.right),right);
  },
  async 'controller diagrams name physical XYAB buttons and highlight pressed controls'() {
    const p=await page({preview:true});await p.frame(0);
    p.button('left',4,true);p.button('right',5,true);await p.frame(100);
    p.api.drawControllerGuides();
    assert.ok(p.drawn.includes('X')&&p.drawn.includes('Y')&&p.drawn.includes('A')&&p.drawn.includes('B'));
    assert.equal(C.labels('left').primary,'X');assert.equal(C.labels('right').secondary,'B');
    assert.ok(p.drawn.includes('长按 X：回正左臂 · 松开保持'));
    assert.ok(p.drawn.includes('长按 A：回正右臂 · 松开保持'));
    assert.ok(!p.drawn.some(s=>s.includes('组合键')||s.includes('同侧摇杆按下')));
  },
  async 'holding A starts only the right arm with one tracked controller and stops on release'() {
    const p=await page();p.session.inputSources.shift();await p.frame(0);
    p.button('right',4,true);await p.frame(100);await p.frame(699);
    assert.equal(p.api.state().control,false);
    await p.frame(700);
    assert.equal(p.api.state().control,true);assert.equal(p.api.payload().home.right,true);
    assert.equal(p.api.payload().home.left,undefined);
    p.button('right',4,false);await p.frame(800);
    assert.equal(p.api.payload().home.right,undefined);
    assert.equal(p.api.state().jogMode,false);
  },
  async 'a brief A tap does not start robot motion or home'() {
    const p=await page();await p.frame(0);
    p.button('right',4,true);await p.frame(100);
    p.button('right',4,false);await p.frame(300);
    assert.equal(p.calls.length,0);assert.equal(p.api.state().jogMode,false);
  },
  async 'a primary button held at XR entry cannot start home until released and pressed again'() {
    const p=await page();p.button('left',4,true);await p.frame(0);await p.frame(800);
    assert.equal(p.calls.length,0);assert.equal(p.api.payload().home,undefined);
    p.button('left',4,false);await p.frame(900);
    p.button('left',4,true);await p.frame(1000);await p.frame(1600);
    assert.equal(p.api.payload().home.left,true);
  },
  async 'a single tracked left controller can select joint mode with a short X tap'() {
    const p=await page();p.session.inputSources.pop();await p.frame(0);
    p.button('left',4,true);await p.frame(100);
    p.button('left',4,false);await p.frame(200);
    assert.equal(p.api.state().jogMode,true);assert.equal(p.calls.length,0);
  },
  async 'B cancels single-button home and a still-held X cannot restart it'() {
    const p=await page();await p.frame(0);
    p.button('left',4,true);await p.frame(100);await p.frame(700);
    assert.equal(p.api.payload().home.left,true);
    p.button('right',5,true);await p.frame(800);
    assert.equal(p.api.state().control,false);assert.equal(p.api.payload().home,undefined);
    p.button('right',5,false);await p.frame(900);await p.frame(1800);
    assert.equal(p.api.state().control,false);assert.equal(p.api.payload().home,undefined);
    p.button('left',4,false);await p.frame(1900);
    p.button('left',4,true);await p.frame(2000);await p.frame(2600);
    assert.equal(p.api.payload().home.left,true);
  },
  async 'raising a gripped hand through vertical never injects a half-turn roll'() {
    const p=await page();await arm(p);
    const setPitch=degrees=>{const a=degrees*Math.PI/180/2;p.viewer.transform.orientation={x:Math.sin(a),y:0,z:0,w:Math.cos(a)};};
    setPitch(70);p.button('left',1,true);await p.frame(1700);
    let time=1800;
    for(const degrees of [75,85,89,90,91,100,110]){
      setPitch(degrees);await p.frame(time);time+=100;
      const hand=p.api.payload().arms.left;
      assert.ok(Math.abs(hand.pitch-(degrees-70))<1e-6);
      assert.ok(Math.abs(hand.roll)<1e-6);
    }
    p.button('left',1,false);await p.frame(time);
    p.button('left',1,true);await p.frame(time+100);
    assert.ok(Math.abs(p.api.payload().arms.left.pitch)<1e-6);
    assert.ok(Math.abs(p.api.payload().arms.left.roll)<1e-6);
  },
  async 'a stick directly opens live control without checkbox or unlock gesture'() {
    const p = await page();
    await p.frame(0); assert.equal(p.calls.length, 0);
    p.stick('right', 1, 0); await p.frame(100);
    assert.equal(p.api.state().control, true);
    const start = p.calls.find(c => c.url === '/api/web/start');
    assert.deepEqual(start.body, {mode:'vr'});
    await p.frame(200);
    assert.equal(p.calls.filter(c=>c.url==='/api/web/vr-input').at(-1).body.head[0], 1);
  },
  async 'B stops and held motion cannot restart until released'() {
    const p = await page(); await arm(p);
    p.stick('right', 1, 0); await p.frame(1700);
    p.button('right', 5, true); await p.frame(1800); await p.frame(3600);
    assert.equal(p.api.state().control, false);
    assert.equal(p.calls.filter(c => c.url === '/api/web/stop').length, 1);
    p.button('right', 5, false); await p.frame(3700);
    assert.equal(p.api.state().control, false);
    p.stick('right', 0, 0); await p.frame(3800);
    p.stick('right', 1, 0); await p.frame(3900);
    assert.equal(p.api.state().control, true);
    assert.equal(p.calls.filter(c => c.url === '/api/web/start').length, 2);
  },
  async 'exit during a delayed start cancels and stops the returned session'() {
    const p = await page({delayStart: true}); await arm(p);
    await p.session.end(); await p.resolveStart();
    assert.equal(p.api.state().control, false);
    assert.equal(p.calls.filter(c => c.url === '/api/web/stop').length, 1);
  },
  async 'B cancels a delayed start before its reply'() {
    const p = await page({delayStart: true}); await arm(p);
    p.button('right', 5, true); await p.frame(1700); await p.resolveStart();
    assert.equal(p.api.state().control, false);
    assert.equal(p.calls.filter(c => c.url === '/api/web/stop').length, 1);
  },
  async 'losing the viewer pose stops driving'() {
    const p = await page(); await arm(p); p.stick('left', 0, -1); await p.frame(1700);
    assert.ok(p.calls.some(c => c.url === '/api/web/vr-input' && c.body.base[0] === 1));
    await p.frame(1800, false);
    assert.equal(p.api.state().control, false);
    assert.equal(p.calls.at(-1).url, '/api/web/stop');
  },
  async 'a hidden page stops and requires a new arming gesture'() {
    const p = await page(); await arm(p);
    p.document.hidden = true; await p.document.emit('visibilitychange'); await settle();
    await p.frame(1700); await p.frame(3500);
    assert.equal(p.api.state().control, false);
    assert.equal(p.calls.filter(c => c.url === '/api/web/start').length, 1);
  },
  async 'a missing controller cannot release an object by inventing a zero trigger'() {
    const p = await page(); await arm(p);
    p.button('left', 0, true); await p.frame(1700);
    p.session.inputSources = p.session.inputSources.filter(s => s.handedness !== 'left');
    await p.frame(1800);
    const input = p.calls.filter(c => c.url === '/api/web/vr-input').at(-1).body;
    assert.equal(input.grip.left, null);
    assert.equal(input.arms.left, null);
    assert.deepEqual(input.base, [0, 0]);
  },
  async 'preview never starts live control from any motion input'() {
    const p = await page({preview:true}); await arm(p);
    p.button('left',1,true);p.button('right',0,true);p.stick('left',1,-1);
    await p.frame(2000);
    assert.equal(p.api.settings.mode,'preview');assert.equal(p.calls.length,0);
  },
  async 'direct live input and B stop keep the comparison display'() {
    const p = await page(); await arm(p);
    assert.equal(p.api.state().control,true);
    p.button('right',5,true);await p.frame(5200);
    assert.equal(p.api.settings.mode,'robot');assert.equal(p.api.state().control,false);
    const panels=p.api.panelLayout();
    assert.deepEqual(Array.from(panels,p=>p.name).sort(),['head','left','preview','right','status']);
    for(const [i,a] of panels.entries())for(const b of panels.slice(i+1))
      assert.ok(Math.abs(a.at[0]-b.at[0])>=(a.size[0]+b.size[0])/2 ||
        Math.abs(a.at[1]-b.at[1])>=(a.size[1]+b.size[1])/2,`${a.name} overlaps ${b.name}`);
  },
  async 'one tracked controller can start its own controls'() {
    const p=await page();p.session.inputSources=p.session.inputSources.filter(s=>s.handedness==='right');
    await p.frame(0);p.stick('right',1,0);await p.frame(100);
    assert.equal(p.api.state().control,true);
    assert.equal(p.api.payload().arms.left,null);assert.equal(p.api.payload().grip.left,null);
  },
  async 'a grip or trigger can start control without first releasing that input'() {
    for(const button of [0,1]) {
      const p=await page();await p.frame(0);p.button('left',button,true);await p.frame(100);
      assert.equal(p.api.state().control,true);
      if(button===1)assert.ok(p.api.payload().arms.left);
      else assert.equal(p.api.payload().grip.left,1);
    }
  },
  async 'live model shows sent targets and encoder feedback rather than free hand simulation'() {
    const measured = {pan: 0, lift: -105, elbow: 98, wrist: 3.4, roll: 0, grip: .1};
    const target = {...measured, lift: -100, roll: 20};
    const feedback = {source:'encoder_cache', sampled_at:'2026-11-27T18:00:00+08:00', age_ms:50,
      arms:{left:{measured,target},right:{measured:null,target:null}},head:[0,0]};
    const p = await page({feedback}); await arm(p);
    p.stick('right', .8, 0); p.button('left', 0, true); await p.frame(1700);
    assert.equal(p.api.displayModel().left.lift, -100);
    assert.equal(p.api.displayModel().measured.left.lift, -105);
    assert.equal(p.api.displayModel().right, null);
    p.api.drawPreview(p.document.getElementById('preview-views'));
    assert.ok(p.drawn.includes('双臂三视图 · 实机目标与反馈'));
    assert.ok(p.drawn.some(t => t.includes('白线：编码器反馈')));
    assert.ok(p.drawn.some(t => t.includes('右：等待有效标定／编码器反馈')));
  },
  async 'live display labels stale feedback and preserves unknown arm data'() {
    const p = await page({feedback:{source:'encoder_cache',age_ms:2200,arms:{},head:[0,0]}});
    p.api.drawPreview(p.document.getElementById('preview-views'));
    assert.equal(p.api.displayModel().left, null);
    assert.ok(p.drawn.some(t => t.includes('反馈过期／未知')));
  },
  async 'screen recenter follows head pitch as well as yaw'() {
    const p = await page();
    p.viewer.transform.orientation = {x: Math.sin(Math.PI / 12), y: 0, z: 0, w: Math.cos(Math.PI / 12)};
    await p.frame(0);
    const matrix = p.api.state().placement;
    assert.ok(Math.abs(matrix[6] - .5) < 1e-5);
    assert.ok(Math.abs(matrix[9] + .5) < 1e-5);
  },
  async 'Y plus right stick moves screen vertically and suppresses all robot motion inputs'() {
    const p = await page(); await arm(p);
    p.button('left', 4, false); p.button('right', 4, false); await p.frame(1700);
    p.button('left', 5, true); p.stick('right', 0, -1); p.stick('left', 0, -1);
    await p.frame(1800); await p.frame(1900);
    assert.ok(p.api.settings.screenY > 0);
    const input = p.calls.filter(c => c.url === '/api/web/vr-input').at(-1).body;
    assert.deepEqual(input.head, [0, 0]); assert.deepEqual(input.base, [0, 0]);
    assert.equal(input.arms.left, null); assert.equal(input.grip.right, null);
    const y = p.api.settings.screenY;
    p.button('left', 5, false); await p.frame(2000);
    assert.equal(p.api.settings.screenY, y);
  },
  async 'three orthographic views render together'() {
    const p = await page({preview: true});
    for (const label of ['正视 · 左右／上下', '侧视 · 前后／上下', '俯视 · 左右／前后'])
      assert.ok(p.drawn.includes(label), label);
  },
  async 'page height setting survives initial XR placement'() {
    const p = await page(); p.api.settings.screenY = .3;
    await p.frame(0); assert.equal(p.api.settings.screenY, .3);
  },
  async 'held input at XR entry is not replayed before the next intentional input'() {
    const p=await page();p.stick('left',0,-1);await p.frame(0);await p.frame(100);
    assert.equal(p.api.state().control,false);
    p.stick('left',0,0);await p.frame(200);p.stick('left',0,-1);await p.frame(300);
    assert.equal(p.api.state().control,true);
  },
  async 'left joint adjustment requires a new grip and mutes base and hand following'() {
    const p = await page(); await arm(p);
    p.button('left', 4, false); p.button('right', 4, false); await p.frame(1700);
    p.button('left', 4, true); await p.frame(1800);
    p.button('left', 4, false); await p.frame(1900);
    assert.equal(p.api.state().jogMode, true);
    p.button('left', 4, false); await p.frame(3500);
    p.stick('left', 0, -1); await p.frame(3600);
    assert.equal(p.api.payload().jog, null);
    p.button('left', 1, true); await p.frame(3700);
    const input = p.api.payload();
    assert.equal(input.jog.side, 'left'); assert.equal(input.jog.joint, 2); assert.equal(input.jog.value, 1);
    assert.deepEqual(Array.from(input.base), [0, 0]); assert.equal(input.arms.left, null); assert.equal(input.grip.left, null);
    p.button('left', 1, false); await p.frame(3800); assert.equal(p.api.payload().jog, null);
    p.stick('left', 0, 0); await p.frame(3900);
    p.button('right', 4, true); await p.frame(4000); p.button('right', 4, false); await p.frame(4100);
    assert.equal(p.api.state().jogJoint, 3);
  },
  async 'right jog uses the right stick and release does not redirect a held stick to the head'() {
    const p = await page(); await arm(p);
    p.button('left',4,false); p.button('right',4,false); await p.frame(1700);
    p.button('left',4,true); await p.frame(1800);
    p.button('left',4,false); await p.frame(1900);
    p.button('right',1,true); p.stick('right',0,-1); await p.frame(2000);
    assert.equal(p.api.payload().jog.side,'right');
    assert.deepEqual(Array.from(p.api.payload().head),[0,0]);
    p.button('right',1,false); await p.frame(2100);
    assert.equal(p.api.payload().jog,null);
    assert.deepEqual(Array.from(p.api.payload().head),[0,0]);
    p.button('right',1,true); p.button('left',1,true); await p.frame(2200);
    assert.equal(p.api.payload().jog,null);
    p.button('left',1,false); await p.frame(2300);
    assert.equal(p.api.payload().jog,null);
  },
  async 'lost tracking stops drive and requires a fresh neutral stick'() {
    const p = await page();
    await p.frame(0); p.stick('left',0,-1); await p.frame(100);
    assert.ok(p.api.payload().base[0]);
    await p.frame(200,true,'left'); assert.equal(p.api.payload().base[0],0);
    await p.frame(300); assert.equal(p.api.payload().base[0],0);
    p.stick('left',0,0);await p.frame(400);
    p.stick('left',0,-1);await p.frame(500);
    assert.ok(p.api.payload().base[0]);
  },
  async 'changing joint mode refuses held motion controls'() {
    const p = await page(); p.button('left', 1, true);
    p.button('left', 4, true); await p.frame(0); await p.frame(1600);
    assert.equal(p.api.state().jogMode, false);
  },
  async 'screen adjustment waits for neutral inputs before restoring robot controls'() {
    const p = await page(); await arm(p);
    p.button('left', 4, false); p.button('right', 4, false); await p.frame(1700);
    p.button('left', 5, true); p.stick('right', 0, -1); await p.frame(1800);
    p.button('left', 5, false); await p.frame(1900);
    assert.deepEqual(Array.from(p.api.payload().head), [0, 0]);
    p.stick('right', 0, 0); await p.frame(2000);
    p.stick('right', 0, -1); await p.frame(2100);
    assert.equal(p.api.payload().head[1], 1);
  },
  async 'X and A hold independently request each arm and never switch mode or require an unlock'() {
    const p=await page();await p.frame(0);
    p.button('left',4,true);p.button('right',4,true);await p.frame(100);await p.frame(1800);
    assert.equal(p.api.state().control,true);
    assert.equal(p.api.payload().home.left,true);assert.equal(p.api.payload().home.right,true);
    assert.equal(p.api.settings.mode,'robot');assert.equal(p.api.state().jogMode,false);
  },

};
(async () => {
  let failures = 0;
  for (const [name, test] of Object.entries(tests)) {
    try { await test(); console.log('PASS', name); }
    catch (error) { failures++; console.error('FAIL', name, error.message); }
  }
  console.log(`${Object.keys(tests).length - failures}/${Object.keys(tests).length} VR client checks passed`);
  process.exitCode = failures ? 1 : 0;
})();
