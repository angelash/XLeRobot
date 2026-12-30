'use strict';
// PICO / WebXR teleoperation page. Robot motion only goes through the existing
// leased web session (/api/web/start, /vr-input, /stop) on the 8765 controller.
// Inputs are sent from the XR frame loop, so a removed headset or a paused page
// stops renewing the 650 ms lease and the robot stops by itself.
(() => {
  const M = window.VRMapping, Model = window.VRModel, C = window.VRControls, $ = id => document.getElementById(id);
  const activePage = () => !document.hidden && !window.frameElement?.closest('[hidden]');
  const SEND_MS = 50, SHORT_MS = C.HOME_HOLD_MS;
  const CAMERAS = {head: 0, left: 2, right: 1};
  const JOINTS = {1: '肩水平', 2: '肩抬升', 3: '肘', 4: '腕俯仰', 5: '腕旋转'};
  const JOG_ORDER = [2, 3, 4, 1, 5];
  const stored = (() => { try { return JSON.parse(localStorage.getItem('xlerobot-vr') || '{}'); } catch { return {}; } })();
  const settings = {scale: .5, ratio: 1, orient: true, scheme: 'standard', mode: 'preview', screenX: 0, screenY: 0, ...stored};
  settings.scale = Math.max(.2, Math.min(6.25, Number(settings.scale) || .5));
  for (const key of ['screenX', 'screenY']) settings[key] = M.clamp(Number(settings[key]) || 0, .6);
  const save = () => { try { localStorage.setItem('xlerobot-vr', JSON.stringify(settings)); } catch {} };

  let xr = null, refSpace = null, gl = null, renderer = null;
  let control = null, starting = null; // Pending starts are cancelled by every stop.
  let inFlight = false, lastSent = 0, rtt = null, robot = null, robotNote = '未开启';
  let startsPending = 0, stopsPending = 0;
  let bodyYaw = 0, placement = null, fine = false, engageCounter = 0;
  let readiness = null, frameTime = null, screenAdjusted = false;
  let jogMode = false, jogJoint = 2, inputReady = true;
  const hands = {left: newHand(), right: newHand()};
  const sim = {left: simArm(), right: simArm(), head: [0, 0], base: [0, 0, 0]};
  const liveModel = {left: null, right: null, head: [0, 0], base: [0, 0, 0], measured: {}};
  let feedback = null, feedbackReceived = 0;
  const cams = {};
  let lastPads = {left: [], right: []};
  let previewWorker = null, previewBitmap = null, previewVersion = 0, previewKey = null;
  const previewRender = {worker: false, pending: false, frames: 0, drawMs: null, presentMs: null, error: null};
  const loadedRelease = $('vr-release')?.content;
  const updates = window.VRUpdates?.create({current:loadedRelease,
    read:async()=>{
      const response=await fetch('/api/platform/vr-version',{cache:'no-store',signal:timeout(2000)});
      if(!response.ok)throw new Error('更新服务暂不可达');
      return response.json();
    },
    canReload:()=>!xr && !control && !starting && !startsPending && !stopsPending && !inFlight && !document.hidden,
    reload:version=>{
      const url=new URL(location.href);url.searchParams.set('v',version);location.replace(url.href);
    },
    changed:s=>{
      const version=s.current?.slice(0,8) || '待核对';
      $('update-status').textContent=`页面版本 ${version} · `+(s.reloading?'正在加载新版…':
        s.pending?(xr?'发现新版本，退出 VR 后自动更新':'发现新版本，结束控制后自动更新'):
        s.error?'暂时无法检查更新，保留当前页面':'已是最新');
    }});

  function newHand() { return {engage: 0, origin: null, orientationOrigin: null, relativeAngles: null,
    pad: {}, since: {}, tracked: false, pose: null, state: null, homeUsed: false, homeBlocked: false, homeActive: false}; }
  function simArm() { return {lift: 0, elbow: 40, wrist: -30, pan: 0, roll: 0, grip: 0, anchor: null}; }

  // ---------- 2D page ----------
  function setCheck(id, level, text) {
    const node = $(id); node.className = level; node.querySelector('[data-text]').textContent = text;
  }
  function status(text, bad = false) { const node = $('status'); node.textContent = text; node.classList.toggle('bad', bad); }
  function bindSettings() {
    for (const input of document.querySelectorAll('input[name=mode]')) {
      input.checked = input.value === settings.mode;
      input.addEventListener('change', () => chooseMode(input.value));
    }
    const range = (id, key, label) => {
      const node = $(id); node.value = settings[key];
      const show = () => { $(id + '-out').textContent = label(Number(node.value)); };
      node.addEventListener('input', () => { settings[key] = Number(node.value); show(); save(); }); show();
    };
    range('scale', 'scale', v => Math.round(v * 100) + '%');
    $('scale').addEventListener('input', syncSpeed);
    $('speed-gear').addEventListener('change', () => {
      const value = Number($('speed-gear').value);
      if (value) { settings.scale = value; syncSpeed(); }
    });
    syncSpeed();
    range('ratio', 'ratio', v => v.toFixed(2).replace(/0$/, '') + '×');
    range('screenY', 'screenY', v => Math.round(v * 100) + ' cm');
    $('orient').checked = settings.orient;
    $('orient').addEventListener('change', () => { settings.orient = $('orient').checked; save(); });
    $('scheme').value = settings.scheme;
    $('scheme').addEventListener('change', () => { settings.scheme = $('scheme').value; save(); });
    $('enter').addEventListener('click', enterVR);
    $('stop').addEventListener('click', () => stopControl('已在页面结束实机控制'));
    $('choose-robot').addEventListener('click', () => chooseMode('robot'));
    $('screen-reset').addEventListener('click', () => { settings.screenX = settings.screenY = 0; placement = null; syncScreen(); });
  }
  function syncScreen() {
    $('screenY').value = settings.screenY;
    $('screenY-out').textContent = Math.round(settings.screenY * 100) + ' cm'; save();
  }
  function speedMaximum() { return readiness?.speed_limits?.max_scale ?? 5; }
  function syncSpeed() {
    const maximum = speedMaximum();
    settings.scale = Math.max(.2, Math.min(maximum, Number(settings.scale) || .5));
    $('scale').max = maximum; $('scale').value = settings.scale;
    $('scale-out').textContent = Math.round(settings.scale * 100) + '%';
    const picker = $('speed-gear');
    picker.innerHTML = '<option value="">自定义</option>' + C.gears(maximum)
      .map(v => `<option value="${v}">${Math.round(v*100)}%</option>`).join('');
    picker.value = C.gears(maximum).includes(settings.scale) ? String(settings.scale) : '';
    save();
  }
  function chooseMode(mode) {
    if (xr) { flash('先退出 VR，再在页面选择模式；B 只停止实机'); return; }
    if (control || starting) stopControl('切换模式，已结束实机控制');
    settings.mode = mode;
    for (const input of document.querySelectorAll('input[name=mode]')) input.checked = input.value === mode;
    robotNote = mode === 'robot' ? '实机：进入 VR 后直接操作摇杆、握把或扳机' : '预演模式';
    save(); refreshButtons();
  }
  async function pollReadiness() {
    if (starting) return;
    try {
      const response = await fetch('/api/web/vr-readiness', {signal: timeout(2500), cache: 'no-store'});
      const data = await response.json();
      if (!response.ok) throw new Error(data.detail || '暂未取得实机可用状态');
      readiness = data;
      syncSpeed();
      if (data.speed_limits) {
        const s = data.speed_limits;
        $('speed-limits').textContent = `当前最高 ${Math.round(s.max_scale*100)}%：轮速上限 ${s.base_max_raw}；` +
          `按轮径估算直行约 ${(s.base_m_s_max*100).toFixed(1)} cm/s，实际地面速度待测。关节最高 ${s.joint_max_deg_s}°/s；左摇杆按下循环换档。`;
      }
      acceptFeedback(data.feedback);
      $('live-channels').textContent = Object.entries(data.channels).map(([key, c]) => {
        const name = ({left: '左臂', right: '右臂', head: '头部', base: '底盘'})[key];
        if (!c.enabled) return `${name}：${c.reason}`;
        if (key === 'head' || key === 'base') return `${name}：可开启`;
        return `${name}：跟随${c.follow_ready ? '可用' : '待准备'}；夹爪${c.grip_ready ? '可用' : '未就绪'}；逐关节可选。` +
          (c.follow_reason ? c.follow_reason : '');
      }).join('\n') + (data.reason && !control ? '\n' + data.reason : '\n开启时只对可用通道保持当前位置并上扭矩。');
    } catch (e) { readiness = null; $('live-channels').textContent = '实机状态：' + e.message; }
  }
  let xrSupported = false;
  function refreshButtons() {
    $('enter').disabled = !xrSupported || !!xr;
    $('stop').disabled = !control && !(robot && robot.active && robot.mode === 'vr');
    $('choose-robot').disabled = !!xr;
    for (const input of document.querySelectorAll('input[name=mode]')) input.disabled = !!xr;
  }
  async function checkReady() {
    const secure = window.isSecureContext;
    setCheck('check-secure', secure ? 'ok' : 'bad', secure ? location.protocol.replace(':', '').toUpperCase() + ' 安全上下文' : '当前不是安全连接，浏览器不会开放 VR');
    $('secure-help').hidden = secure;
    $('https-url').textContent = 'https://' + location.hostname + ':8770/vr/';
    if (!navigator.xr) setCheck('check-xr', 'bad', secure ? '此浏览器没有 WebXR，请用 PICO 浏览器打开' : '需要先改用 HTTPS');
    else {
      try { xrSupported = await navigator.xr.isSessionSupported('immersive-vr'); } catch { xrSupported = false; }
      setCheck('check-xr', xrSupported ? 'ok' : 'warn', xrSupported ? '支持沉浸式 VR' : '浏览器不支持沉浸式 VR（桌面浏览器正常；请在头显里打开）');
    }
    refreshButtons();
    status(xrSupported ? '选择实机并进入 VR，直接操作手柄；B 停止。' : '在 PICO 浏览器里打开本页后进入 VR');
  }
  async function pollRobot() {
    if (control || starting) return;
    try {
      const response = await fetch('/api/web/status', {signal: timeout(2500), cache: 'no-store'});
      if (!response.ok) {
        let detail = ''; try { detail = (await response.json()).detail; } catch {}
        throw new Error(typeof detail === 'string' && detail ? detail : 'HTTP ' + response.status);
      }
      robot = await response.json();
      acceptFeedback(robot.vr?.feedback);
      const mine = robot.active && robot.mode === 'vr';
      setCheck('check-robot', robot.active && !mine ? 'warn' : 'ok',
        robot.active ? (mine ? 'VR控制进行中（另一页面或本页）' : '键盘网页控制进行中，VR不能同时开启') : '在线，未开启控制。' + (robot.reason || ''));
    } catch (e) {
      robot = null; setCheck('check-robot', 'bad', '控制服务未响应：' + e.message);
    }
    if (!starting && !robotNote.startsWith('开启失败'))
      robotNote = robot ? (robot.active ? (robot.mode === 'vr' ? 'VR控制中' : '键盘控制占用') : '直接操作摇杆、握把或扳机即可控制') : '控制服务未响应';
    refreshButtons();
  }

  // ---------- robot session ----------
  async function post(path, body, extra = {}) {
    if(robot?.request_receipts&&globalThis.crypto?.getRandomValues&&
       (path==='/api/web/start'||path==='/api/web/stop')){
      const nonce=crypto.getRandomValues(new Uint8Array(16));
      body={...body,request_id:Array.from(nonce,n=>n.toString(16).padStart(2,'0')).join('')};
    }
    const response = await fetch(path, {method: 'POST', headers: {'Content-Type': 'application/json'},
      body: JSON.stringify(body), cache: 'no-store', ...extra});
    let data = null; try { data = await response.json(); } catch {}
    if (!response.ok) throw new Error(data?.detail ? (typeof data.detail === 'string' ? data.detail : JSON.stringify(data.detail)) : '请求失败 ' + response.status);
    return data;
  }
  async function startControl() {
    if (!activePage() || control || starting || !xr || xr.visibilityState !== 'visible' || document.hidden || hands.right.pad.secondary) return;
    if (settings.mode !== 'robot') { flash('当前是预演模式；在页面上选择“实机”后再开启'); return; }
    if (!inputReady || !Object.values(hands).some(h => h.tracked)) return;
    if (updates?.state().pending) { robotNote='发现新版本，退出 VR 后自动更新'; return; }
    const attempt = starting = {session: xr};
    startsPending++;
    robotNote = '正在连接实机…'; status(robotNote);
    try {
      const data = await post('/api/web/start', {mode: 'vr'}, {signal: timeout(20000)});
      if (!activePage() || starting !== attempt || xr !== attempt.session || xr.visibilityState !== 'visible' || document.hidden) {
        // The response can arrive after B, pagehide or XR end. Stop that exact
        // returned token; it must never revive an abandoned control session.
        await post('/api/web/stop', {session_id: data.session_id}, {keepalive: true});
        return;
      }
      control = {id: data.session_id, seq: 0}; robot = data; robotNote = data.reason;
      acceptFeedback(data.vr?.feedback);
      pulse(['left', 'right'], .6, 120); flash('实机控制已开启');
    } catch (e) { if (starting === attempt) {
      inputReady = false;
      robotNote = '开启失败：' + (e.name === 'AbortError' ? '控制服务连接超时，松开手柄后重试' : e.message);
      flash(robotNote, true);
    } }
    finally { startsPending--; if (starting === attempt) starting = null; refreshButtons(); updates?.apply(); }
  }
  function stopControl(reason) {
    const id = control?.id || null; control = null;
    starting = null; inputReady = false;
    for (const h of Object.values(hands)) { h.engage = 0; h.homeActive = false; }
    robotNote = reason;
    if (id) {
      stopsPending++;
      post('/api/web/stop', {session_id: id}, {keepalive: true}).then(d => {
        robot = d; acceptFeedback(d.vr?.feedback);
      }).catch(() => {
        if(!control&&!starting){
          robotNote='停止回执缺失，等待控制器状态';
          flash(robotNote,true);
        }
      }).finally(()=>{stopsPending--;updates?.apply();});
    }
    else if (robot?.active && robot.mode === 'vr' && !xr) flash('本页没有持有该会话；请在开启它的页面或头显里结束');
    refreshButtons();
  }
  function payload() {
    const arms = {}, grip = {}, home = {};
    const homePending = Object.values(hands).some(h => h.tracked && h.pad.primary);
    for (const side of ['left', 'right']) {
      const h = hands[side];
      arms[side] = h.engage && h.state ? {engage: h.engage, pos: h.state.pos, pitch: h.state.pitch, roll: h.state.roll, orient: settings.orient} : null;
      // Missing tracking is unknown input, never a synthetic trigger release.
      grip[side] = h.tracked && !h.lostInput ? (h.pad.trigger ?? 0) : null;
      if (h.tracked && h.pad.primary) { arms[side] = null; grip[side] = null; }
      if (h.homeActive) home[side] = true;
    }
    if (hands.left.pad.secondary || !inputReady) return {base: [0, 0], head: [0, 0], arms: {left: null, right: null},
      grip: {left: null, right: null}, jog: null, scale: settings.scale, ratio: settings.ratio};
    const left = hands.left, right = hands.right;
    const head = right.tracked && !right.lostInput ? M.head(right.pad.stickX,right.pad.stickY) : [0,0];
    if (jogMode && !homePending) {
      const side = left.engage ? 'left' : 'right', hand = hands[side];
      const jog = hand.engage && hand.tracked && !hand.lostInput && !(left.engage && right.engage)
        ? {side, joint:jogJoint, value:-M.deadzone(hand.pad.stickY), engage:hand.engage} : null;
      return {base:[0,0], head:right.engage || right.jogStickHeld ? [0,0] : head,
        arms:{left:null,right:null}, grip:{left:null,right:null}, jog, scale:settings.scale, ratio:settings.ratio};
    }
    return {base: homePending || !left.tracked || left.lostInput ? [0, 0] : M.drive(left.pad.stickX, left.pad.stickY),
      head, arms, grip,
      home, scale: settings.scale, ratio: Math.max(.25, settings.ratio * (fine ? .5 : 1))};
  }
  function send(now) {
    if (!control || !activePage() || inFlight || now - lastSent < SEND_MS) return;
    inFlight = true; lastSent = now;
    const session = control, started = performance.now();
    post('/api/web/vr-input', {session_id: session.id, seq: session.seq++, ...payload()}, {signal: timeout(1500)})
      .then(data => {
        rtt = Math.round(performance.now() - started);
        if (control !== session) return;
        const before = robot?.vr?.arms || {};
        robot = data; robotNote = data.reason;
        acceptFeedback(data.vr?.feedback);
        if (!data.active) { stopControl(data.reason || '实机控制已停止'); return; }
        for (const side of ['left', 'right'])
          if (data.vr?.arms?.[side]?.state === 'boundary' && before[side]?.state !== 'boundary') pulse([side], .3, 40);
      })
      .catch(e => {
        if (control !== session) return;
        stopControl('控制已结束：' + e.message); pulse(['left', 'right'], 1, 300);
      })
      .finally(() => { inFlight = false; updates?.apply(); });
  }

  // ---------- XR session ----------
  async function enterVR() {
    if (xr) return;
    await updates?.check();
    if (updates?.state().pending || updates?.state().reloading) return;
    try {
      xr = await navigator.xr.requestSession('immersive-vr', {optionalFeatures: ['local-floor']});
    } catch (e) { status('无法进入 VR：' + e.message, true); return; }
    const session = xr;
    session.addEventListener('end', onEnd);
    session.addEventListener('visibilitychange', () => {
      if (session.visibilityState !== 'visible') stopControl('VR画面被系统界面遮挡，已停止');
    });
    try {
      const canvas = document.createElement('canvas');
      gl = canvas.getContext('webgl', {xrCompatible: true, antialias: true});
      if (!gl) throw new Error('浏览器没有 WebGL');
      if (gl.makeXRCompatible) await gl.makeXRCompatible();
      session.updateRenderState({baseLayer: new XRWebGLLayer(session, gl)});
      try { refSpace = await session.requestReferenceSpace('local-floor'); } catch { refSpace = await session.requestReferenceSpace('local'); }
      refSpace.addEventListener?.('reset', () => stopControl('VR坐标系已重置，请松开按键后重新校准并开启'));
      renderer = createRenderer(gl); placement = null;
      inputReady = false;
    } catch (e) {
      status('VR 初始化失败：' + e.message, true);
      try { await session.end(); } catch {}
      xr = null; gl = null; renderer = null; refreshButtons();
      return;
    }
    for (const [name, index] of Object.entries(CAMERAS)) cameraLoop(name, index);
    status('已进入 VR'); refreshButtons();
    session.requestAnimationFrame(onFrame);
  }
  function onEnd() {
    stopControl('已退出VR');
    xr = null; gl = null; renderer = null;
    frameTime = null;
    for (const h of Object.values(hands)) { h.pad={};h.tracked=false;h.state=null;h.pose=null; }
    for (const c of Object.values(cams)) c.stop = true;
    status('已退出 VR'); refreshButtons();
    updates?.check();
  }

  function onFrame(time, frame) {
    if (!xr) return;
    xr.requestAnimationFrame(onFrame);
    const viewer = frame.getViewerPose(refSpace);
    const dt = frameTime === null ? 0 : Math.min(.1, Math.max(0, (time - frameTime) / 1000)); frameTime = time;
    if (!viewer || viewer.emulatedPosition || xr.visibilityState !== 'visible' || document.hidden) {
      if (control || starting) stopControl('头显追踪或可见性丢失，已停止');
      return;
    }
    if (viewer && !placement) recenter(viewer, false);
    readInputs(frame, viewer, time);
    if (hands.left.pad.secondary) {
      inputReady = false;
      const x = M.deadzone(hands.right.pad.stickX), y = -M.deadzone(hands.right.pad.stickY);
      if (x || y) {
        settings.screenX = M.clamp(settings.screenX + x * .4 * dt, .6);
        settings.screenY = M.clamp(settings.screenY + y * .4 * dt, .6);
        screenAdjusted = true; syncScreen();
      }
      for (const h of Object.values(hands)) { h.engage = 0; h.state = null; }
    }
    if (settings.mode === 'preview') simulate(time);
    if (settings.mode === 'robot' && !control && !starting && inputReady && hasControlInput()) startControl();
    send(time);
    if (viewer) renderer.draw(frame, viewer, time);
  }

  function recenter(viewer, reset = true) {
    bodyYaw = M.yaw(viewer.transform.orientation);
    placePanels(viewer, reset);
  }
  function placePanels(viewer, reset = true) {
    const p = viewer.transform.position;
    const q = viewer.transform.orientation;
    placement = mat.mul(mat.translate(p.x, p.y, p.z),
      mat.mul(mat.rotY(M.yaw(q)), mat.rotX(M.clamp(M.orientation(q).pitch, 60) * Math.PI / 180)));
    if (reset) { settings.screenX = settings.screenY = 0; syncScreen(); }
  }

  function readInputs(frame, viewer, now) {
    const seen = new Set();
    for (const source of xr.inputSources) {
      const side = source.handedness;
      if (side !== 'left' && side !== 'right' || !source.gamepad) continue;
      seen.add(side);
      const h = hands[side], pad = M.readPad(source.gamepad, settings.scheme), previous = h.pad;
      lastPads[side] = pad.pressed;
      const pose = source.gripSpace && frame.getPose(source.gripSpace, refSpace);
      h.tracked = !!pose && !pose.emulatedPosition; h.pose = pose; h.source = source;
      if (!h.tracked) h.lostInput = true;
      else if (!pad.squeeze && !pad.primary && pad.trigger < .05 && Math.hypot(pad.stickX,pad.stickY) <= .15)
        h.lostInput = false;
      if (jogMode && side === 'right' && pad.squeeze) h.jogStickHeld = true;
      if (Math.hypot(pad.stickX,pad.stickY) <= .15) h.jogStickHeld = false;
      if (!h.tracked && pad.primary) { h.homeBlocked = true; h.homeUsed = true; }
      if (!pad.primary) h.homeBlocked = false;
      for (const key of ['primary', 'secondary', 'stickPress', 'squeeze'])
        if (pad[key] && !previous[key]) h.since[key] = now;
      h.pad = pad;
      h.homeActive = h.tracked && !h.homeBlocked && inputReady && C.homeHeld(pad, now - h.since.primary);
      if (h.homeActive) h.homeUsed = true;
      if (pad.primary) { h.engage = 0; h.state = null; }
      // Clutch: a new grip re-anchors; releasing or losing tracking lets go.
      if (pad.squeeze && !previous.squeeze && h.tracked && !h.lostInput && !pad.primary) {
        const q = pose.transform.orientation, p = pose.transform.position;
        h.engage = ++engageCounter; h.origin = [p.x, p.y, p.z];
        h.orientationOrigin = [q.x, q.y, q.z, q.w]; h.relativeAngles = {pitch: 0, roll: 0, yaw: 0};
        if (settings.mode === 'preview') simAnchor(side);
        pulse([side], .4, 30);
      }
      if (!pad.squeeze || !h.tracked) h.engage = 0;
      if (h.engage) {
        const p = pose.transform.position;
        const o = h.relativeAngles = M.relativeOrientation(pose.transform.orientation, h.orientationOrigin, h.relativeAngles);
        const body = M.toBody([p.x - h.origin[0], p.y - h.origin[1], p.z - h.origin[2]], bodyYaw);
        h.state = {pos: body.map(v => M.clamp(v, .99)), pitch: M.clamp(o.pitch, 180), roll: M.clamp(o.roll, 180)};
      } else h.state = null;
      buttons(side, pad, previous, now, viewer);
    }
    for (const side of ['left', 'right']) if (!seen.has(side)) {
      if (hands[side].pad.primary) { hands[side].homeBlocked = true; hands[side].homeUsed = true; }
      hands[side].homeActive = false;
      hands[side].lostInput = true;
      hands[side].engage = 0; hands[side].pad = {}; hands[side].tracked = false;
      hands[side].state = null; hands[side].source = null;
      hands[side].pose = null;
    }
    if (jogMode && hands.left.engage && hands.right.engage) {
      hands.left.engage = hands.right.engage = 0;
      inputReady = false;
      flash('两侧同时握住已暂停，松开握把和摇杆后再选一侧');
    }
    if (!inputReady && Object.values(hands).every(h => !h.pad.squeeze && !h.pad.primary && !h.pad.secondary &&
        Math.hypot(h.pad.stickX || 0, h.pad.stickY || 0) < .15 && (h.pad.trigger || 0) < .05)) inputReady = true;
  }
  function hasControlInput() {
    if (hands.left.pad.secondary || hands.right.pad.secondary) return false;
    return Object.values(hands).some(h => h.tracked && !h.lostInput &&
      (h.homeActive || (!h.pad.primary && (h.pad.squeeze || (h.pad.trigger || 0) > .05 || Math.hypot(h.pad.stickX || 0, h.pad.stickY || 0) > .15))));
  }
  function buttons(side, pad, previous, now, viewer) {
    const released = key => !pad[key] && previous[key];
    const short = key => released(key) && !hands[side].homeUsed && now - (hands[side].since[key] || 0) < SHORT_MS;
    if (side === 'right' && pad.secondary && !previous.secondary) {
      stopControl('已按 B 急停'); flash('已急停：关节保持，底盘停车', true);
      jogMode = false; inputReady = false;
    }
    if (side === 'left' && pad.secondary && !previous.secondary) screenAdjusted = false;
    if (side === 'left' && released('secondary')) {
      if (!screenAdjusted && viewer) { placePanels(viewer); flash('画面已按当前视线摆放，含上下角度'); }
      else flash('屏幕位置已保存');
    }
    if (side === 'left' && released('stickPress') && !pad.primary && !hands[side].homeUsed) {
      settings.scale = C.nextGear(settings.scale, speedMaximum()); syncSpeed(); flash(`速度 ${Math.round(settings.scale*100)}%`);
    }
    if (side === 'right' && released('stickPress') && !pad.primary && !hands[side].homeUsed) { fine = !fine; flash(fine ? '手臂精细模式：位移减半' : '手臂正常比例'); }
    if (short('primary') && !hands.left.pad.primary && !hands.right.pad.primary && viewer) {
      if (side === 'left') {
        if (Object.values(hands).some(h => h.pad.squeeze || h.pad.secondary ||
            Math.hypot(h.pad.stickX || 0,h.pad.stickY || 0) > .15 || (h.pad.trigger || 0) > .05)) {
          flash('先松开握把、扳机和摇杆，再短按 X 切换调整');
        } else {
          jogMode = !jogMode; inputReady = false;
          for (const h of Object.values(hands)) h.engage = 0;
          flash(jogMode ? '逐关节：短按 A 选关节，单侧握把和同侧摇杆调整' : '已返回手部跟随；松开后重新握把对齐');
        }
        return;
      }
      if (jogMode) {
        if (side === 'right') {
          if (Object.values(hands).some(h => h.engage || Math.abs(h.pad.stickY || 0) > .15)) flash('松开握把和摇杆再选关节');
          else { jogJoint = JOG_ORDER[(JOG_ORDER.indexOf(jogJoint) + 1) % JOG_ORDER.length]; flash('逐关节：' + JOINTS[jogJoint]); }
        }
        return;
      }
      if (hands.left.engage || hands.right.engage) flash('松开握把后才能重新校准');
      else { recenter(viewer); flash('已重新校准正前方'); }
    }
    if (!pad.primary) hands[side].homeUsed = false;
  }

  // ---------- offline preview ----------
  function resetSim() { sim.left = simArm(); sim.right = simArm(); sim.head = [0, 0]; sim.base = [0, 0, 0]; }
  function simAnchor(side) {
    const a = sim[side];
    try { a.anchor = {g: M.anchor(a.lift, a.elbow, a.wrist), pan: a.pan, roll: a.roll, pitch0: null}; }
    catch (e) { a.anchor = null; flash('预演：' + e.message); }
  }
  let simTime = null;
  function simulate(now) {
    const dt = simTime === null ? 0 : Math.min(.1, (now - simTime) / 1000); simTime = now;
    const p = payload();
    if (p.jog) {
      const key = ({1: 'pan', 2: 'lift', 3: 'elbow', 4: 'wrist', 5: 'roll'})[p.jog.joint];
      const arm = sim[p.jog.side];
      arm[key] = M.clamp(arm[key] + p.jog.value * Math.min(6, 6 * p.scale) * dt, 160);
    }
    for (const side of ['left', 'right']) {
      const a = sim[side], input = p.arms[side];
      if (p.home?.[side]) {
        const rate = Math.min(45, 18*p.scale)*dt;
        for (const [key,target] of Object.entries(C.HOME)) a[key] += M.clamp(target-a[key],rate);
        a.anchor = null;
        a.state = Object.entries(C.HOME).every(([key,target]) => Math.abs(a[key]-target)<.1) ? '已回正' : '回正中';
        continue;
      }
      if (p.grip[side] !== null) a.grip = p.grip[side];
      if (!input || !a.anchor) { a.state = input ? '不可用' : '空闲'; continue; }
      if (a.anchor.pitch0 === null) { a.anchor.pitch0 = input.pitch; a.anchor.roll0 = input.roll; }
      const delta = input.pos.map(v => v * p.ratio);
      const pitch = settings.orient ? M.wrap(input.pitch - a.anchor.pitch0) : 0;
      try {
        if (input.pos.some(v => Math.abs(v) > .6)) throw new Error('手柄追踪跳变');
        const r = M.follow(a.anchor.g, delta, pitch);
        Object.assign(a, {lift: r.lift, elbow: r.elbow, wrist: r.wrist, pan: a.anchor.pan + r.pan,
          roll: settings.orient ? a.anchor.roll + M.wrap(input.roll - a.anchor.roll0) : a.roll, state: r.edge ? '到边界' : '跟随中'});
      } catch (e) { a.state = '到边界'; }
    }
    sim.head[0] = M.clamp(sim.head[0] + p.head[0] * 30 * dt, 90); sim.head[1] = M.clamp(sim.head[1] + p.head[1] * 30 * dt, 60);
    const limits = readiness?.speed_limits, radius = limits?.radius_m ?? .0635, track = limits?.track_m ?? .25;
    const peak = Math.max(1,Math.abs(p.base[0])+Math.abs(p.base[1]));
    const speed = Math.min(160*settings.scale,limits?.base_max_raw ?? 800)*2*Math.PI*radius/4096;
    const v = p.base[0]*speed/peak, w = p.base[1]*speed*2/track/peak;
    sim.base[2] += w * dt; sim.base[0] += v * Math.cos(sim.base[2]) * dt; sim.base[1] += v * Math.sin(sim.base[2]) * dt;
  }

  // Live projections are built from the controller's sent targets and cached
  // encoders. Offline hand simulation must never masquerade as robot feedback.
  function acceptFeedback(data) {
    if (!data || data.source !== 'encoder_cache') return;
    feedback = data; feedbackReceived = performance.now();
    const valid = pose => pose && ['lift', 'elbow', 'wrist', 'pan', 'roll', 'grip'].every(k => Number.isFinite(pose[k]));
    for (const side of ['left', 'right']) {
      const a = data.arms?.[side];
      liveModel.measured[side] = valid(a?.measured) ? {...a.measured} : null;
      liveModel[side] = valid(a?.target) ? {...a.target} : null;
    }
    if (Array.isArray(data.head) && data.head.every(Number.isFinite)) liveModel.head = [...data.head];
  }
  function feedbackAge() {
    return Number.isFinite(feedback?.age_ms) ? feedback.age_ms + performance.now() - feedbackReceived : null;
  }
  function displayModel() { return settings.mode === 'robot' ? liveModel : sim; }
  function previewOptions() {
    const age = feedbackAge();
    return {jogMode, jointLabel: JOINTS[jogJoint], live: settings.mode === 'robot',
      feedbackFresh: age !== null && age < 1500};
  }
  function panelLayout() {
    if (settings.mode === 'robot') return [
      {name: 'head', at: [-.68, .28, -1.9], size: [.98, .735]},
      {name: 'preview', at: [.65, .22, -1.9], size: [1.36, .7933]},
      {name: 'left', at: [-1.02, -.45, -1.9], size: [.56, .42]},
      {name: 'right', at: [-.36, -.45, -1.9], size: [.56, .42]},
      {name: 'status', at: [.12, -1.14, -1.9], size: [1.5, .9]},
    ];
    return [
      {name: 'head', at: [0, .82, -1.8], size: [.64, .48]},
      {name: 'left', at: [-1.0, -.6, -1.45], size: [.56, .42]},
      {name: 'right', at: [1.0, -.6, -1.45], size: [.56, .42]},
      {name: 'status', at: [0, -1.12, -1.6], size: [1.2, .9]},
      {name: 'preview', at: [0, 0, -1.8], size: [1.65, .9625]},
    ];
  }

  // ---------- cameras ----------
  async function cameraLoop(name, index) {
    const c = cams[name] = {image: null, age: null, error: null, stop: false, fresh: false};
    while (!c.stop && xr) {
      try {
        const response = await fetch(`/api/platform/camera/${index}/live`, {signal: timeout(2500), cache: 'no-store'});
        if (!response.ok) throw new Error('无画面 ' + response.status);
        const age = response.headers.get('X-Frame-Age-Ms');
        c.age = age === null ? null : Number(age); c.receivedAt = performance.now();
        const next = await createImageBitmap(await response.blob());
        if (c.stop || !xr) { next.close(); break; }
        c.image?.close(); c.image = next; c.fresh = true; c.error = null;
        await sleep(90);
      } catch (e) { c.error = e.message; await sleep(1000); }
    }
    c.image?.close(); c.image = null;
  }
  const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
  // AbortSignal.timeout is missing on older headset browsers.
  function timeout(ms) { const c = new AbortController(); setTimeout(() => c.abort(), ms); return c.signal; }

  // ---------- feedback ----------
  let flashText = '', flashUntil = 0, flashBad = false;
  function flash(text, bad = false) { flashText = text; flashBad = bad; flashUntil = performance.now() + 2500; status(text, bad); }
  function pulse(sides, intensity, ms) {
    for (const side of sides) {
      const actuator = hands[side].source?.gamepad?.hapticActuators?.[0];
      try { actuator?.pulse?.(intensity, ms); } catch {}
    }
  }

  // ---------- rendering ----------
  const mat = {
    identity: () => new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]),
    translate(x, y, z) { const m = mat.identity(); m[12] = x; m[13] = y; m[14] = z; return m; },
    scale(x, y, z) { const m = mat.identity(); m[0] = x; m[5] = y; m[10] = z; return m; },
    rotY(t) { const m = mat.identity(), c = Math.cos(t), s = Math.sin(t); m[0] = c; m[2] = -s; m[8] = s; m[10] = c; return m; },
    rotX(t) { const m = mat.identity(), c = Math.cos(t), s = Math.sin(t); m[5] = c; m[6] = s; m[9] = -s; m[10] = c; return m; },
    rotation(q) { const m = mat.identity(); for (const [i,axis] of [[0,[1,0,0]],[1,[0,1,0]],[2,[0,0,1]]]) m.set(M.rotate([q.x,q.y,q.z,q.w],axis),i*4); return m; },
    mul(a, b) {
      const out = new Float32Array(16);
      for (let col = 0; col < 4; col++) for (let row = 0; row < 4; row++) {
        let sum = 0; for (let k = 0; k < 4; k++) sum += a[k * 4 + row] * b[col * 4 + k]; out[col * 4 + row] = sum;
      }
      return out;
    },
  };
  function createRenderer(gl) {
    const shader = (type, source) => { const s = gl.createShader(type); gl.shaderSource(s, source); gl.compileShader(s); return s; };
    const program = gl.createProgram();
    gl.attachShader(program, shader(gl.VERTEX_SHADER, 'attribute vec3 p;attribute vec2 uv;uniform mat4 P,V,W;varying vec2 t;void main(){t=uv;gl_Position=P*V*W*vec4(p,1.);}'));
    gl.attachShader(program, shader(gl.FRAGMENT_SHADER, 'precision mediump float;varying vec2 t;uniform sampler2D s;uniform vec4 c;uniform float u;void main(){gl_FragColor=u>.5?texture2D(s,t):c;}'));
    gl.linkProgram(program); gl.useProgram(program);
    const loc = name => gl.getUniformLocation(program, name), attr = name => gl.getAttribLocation(program, name);
    const buffer = data => { const b = gl.createBuffer(); gl.bindBuffer(gl.ARRAY_BUFFER, b); gl.bufferData(gl.ARRAY_BUFFER, new Float32Array(data), gl.STATIC_DRAW); return b; };
    const quad = buffer([-.5, -.5, 0, 0, 1, .5, -.5, 0, 1, 1, .5, .5, 0, 1, 0, -.5, -.5, 0, 0, 1, .5, .5, 0, 1, 0, -.5, .5, 0, 0, 0]);
    const solid = gl.createProgram();
    gl.attachShader(solid, shader(gl.VERTEX_SHADER, 'attribute vec3 p,n,c;uniform mat4 P,V,W;varying vec3 color;void main(){vec3 N=normalize(mat3(W)*n);float light=.48+.52*max(0.,dot(N,normalize(vec3(-.3,.8,.5))));color=c*light;gl_Position=P*V*W*vec4(p,1.);}'));
    gl.attachShader(solid, shader(gl.FRAGMENT_SHADER, 'precision mediump float;varying vec3 color;void main(){gl_FragColor=vec4(color,1.);}'));
    gl.linkProgram(solid);
    if (!gl.getProgramParameter(solid, gl.LINK_STATUS)) throw new Error('夹爪模型着色器不可用：' + gl.getProgramInfoLog(solid));
    const solidUniform = Object.fromEntries(['P', 'V', 'W'].map(n => [n, gl.getUniformLocation(solid, n)]));
    const solidAttr = Object.fromEntries(['p', 'n', 'c'].map(n => [n, gl.getAttribLocation(solid, n)]));
    const handMeshes = {left: {buffer: gl.createBuffer()}, right: {buffer: gl.createBuffer()}};
    const texture = () => {
      const t = gl.createTexture(); gl.bindTexture(gl.TEXTURE_2D, t);
      for (const [k, v] of [[gl.TEXTURE_MIN_FILTER, gl.LINEAR], [gl.TEXTURE_MAG_FILTER, gl.LINEAR], [gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE], [gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE]]) gl.texParameteri(gl.TEXTURE_2D, k, v);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, 1, 1, 0, gl.RGBA, gl.UNSIGNED_BYTE, new Uint8Array([40, 44, 50, 255]));
      return t;
    };
    const textures = {head: texture(), left: texture(), right: texture(), status: texture(), preview: texture(),
      controlsLeft: texture(), controlsRight: texture()};
    const controlCanvases = Object.fromEntries(['left','right'].map(side => {
      const canvas = document.createElement('canvas'); canvas.width=512; canvas.height=384; return [side,canvas];
    }));
    const controlKeys = {};
    const statusCanvas = document.createElement('canvas'); statusCanvas.width = 1024; statusCanvas.height = 768;
    let statusDrawn = 0, uploadedPreview = -1;
    const bind = (b, stride) => {
      gl.bindBuffer(gl.ARRAY_BUFFER, b);
      gl.enableVertexAttribArray(attr('p')); gl.vertexAttribPointer(attr('p'), 3, gl.FLOAT, false, stride, 0);
      gl.enableVertexAttribArray(attr('uv')); gl.vertexAttribPointer(attr('uv'), 2, gl.FLOAT, false, stride, 12);
    };
    gl.enable(gl.DEPTH_TEST);
    return {
      draw(frame, viewer, now) {
        for (const side of ['left', 'right']) {
          const h = hands[side], mesh = handMeshes[side];
          if (!h.tracked || !h.pose) continue;
          const grip = Math.round((h.pad.trigger || 0) * 128) / 128;
          const key = [grip,!!h.engage,h.pad.squeeze,h.pad.stickPress,h.pad.primary,h.pad.secondary].join(':');
          if (mesh.key !== key) {
            const data = Model.vertices(Model.hand(side, grip, !!h.engage,h.pad));
            gl.bindBuffer(gl.ARRAY_BUFFER, mesh.buffer); gl.bufferData(gl.ARRAY_BUFFER, data, gl.DYNAMIC_DRAW);
            mesh.count = data.length / 9; mesh.key = key;
          }
          const homeState = robot?.vr?.home?.[side]?.state;
          const labelKey = [Math.round(grip*20),h.pad.squeeze,h.pad.stickPress,h.pad.primary,h.pad.secondary,
            Math.round((h.pad.stickX||0)*20),Math.round((h.pad.stickY||0)*20),settings.scale,homeState,h.homeBlocked,h.homeActive].join(':');
          if (controlKeys[side] !== labelKey) {
            C.draw(controlCanvases[side],side,h.pad,{scale:settings.scale,homeState,homeBlocked:h.homeBlocked,homeActive:h.homeActive}); controlKeys[side]=labelKey;
            gl.bindTexture(gl.TEXTURE_2D,textures[side==='left'?'controlsLeft':'controlsRight']);
            gl.texImage2D(gl.TEXTURE_2D,0,gl.RGBA,gl.RGBA,gl.UNSIGNED_BYTE,controlCanvases[side]);
          }
        }
        for (const name of ['head', 'left', 'right']) {
          const c = cams[name];
          if (c?.fresh && c.image) { gl.bindTexture(gl.TEXTURE_2D, textures[name]); gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, c.image); c.fresh = false; }
        }
        if (now - statusDrawn > 200) {
          drawStatus(statusCanvas); statusDrawn = now;
          gl.bindTexture(gl.TEXTURE_2D, textures.status); gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, statusCanvas);
        }
        if (uploadedPreview !== previewVersion) {
          gl.bindTexture(gl.TEXTURE_2D, textures.preview); gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, previewBitmap || preview2d);
          uploadedPreview = previewVersion;
        }
        const layer = xr.renderState.baseLayer;
        gl.bindFramebuffer(gl.FRAMEBUFFER, layer.framebuffer);
        gl.clearColor(.07, .08, .1, 1); gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
        for (const view of viewer.views) {
          gl.useProgram(program);
          const v = layer.getViewport(view); gl.viewport(v.x, v.y, v.width, v.height);
          gl.uniformMatrix4fv(loc('P'), false, view.projectionMatrix);
          gl.uniformMatrix4fv(loc('V'), false, view.transform.inverse.matrix);
          bind(quad, 20); gl.uniform1f(loc('u'), 1);
          for (const panel of panelLayout()) {
            const {at, size} = panel;
            gl.bindTexture(gl.TEXTURE_2D, textures[panel.name]);
            const screen = mat.mul(placement, mat.translate(settings.screenX, settings.screenY, 0));
            gl.uniformMatrix4fv(loc('W'), false, mat.mul(screen, mat.mul(mat.translate(...at), mat.scale(...size, 1))));
            gl.drawArrays(gl.TRIANGLES, 0, 6);
          }
          gl.useProgram(solid);
          gl.uniformMatrix4fv(solidUniform.P, false, view.projectionMatrix);
          gl.uniformMatrix4fv(solidUniform.V, false, view.transform.inverse.matrix);
          for (const side of ['left', 'right']) {
            const h = hands[side]; if (!h.tracked || !h.pose) continue;
            const mesh = handMeshes[side];
            gl.bindBuffer(gl.ARRAY_BUFFER, mesh.buffer);
            for (const [name, offset] of [['p', 0], ['n', 12], ['c', 24]]) {
              gl.enableVertexAttribArray(solidAttr[name]); gl.vertexAttribPointer(solidAttr[name], 3, gl.FLOAT, false, 36, offset);
            }
            gl.uniformMatrix4fv(solidUniform.W, false, h.pose.transform.matrix);
            gl.drawArrays(gl.TRIANGLES, 0, mesh.count);
          }
          gl.useProgram(program); bind(quad,20); gl.uniform1f(loc('u'),1);
          for (const side of ['left','right']) {
            const h=hands[side]; if(!h.tracked || !h.pose) continue;
            const p=h.pose.transform.position, q=viewer.transform.orientation;
            const offset=M.rotate([q.x,q.y,q.z,q.w],[side==='left'?-.13:.13,.18,0]);
            const world=mat.mul(mat.translate(p.x+offset[0],p.y+offset[1],p.z+offset[2]),mat.mul(mat.rotation(q),mat.scale(.25,.1875,1)));
            gl.bindTexture(gl.TEXTURE_2D,textures[side==='left'?'controlsLeft':'controlsRight']);
            gl.uniformMatrix4fv(loc('W'),false,world); gl.drawArrays(gl.TRIANGLES,0,6);
          }
        }
      },
    };
  }

  const ARM_STATE = {idle: '空闲', following: '跟随中', adjusting: '逐关节调整', homing: '回正中', home_complete: '已回正', boundary: '到边界', unavailable: '不可用'};
  function drawStatus(canvas) {
    const g = canvas.getContext('2d'), W = canvas.width, H = canvas.height;
    g.fillStyle = '#11161c'; g.fillRect(0, 0, W, H);
    g.fillStyle = '#e8edf2'; g.font = 'bold 34px system-ui, sans-serif';
    const preview = settings.mode === 'preview';
    const head = preview ? '预演模式（不连机器人）' : control ? '实机控制中' : '实机控制未开启';
    g.fillText(head+(loadedRelease && window.VRUpdates?.valid(loadedRelease)?' · '+loadedRelease.slice(0,8):''), 28, 52);
    g.font = '24px system-ui, sans-serif'; g.fillStyle = control ? '#86efac' : '#fbbf24';
    const hint = updates?.state().pending ? '发现新版本，退出 VR 后自动更新' :
      preview ? '离线预演；退出 VR 后在页面选择实机' : (robotNote || '直接操作手柄；B 停止');
    wrapText(g, hint, 28, 90, W - 56, 30);
    g.fillStyle = '#cbd5e1'; g.font = '23px system-ui, sans-serif';
    const lines = [];
    lines.push(jogMode ? `逐关节 ${JOINTS[jogJoint]} · 同侧握把与摇杆 · A 选择 · X 返回` : '手部跟随 · 短按 X 切换逐关节');
    for (const side of ['left', 'right']) {
      const name = side === 'left' ? '左臂' : '右臂';
      const c = readiness?.channels?.[side];
      if (preview) lines.push(`${name}：${sim[side].state || '空闲'}　夹爪 ${Math.round((hands[side].pad.trigger || 0) * 100)}%`);
      else if (c && !c.enabled) lines.push(`${name}受限：${c.reason}`);
      else {
        const a = robot?.vr?.arms?.[side], gr = robot?.vr?.grip?.[side];
        lines.push(`${name}：${ARM_STATE[a?.state] || '未开启'}　夹爪：${gr?.holding ? '轻夹保持' : gr?.active ? '跟随扳机' : '未接管'}`);
        if (a?.reason) lines.push(a.reason);
        if (gr?.reason) lines.push(gr.reason);
        if (c) lines.push(c.follow_ready ? `${name}跟随已就绪：可松开重握` : `${name}跟随待准备：${c.follow_reason}`);
      }
    }
    const trackedHands = ['left','right'].filter(s => hands[s].tracked && hands[s].pose);
    if (trackedHands.length) lines.push('握把姿态变化 ' + trackedHands.map(s => {
      const o = hands[s].state;
      return `${s === 'left' ? '左' : '右'} ` + (o ? `俯仰${o.pitch.toFixed(0)}°／旋转${o.roll.toFixed(0)}°` : '未接合');
    }).join('　'));
    if (!preview) {
      for (const key of ['head', 'base']) {
        const c = readiness?.channels?.[key];
        if (c && !c.enabled) lines.push(`${key === 'head' ? '头部' : '底盘'}受限：${c.reason}`);
      }
      if (jogMode) lines.push(`左 / 右编码器 ${['left','right'].map(s=>readiness?.channels?.[s]?.joints?.[jogJoint]?.position ?? '—').join(' / ')} · 最高 6°/s · 松开保持`);
      lines.push(`往返 ${rtt ?? '—'} ms　服务端 ${robot?.vr?.tick_ms ?? '—'} ms`);
      const age = feedbackAge();
      lines.push(`三视图：实色为已发送目标，白线为编码器；反馈 ${age === null ? '未知' : Math.round(age) + 'ms'}`);
    }
    lines.push(`速度档位 ${Math.round(settings.scale * 100)}%　手臂比例 ${(settings.ratio * (fine ? .5 : 1)).toFixed(2)}×`);
    lines.push('画面帧龄 ' + ['head', 'left', 'right'].map(n => `${({head: '头', left: '左', right: '右'})[n]} ${cams[n]?.error ? '无' : cams[n]?.age != null ? Math.round(cams[n].age + performance.now() - cams[n].receivedAt) + 'ms' : '—'}`).join('　'));
    lines.push('Y 摆屏；Y＋右摇杆调屏；B 只停止，保留当前模式');
    lines.push('长按 X 回正左臂；长按 A 回正右臂；松开保持');
    lines.push(`按键 左[${lastPads.left.join(',')}] 右[${lastPads.right.join(',')}]`);
    let y = 158;
    for (const line of lines) { y = wrapText(g, line, 28, y, W - 56, 28) + 34; }
    if (performance.now() < flashUntil) {
      g.fillStyle = flashBad ? '#7f1d1d' : '#1e3a8a'; g.fillRect(0, H - 84, W, 84);
      g.fillStyle = '#fff'; g.font = 'bold 23px system-ui, sans-serif';
      wrapText(g, flashText, 28, H - 50, W - 56, 28);
    }
  }

  function wrapText(g, text, x, y, width, line) {
    let current = '';
    for (const ch of String(text)) {
      if (g.measureText(current + ch).width > width) { g.fillText(current, x, y); y += line; current = ch; } else current += ch;
    }
    if (current) g.fillText(current, x, y);
    return y;
  }
  function drawPreview(canvas) {
    window.VRPreview.draw(canvas, displayModel(), previewOptions());
  }
  const controllerGuideKeys = {};
  function drawControllerGuides() {
    for (const side of ['left','right']) {
      const pad=hands[side].pad,homeState=robot?.vr?.home?.[side]?.state;
      const key=JSON.stringify([pad,settings.scale,homeState,hands[side].homeBlocked,hands[side].homeActive]);
      if(controllerGuideKeys[side]===key)continue;
      controllerGuideKeys[side]=key;
      C.draw($('controls-'+side),side,pad,{scale:settings.scale,homeState,homeBlocked:hands[side].homeBlocked,homeActive:hands[side].homeActive});
    }
  }
  function startPreviewWorker() {
    if (previewWorker || typeof Worker === 'undefined' || typeof OffscreenCanvas === 'undefined') return;
    const worker = previewWorker = new Worker('/assets/vr-preview.js'+
      (window.VRUpdates?.valid(loadedRelease)?'?v='+loadedRelease:''));
    previewRender.worker = true;
    worker.onmessage = event => {
      if (previewWorker !== worker) { event.data.bitmap.close(); return; }
      const started = performance.now(), previous = previewBitmap;
      previewBitmap = event.data.bitmap;
      preview2d.getContext('2d').drawImage(previewBitmap, 0, 0);
      previous?.close();
      previewVersion++; previewRender.frames++; previewRender.pending = false;
      previewRender.drawMs = event.data.drawMs; previewRender.presentMs = performance.now() - started;
    };
    worker.onerror = event => {
      previewRender.error = event.message || '夹爪绘制线程不可用';
      worker.terminate(); previewWorker = null; previewRender.worker = false; previewRender.pending = false;
      previewKey = null;
    };
  }
  function updatePreview() {
    if (!activePage() || previewRender.pending) return;
    const pose = side => {
      const a = displayModel()[side];
      return a ? {lift:a.lift, elbow:a.elbow, wrist:a.wrist, pan:a.pan, roll:a.roll, grip:a.grip, anchor:!!a.anchor} : null;
    };
    const model = displayModel();
    const job = {width:preview2d.width, height:preview2d.height,
      sim:{left:pose('left'), right:pose('right'), head:[...model.head], base:[...model.base], measured: model.measured},
      options:previewOptions()};
    const key = JSON.stringify(job);
    if (key === previewKey) return;
    previewKey = key;
    if (!previewWorker) { drawPreview(preview2d); previewVersion++; return; }
    previewRender.pending = true; previewWorker.postMessage(job);
  }

  // ---------- lifecycle ----------
  window.addEventListener('message', e=>{
    if(e.origin!==location.origin || e.source!==window.parent || e.data?.type!=='studio-page')return;
    if(!e.data.active){
      if(control||starting)stopControl('已离开 VR 页面，清除旧输入');
      if(xr)xr.end().catch(()=>{});
    }
  });
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) stopControl('页面切到后台，已停止');
    else updates?.check();
  });
  window.addEventListener('pagehide', () => {
    stopControl('页面关闭，已停止'); previewWorker?.terminate(); previewWorker = null;
    previewRender.worker = false; previewRender.pending = false; previewBitmap?.close(); previewBitmap = null; previewKey = null;
  });
  window.addEventListener('pageshow', ()=>{startPreviewWorker();updates?.check();});
  window.addEventListener('focus', ()=>updates?.check());
  bindSettings(); checkReady(); pollRobot(); pollReadiness();
  drawControllerGuides(); setInterval(()=>{if(activePage())drawControllerGuides();},100);
  setInterval(() => { if(activePage()){pollRobot();pollReadiness();} }, 1500);
  const preview2d = $('preview-views');
  drawPreview(preview2d); previewVersion++; startPreviewWorker(); updatePreview(); setInterval(updatePreview, 200);
  updates?.check();setInterval(()=>{if(activePage())updates?.check();},5000);
  window.XLeRobotVR = {hands, sim, settings, payload, drawStatus, drawPreview, drawControllerGuides, displayModel, panelLayout,
    state: () => ({control: !!control, starting: !!starting, robot, robotNote, readiness, jogMode, jogJoint, inputReady,
      feedbackAgeMs: feedbackAge(), previewRender:{...previewRender}, updates:updates?.state(), xrActive: !!xr, placement: placement ? Array.from(placement) : null})};
})();
