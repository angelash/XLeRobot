'use strict';
// Pure key mapping is shared by browser interaction tests.
const TeleopKeys = (() => {
  const common = {ArrowUp:'base.forward',ArrowDown:'base.back',ArrowLeft:'base.left',ArrowRight:'base.right',
    KeyI:'head.up',KeyJ:'head.left',KeyK:'head.down',KeyL:'head.right',KeyU:'arm.open',KeyO:'arm.close'};
  const integrated = {KeyW:'arm.up',KeyS:'arm.down',KeyA:'arm.retract',KeyD:'arm.extend',KeyQ:'arm.pan_left',
    KeyE:'arm.pan_right',KeyR:'arm.pitch_up',KeyF:'arm.pitch_down',KeyZ:'arm.roll_left',KeyC:'arm.roll_right'};
  function action(code, mode, joint) {
    if (common[code]) return common[code];
    if (mode === 'joints' && (code === 'BracketLeft' || code === 'BracketRight'))
      return `joint.${joint}.${code === 'BracketRight' ? 'plus' : 'minus'}`;
    return mode === 'integrated' ? integrated[code] : undefined;
  }
  const editing = node => Boolean(node?.closest?.('input,textarea,select,[contenteditable]:not([contenteditable="false"]),[role="textbox"]'));
  return {action, editing};
})();
if (typeof module !== 'undefined') module.exports = TeleopKeys;

if (typeof document !== 'undefined') (() => {
  const $ = id => document.getElementById(id);
  const labels = ['肩水平','肩抬升','肘关节','腕俯仰','腕旋转','夹爪'];
  const keys = new Set(), pointers = new Map();
  let token = null, seq = 0, arm = 'left', mode = 'integrated', joint = 1, status = null;
  let inFlight = 0, starting = false, generation = 0, pollBusy = false;
  let lastStatus = 0, ownedAt = 0, awaitingStop = false, lastLocalOwner = false;
  let saving=false, recordError='';
  let lastReason = '按住才动，松开保持；空格或 Esc 停止。';
  let pageActive = window.parent === window || window.parent.location.hash.split('/')[0] === '#teleop';

  async function api(path, payload, keepalive = false) {
    const res = await fetch(path, payload === undefined ? {signal:AbortSignal.timeout(2500)} : {
      method:'POST', headers:{'Content-Type':'application/json'}, body:JSON.stringify(payload), keepalive,
      signal:AbortSignal.timeout(keepalive ? 6000 : path.endsWith('/start') ? 12000 : 1800)});
    const data = await res.json();
    if (!res.ok) throw new Error(typeof data.detail === 'string' ? data.detail : '控制请求未通过');
    return data;
  }
  async function controlRequest(operation, body){
    if(!status?.runtime?.web_control?.request_receipts||!globalThis.crypto?.getRandomValues){
      return api('/api/web/'+operation,body,operation==='stop');
    }
    const bytes=crypto.getRandomValues(new Uint8Array(16));
    const requestId=Array.from(bytes,n=>n.toString(16).padStart(2,'0')).join('');
    try{
      return await api('/api/web/'+operation,{...body,request_id:requestId},operation==='stop');
    }catch(error){
      // On timeout, read a non-secret receipt. Never retry a write or
      // reconstruct the authority of a lost start response.
      let receipt;
      try{receipt=await api('/api/web/receipt?request_id='+requestId);}catch{}
      if(receipt?.phase==='acknowledged'){
        if(operation==='stop')return {active:false,reason:'退出请求已处理'};
        throw Error('开启请求已处理，当前页缺少会话凭证，请核对控制状态');
      }
      if(receipt?.phase==='pending')throw Error('控制端仍在处理，请核对回执');
      throw error;
    }
  }
  function actions() {
    return [...new Set([...keys].map(k => TeleopKeys.action(k,mode,joint)).filter(Boolean).concat([...pointers.values()].map(p=>p.action)))].sort();
  }
  function paintHeld() {
    const active = actions();
    document.querySelectorAll('[data-motion]').forEach(b => b.classList.toggle('pressed',active.includes(b.dataset.motion)));
    $('held-keys').textContent = active.length ? active.join(' · ') : '全部松开';
  }
  function clearHeld() {
    keys.clear(); pointers.clear(); paintHeld();
  }
  function release() { clearHeld(); if(token) send(true); }
  function end(reason = '已释放本页输入') {
    generation++; const previous = token; token = null;
    const ending = generation;
    if(previous)awaitingStop=true;
    clearHeld(); lastReason = reason; render();
    if(!previous)return;
    return controlRequest('stop',{session_id:previous}).then(data => {
      if(generation===ending){
        lastReason=/失败|未确认/.test(data.reason)?data.reason:'网页控制已退出 · 设备停稳待核对';
        render();
      }
      return data;
    }).catch(() => {
      const message='停止请求未获回执，等待控制端状态';
      if(generation===ending){lastReason=message;render();}
      return {errors:[message]};
    });
  }
  window.StudioKeys={
    owns:()=>Boolean(token||starting),
    stop:()=>end('已请求停止网页输入')
  };
  async function send(urgent = false) {
    if (!token || (!urgent && inFlight)) return;
    if (!pageActive || document.hidden || Date.now()-lastStatus > 2500) {end('页面或遥测不可用，已结束控制');return;}
    const current = token, number = seq++;
    const packet = {session_id:current,seq:number,actions:actions(),arm,
      scale:keys.has('ShiftLeft')||keys.has('ShiftRight') ? .2 : Number($('speed').value)/100};
    inFlight++;
    try {
      const data = await api('/api/web/input',packet);
      if(token === current && number === seq-1 && !data.active) end(data.reason);
    } catch(e) {
      // A newer neutral packet can overtake an old held packet. Its stale-seq
      // rejection is expected and must not revoke the accepted release.
      if(token === current && number === seq-1) end('输入中断：'+e.message);
    } finally { inFlight--; }
  }
  function render() {
    const online = Boolean(status?.upstream_connected), remote = status?.runtime?.web_control;
    const owned = Boolean(token), occupied = status?.runtime?.controller?.controller === 'online';
    if(window.parent!==window && lastLocalOwner!==(owned||starting)){
      lastLocalOwner=owned||starting;
      window.parent.postMessage({type:'studio-control'},location.origin);
    }
    const demo=status?.demo;
    $('quick-record').disabled=saving||!demo||!online||Boolean(status?.recording);
    $('quick-record').textContent=demo?.active?'结束录制':'开始录制';
    $('quick-purpose').disabled=saving||!!demo?.active;
    $('quick-review').hidden=!!demo?.active||owned||starting;
    $('quick-state').textContent=recordError||(demo?.active?
      `${demo.phase==='waiting_manual'?'等待手动输入':demo.phase==='waiting_cameras'?'等待三路新帧':demo.phase==='saving'?'正在保存':'录制中'} · ${demo.ticks} 拍 · 丢弃 ${demo.dropped}`:
      demo?'三路画面 · 5 Hz · 最长 60 秒':'等待同步录制服务');
    $('connection').textContent = online ? `${status.runtime.ports?.reduce((n,p)=>n+p.motors.length,0)||0} / 16 电机在线` : '控制服务离线';
    $('connection').className = 'pill ' + (online ? 'live' : 'error');
    $('signal').classList.toggle('live',owned);
    $('session-state').textContent = owned ? '控制已开启 · 按住才动' : occupied ? '其他控制会话正在使用' : '尚未开启控制';
    $('session-detail').textContent = lastReason;$('session-detail').title=lastReason;
    $('start').disabled = !online || !$('confirm').checked || owned || occupied || starting || awaitingStop || !pageActive || Boolean(status?.recording);
    $('end').disabled = !owned; $('confirm').disabled = owned || starting;
    document.querySelectorAll('[data-motion]').forEach(b => {
      const needsIK = ['arm.extend','arm.retract','arm.up','arm.down'].includes(b.dataset.motion);
      b.disabled = !owned || (needsIK && !ikReady());
    });
    const ports = status?.runtime?.control_settings?.logical_ports || {};
    $('arm-port').textContent = arm === 'both' ? '双臂 · 同向控制' : `${arm==='left'?'物理左臂':'物理右臂'} ${ports[arm]||''}`;
    $('ik-status').textContent = ikReady() ? '已读取联动参考；在当前限位内按住微调。' : '此臂联动参考未就绪；可使用逐关节按钮。';
    const readings = selectedMotors();
    document.querySelectorAll('[data-reading]').forEach(el => {
      const i=Number(el.dataset.reading), values=readings.filter(m=>m.id===i);
      el.textContent = values.length ? values.map(m=>{
        const target=Number.isFinite(m.goal)&&m.goal>=m.min&&m.goal<=m.max;
        return `${m.side} ${m.position} · 目标 ${target?m.goal:'—'} · 差 ${target?m.goal-m.position:'—'}`;
      }).join(' / ') : '等待读取编码器';
      el.title=values.map(m=>`${m.side} 限位 ${m.min}–${m.max}`).join(' / ');
    });
    const wheels = status?.runtime?.ports?.find(p=>p.port==='COM4')?.motors.filter(m=>m.id>=9)||[];
    $('base-telemetry').textContent = wheels.length ? wheels.map(m=>`轮${m.id} 目标 ${m.goal_velocity} · ${m.voltage}V · ${m.temperature}°C`).join(' / ') : '轮速与设备状态等待读取';
    if(remote?.blocked && Object.keys(remote.blocked).length && owned)
      $('session-detail').textContent = '部分设备未接入：'+Object.entries(remote.blocked).map(([k,v])=>k+' '+v).join('；');
  }
  function selectedMotors() {
    const ports = status?.runtime?.control_settings?.logical_ports || {};
    return (arm==='both'?['left','right']:[arm]).flatMap(s =>
      (status?.runtime?.ports?.find(p=>p.port===ports[s])?.motors||[]).map(m=>({...m,side:s==='left'?'左':'右'})));
  }
  function ikReady() {
    const ready = status?.runtime?.original_readiness || {};
    return (arm==='both'?['left','right']:[arm]).every(s=>ready[s+'_position']?.ready);
  }
  function selectArm(value) {
    release(); arm=value;
    document.querySelectorAll('[data-arm]').forEach(b=>{b.classList.toggle('selected',b.dataset.arm===arm);b.setAttribute('aria-pressed',b.dataset.arm===arm);});
    render();
  }
  function selectMode(value) {
    release(); mode=value;
    $('integrated-controls').hidden=mode!=='integrated'; $('joint-controls').hidden=mode!=='joints';
    document.querySelectorAll('[data-mode]').forEach(b=>{b.classList.toggle('selected',b.dataset.mode===mode);b.setAttribute('aria-selected',b.dataset.mode===mode);});
  }
  $('joint-rows').innerHTML=labels.map((name,i)=>`<div class="joint-row"><input type="radio" name="joint" id="joint-${i+1}" value="${i+1}" ${i===0?'checked':''} aria-label="选择${name}"><label for="joint-${i+1}">${name}<small data-reading="${i+1}">等待读取编码器</small></label><button class="motion" data-motion="joint.${i+1}.minus" aria-label="${name}负向">−</button><button class="motion" data-motion="joint.${i+1}.plus" aria-label="${name}正向">+</button></div>`).join('');
  function panel(name){
    release();
    document.querySelector('.control-deck').dataset.panel=name;
    document.querySelectorAll('.panel-choice button').forEach(b=>b.setAttribute('aria-pressed',String(b.dataset.panel===name)));
  }
  document.querySelectorAll('.panel-choice button').forEach(b=>b.onclick=()=>panel(b.dataset.panel));
  function focusJoint(parts){
    if(token||starting||!['left','right'].includes(parts?.[1])||!/^[1-6]$/.test(parts[2]))return;
    panel('arms');selectArm(parts[1]);selectMode('joints');joint=Number(parts[2]);
    $('joint-'+joint).checked=true;
    if(innerWidth>760)document.querySelector('.arms')?.scrollIntoView({block:'nearest'});
  }
  $('confirm').addEventListener('change',render);
  $('quick-record').addEventListener('click',async()=>{
    if(saving||!status?.demo)return;
    release();
    const demo=status.demo,purpose=$('quick-purpose').value;
    saving=true;recordError='';render();
    try{
      if(demo.active){
        await api(`/api/platform/demos/${demo.id}/stop`,{});
      }else{
        const task=$('quick-purpose').selectedOptions[0].textContent+' · 键盘';
        await api('/api/platform/demos/start',{task,purpose,seconds:60,fps:5});
      }
      await poll();
    }catch(error){recordError='录制状态待核对 · '+error.message;}
    finally{saving=false;render();}
  });
  $('start').addEventListener('click',async()=>{
    if($('start').disabled)return;
    const current=++generation; starting=true; clearHeld(); render();
    try {
      const result=await controlRequest('start',{confirmed:$('confirm').checked});
      if(current!==generation || !pageActive || document.hidden) {
        await controlRequest('stop',{session_id:result.session_id}); return;
      }
      token=result.session_id;seq=0;lastReason=result.reason;ownedAt=lastStatus=Date.now();
      document.activeElement?.blur();document.body.focus({preventScroll:true});
      await send(true);
    } catch(e) {lastReason=e.message;awaitingStop=true;}
    finally {starting=false;render();}
  });
  $('end').addEventListener('click',()=>end());
  $('stop').addEventListener('click',()=>{
    if(token || starting)end('已点击立即停止');
    else api('/api/controller/stop',{}).then(()=>{lastReason='已请求停止当前控制';render();}).catch(e=>{lastReason=e.message;render();});
  });
  $('release').addEventListener('click',release);
  document.querySelectorAll('[data-arm]').forEach(b=>b.addEventListener('click',()=>selectArm(b.dataset.arm)));
  document.querySelectorAll('[data-mode]').forEach(b=>b.addEventListener('click',()=>selectMode(b.dataset.mode)));
  document.querySelectorAll('[name=joint]').forEach(b=>b.addEventListener('change',()=>{release();joint=Number(b.value);}));
  $('speed').addEventListener('input',()=>{$('speed-value').textContent=`${Number($('speed').value)<=50?'慢速':'标准'} · ${$('speed').value}%`;release();});
  document.querySelectorAll('[data-motion]').forEach(b=>{
    b.addEventListener('pointerdown',e=>{
      if(!token || b.disabled || e.button!==0)return;
      e.preventDefault();b.setPointerCapture(e.pointerId);pointers.set(e.pointerId,{action:b.dataset.motion});paintHeld();send(true);
    });
    const up=e=>{if(pointers.delete(e.pointerId)){paintHeld();send(true);}};
    for(const event of ['pointerup','pointercancel','lostpointercapture'])b.addEventListener(event,up);
    b.addEventListener('pointermove',e=>{
      if(!pointers.has(e.pointerId))return;
      const rect=b.getBoundingClientRect();
      if(e.clientX<rect.left || e.clientY<rect.top || e.clientX>rect.right || e.clientY>rect.bottom)up(e);
    });
    b.addEventListener('contextmenu',e=>{e.preventDefault();release();});
    // Keyboard activation of a focused hold button never latches a movement.
  });
  function keydown(e) {
    if((token||starting) && (e.code==='Space'||e.code==='Escape')){e.preventDefault();end('键盘立即停止');return;}
    if(!token || e.repeat || $('help-dialog').open || TeleopKeys.editing(e.target))return;
    if(e.ctrlKey||e.altKey||e.metaKey){release();return;}
    if(['Digit1','Digit2','Digit3'].includes(e.code)){e.preventDefault();selectArm({Digit1:'left',Digit2:'right',Digit3:'both'}[e.code]);return;}
    const motion=TeleopKeys.action(e.code,mode,joint);
    if(motion || e.code.startsWith('Shift')){
      if(motion && ['arm.up','arm.down','arm.extend','arm.retract'].includes(motion) && !ikReady())return;
      e.preventDefault();keys.add(e.code);paintHeld();send(true);
    }
  }
  function keyup(e){if(keys.delete(e.code)){e.preventDefault();paintHeld();send(true);}}
  window.addEventListener('keydown',keydown,true);window.addEventListener('keyup',keyup,true);
  document.addEventListener('focusin',e=>{if(TeleopKeys.editing(e.target))release();});
  window.addEventListener('blur',()=>{if(token||starting)end('页面失去焦点，已结束控制');});
  document.addEventListener('visibilitychange',()=>{
    if(document.hidden){
      if(token||starting)end('页面进入后台，输入已切断');
      window.TeleopCameras?.setActive(false);
    }else if(pageActive){
      window.TeleopCameras?.setActive(true);
      poll();
    }
  });
  window.addEventListener('pagehide',()=>{end('页面已离开');window.TeleopCameras?.setActive(false);});
  window.addEventListener('message',e=>{
    if(e.origin!==location.origin||e.source!==window.parent||e.data?.type!=='studio-page')return;
    pageActive=e.data.active===true;window.TeleopCameras?.setActive(pageActive);
    if(!pageActive){if(token||starting)end('已离开键盘遥控页');}
    else {focusJoint(e.data.parts);poll();}
  });
  if(window.parent!==window) {
    window.parent.addEventListener('blur',()=>{if(token||starting)end('浏览器失去焦点，已结束控制');});
    window.parent.document.addEventListener('keydown',e=>{
      if((token||starting)&&(e.code==='Space'||e.code==='Escape')){e.preventDefault();end('键盘立即停止');}
    },true);
    window.parent.addEventListener('hashchange',()=>{
      pageActive=window.parent.location.hash.split('/')[0]==='#teleop';window.TeleopCameras?.setActive(pageActive);
      if(!pageActive&&(token||starting))end('已切换工作区');
    });
  }
  async function poll() {
    if(pollBusy||document.hidden||!pageActive)return;
    pollBusy=true;const requestedAt=Date.now(),atGeneration=generation;
    try {
      const reply=await api('/api/platform/status?compact=true');
      if(!pageActive||document.hidden||atGeneration!==generation)return;
      status=reply;lastStatus=Date.now();
      if(awaitingStop&&!starting&&status.upstream_connected&&status.runtime?.web_control?.active===false){
        awaitingStop=false;
        lastReason='网页会话已退出 · 设备停稳待核对';
      }
      if(token && requestedAt>=ownedAt && !status.runtime?.web_control?.active)end(status.runtime?.web_control?.reason||'控制端已结束会话');
    } catch(e){status=null;if(token)end('遥测中断，已结束控制');}
    finally{pollBusy=false;render();}
  }
  $('help-open').addEventListener('click',()=>{release();$('help-dialog').showModal();});
  $('help-close').addEventListener('click',()=>$('help-dialog').close());
  window.TeleopCameras?.mount(release);window.TeleopCameras?.setActive(pageActive);
  setInterval(()=>send(),100);setInterval(poll,1000);render();poll();
})();
