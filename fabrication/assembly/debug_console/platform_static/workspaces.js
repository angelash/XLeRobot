'use strict';

const StudioDesk = (() => {
  const byId = id => document.getElementById(id);
  const areas = [
    ['home','操作台','control', [['home','观察'],['teleop','键盘'],['control','手柄'],['vr','VR']]],
    ['fieldmap','空间地图','fieldmap', [['fieldmap','空间地图'],['obstacle','实时避障']]],
    ['tasks','任务','grasp', [['tasks','当前任务'],['grasp','单臂抓放'],['fieldmap/scan','空间探索']]],
    ['demos','记录','data', [['demos','示范与复核'],['data','轨迹与姿态'],['history','历史资料']]],
    ['devices','设备','devices', [['devices','连接与维护'],['phones','手机视觉'],['storage','存储']]],
    ['lab','实验室','simulation', [['lab','实验室'],['simulation','仿真'],['vision','视觉'],['learning','策略'],['autonomy','标定与算力'],['demos/research','几何复算']]],
    ['manual','帮助','manual', [['manual','图文手册'],['capabilities','能力与源码'],['overview','旧版总览']]]
  ];
  const names = ['肩水平','肩抬升','肘关节','腕俯仰','腕旋转','夹爪'];
  const tasks = {
    grasp:['抓放','/api/platform/grasp/stop'],
    calibration:['转角校对','/api/platform/fieldmap/turn-calibration/stop'],
    autonomy:['自主任务','/api/platform/fieldmap/autonomy/stop'],
    scan:['局部扫描','/api/platform/fieldmap/local-scan/stop']
  };
  const docs = [
    ['空间地图与历史','fieldmap/history','按时间定位原始照片与动作记录'],
    ['地图快照','fieldmap/plan','查看物体、障碍与手工修订'],
    ['三维重建','fieldmap/cloud','切换相机坐标与历史点云分卷'],
    ['轨迹与姿态','data','复查原有状态轨迹、姿态和导出'],
    ['上次失败','demos/failure','查找独立复核失败的示范'],
    ['手眼标定','demos/research','用留出姿态复算残差'],
    ['左腕','teleop/left/5','查看第五轴读数与手动控制'],
    ['右腕','teleop/right/5','查看第五轴读数与手动控制']
  ];
  let cleanup, lastReceipt, stopping=false, receiptVersion=0, stopCheckVersion=0;
  function navigation(){
    const item=([id,label,icon])=>`<a href="#${id}" data-area="${id}">${StudioVisuals.icon(icon)}<span>${label}</span></a>`;
    byId('navigation').innerHTML=areas.slice(0,5).map(item).join('')+
      '<div class="nav-rule"></div>'+item(['history','历史资料','archive'])+areas.slice(5).map(item).join('');
    byId('mobile-nav').innerHTML=areas.slice(0,5).map(item).join('');
  }
  function enter(route,sub){
    cleanup?.();cleanup=null;
    const key=route+'/'+(sub||'');
    const exact=areas.find(area=>area[3].some(([id])=>id===key));
    const group=exact||areas.find(area=>area[3].some(([id])=>id===route))||areas[0];
    document.querySelectorAll('[data-area]').forEach(a=>{
      const active=a.dataset.area===group[0] && !(route==='history' && !a.closest('#mobile-nav')) ||
        a.dataset.area==='history' && route==='history';
      a.classList.toggle('active',active);
      if(active)a.setAttribute('aria-current','page');else a.removeAttribute('aria-current');
    });
    byId('section-nav').innerHTML=`<h1>${group[1]}</h1><div>${group[3].map(([id,name])=>
      `<a href="#${id}" ${id===(exact?key:route)?'aria-current="page"':''}>${name}</a>`).join('')}</div>`;
    byId('menu-toggle').setAttribute('aria-expanded','false');
  }
  function cards(rows){
    return `<div class="desk-links">${rows.map(([title,href,caption])=>`<a href="#${href}"><strong>${title} <span>↗</span></strong><p>${caption}</p></a>`).join('')}</div>`;
  }
  function home(){
    return `<div class="desk-layout">
      <section class="desk-view" aria-label="共享相机">
        <div class="desk-image"><img id="desk-image" alt="所选相机画面" hidden>
          <div id="desk-empty" role="status">正在读取共享画面…</div><span id="desk-age"></span></div>
        <div class="desk-cameras">
          ${[[0,'头部'],[2,'左腕'],[1,'右腕']].map(([id,label])=>`<button data-feed="${id}" aria-pressed="${!id}">${label}</button>`).join('')}
          <button id="desk-live" aria-pressed="false">实时查看</button>
        </div>
      </section>
      <div class="desk-stack">
        <section class="card desk-panel">
          <div class="desk-line"><h2>关节观察</h2><span class="tag" id="desk-arm">等待读取</span></div>
          <div class="desk-fields"><select id="desk-side" aria-label="手臂"><option value="left">左臂</option><option value="right">右臂</option></select>
          <select id="desk-joint" aria-label="关节">${names.map((s,i)=>`<option value="${i+1}" ${i===4?'selected':''}>${s}</option>`).join('')}</select></div>
          <div class="desk-values">${['实读','设备目标','偏差'].map((name,i)=>`<span>${name}<b id="desk-value-${i}">—</b></span>`).join('')}</div>
          <p id="desk-detail" role="status"></p>
          <a id="desk-keyboard" class="button primary" href="#teleop/left/5">进入键盘控制</a>
        </section>
        <section class="card desk-panel"><div class="desk-line"><h2>本次记录</h2><a class="button compact" href="#demos">录制与回看</a></div>
          <p id="desk-record">等待录制状态</p></section>
      </div>
    </div>
    <div class="desk-line desk-foot"><span id="desk-telemetry"></span><a href="#history">查看历史资料 ↗</a></div>`;
  }
  function observe(read){
    const img=byId('desk-image'),empty=byId('desk-empty'),age=byId('desk-age'),toggle=byId('desk-live');
    let camera=0,live=false,sequence=0,currentUrl,timer,abort,received,expiry;
    function blank(label){
      img.hidden=true;img.removeAttribute('src');empty.hidden=false;empty.textContent=label;
      if(currentUrl)URL.revokeObjectURL(currentUrl);
      currentUrl=null;age.textContent='';
    }
    function reset(label){
      ++sequence;clearTimeout(timer);abort?.abort();blank(label);
    }
    function stamp(){
      if(!currentUrl)return;
      const elapsed=performance.now()-received;
      if(live&&performance.now()>=expiry){blank('画面过期，等待新帧');return;}
      age.textContent=live?'实时 · '+Math.round(elapsed)+' ms 前收到':'快照 · '+Math.floor(elapsed/1000)+' 秒前收到';
    }
    async function frame(attempt=0){
      const generation=sequence;
      if(document.hidden)return;
      const request=performance.now();
      const controller=new AbortController();
      abort=controller;
      const timeout=setTimeout(()=>controller.abort(),2500);
      let warming=false;
      try{
        const response=await fetch(`/api/platform/camera/${camera}/live`,{cache:'no-store',signal:controller.signal});
        if(response.status===409&&!live&&attempt<6){
          // The first GET leases the existing collector. Keep demand alive
          // until it publishes, then stop fetching in snapshot mode.
          warming=true;
          return;
        }
        if(!response.ok)throw Error();
        const ttl=Number(response.headers.get('X-Frame-Ttl-Ms'));
        const url=URL.createObjectURL(await response.blob());
        const next=new Image();next.src=url;
        try{
          await next.decode();
          if(generation!==sequence||document.hidden)return;
          if(!Number.isFinite(ttl)||performance.now()>=request+ttl)throw Error();
          if(currentUrl)URL.revokeObjectURL(currentUrl);
          currentUrl=url;img.src=url;img.hidden=false;empty.hidden=true;
          received=performance.now();expiry=request+ttl;stamp();
        }finally{if(currentUrl!==url)URL.revokeObjectURL(url);}
      }catch{
        if(generation===sequence)blank('暂无新画面 · 点击镜头重试');
      }finally{
        clearTimeout(timeout);
        if(generation===sequence&&!document.hidden){
          if(warming){
            blank('相机启动中，等待首帧…');
            timer=setTimeout(()=>frame(attempt+1),Math.min(650+attempt*400,1500));
          }else if(live)timer=setTimeout(frame,currentUrl?130:1100);
        }
      }
    }
    function restart(){
      reset('等待读取画面…');
      if(read()?.upstream_connected&&!read().runtime?.preview_only)frame();
      else blank(read()?.runtime?.preview_only?'隔离预览 · 相机未接入':'相机待连接');
    }
    document.querySelectorAll('[data-feed]').forEach(b=>b.onclick=()=>{
      camera=Number(b.dataset.feed);
      document.querySelectorAll('[data-feed]').forEach(t=>t.setAttribute('aria-pressed',String(t===b)));
      restart();
    });
    toggle.onclick=()=>{
      live=!live;toggle.setAttribute('aria-pressed',String(live));toggle.textContent=live?'暂停画面':'实时查看';restart();
    };
    byId('desk-side').onchange=byId('desk-joint').onchange=()=>paint(read());
    const clock=setInterval(stamp,250);
    document.addEventListener('visibilitychange',restart);
    cleanup=()=>{document.removeEventListener('visibilitychange',restart);clearInterval(clock);reset('');};
    restart();
  }
  function paint(status){
    if(!byId('desk-joint'))return;
    const r=status?.upstream_connected?status.runtime:{};
    const side=byId('desk-side').value,joint=Number(byId('desk-joint').value);
    const map=r.control_settings?.logical_ports;
    const port=map?.left!==map?.right&&!r.control_settings?.load_error?map?.[side]:null;
    const m=r.ports?.find(p=>p.port===port)?.motors?.find(x=>x.id===joint);
    const health=r.hardware_owner;
    const valid=m&&health?.telemetry_fresh!==false;
    const goal=Number.isFinite(m?.goal)&&m.goal>=m.min&&m.goal<=m.max?m.goal:null;
    const values=[m?.position,goal,goal===null?null:goal-m?.position];
    values.forEach((n,i)=>byId('desk-value-'+i).textContent=valid&&Number.isFinite(n)?n:'—');
    byId('desk-arm').textContent=port?`${port} · 第 ${joint} 轴`:'映射待核对';
    byId('desk-detail').textContent=valid?
      `${m.torque?'保持中':'已卸力'} · ${m.min}–${m.max} 计数 · ${m.voltage} V · ${m.temperature} °C`:
      health?.telemetry_fresh===false?'遥测过期，等待新扫描':'暂无该轴读数';
    byId('desk-keyboard').href=`#teleop/${side}/${joint}`;
    const rec=status?.demo;
    byId('desk-record').textContent=rec?.active?`${rec.ticks} 拍 · ${rec.fps} Hz 目标 · 丢弃 ${rec.dropped}`:
      status?.recording?'正在录制状态轨迹':rec?'可准备示范或诊断记录':'录制状态待核对';
    const motors=(r.ports||[]).reduce((sum,p)=>sum+(p.motors?.length||0),0);
    byId('desk-telemetry').textContent=`${motors} / 16 轴 · ${health?.sample_sequence!=null?'扫描 #'+health.sample_sequence:'等待硬件采样'}`;
  }
  function taskPage(){
    return `<section class="card desk-panel"><div class="desk-line"><h2>执行状态</h2><span id="task-state" role="status"></span></div>
      <p id="task-detail"></p></section>`+cards([
        ['单臂抓放','grasp','检查左腕画面、目标与净空，复核拿起和放回。'],
        ['驻点探索','fieldmap/scan','查看车载扫描进度、停止原因和观察缺口。'],
        ['历史轨迹','fieldmap/history','按时间查看已记录的移动、障碍和照片。'],
        ['空间复核','fieldmap/plan','核对地图版本、物体标注和原始照片。']]);
  }
  function lab(){
    return cards([['双轮仿真','simulation','运动学沙盒与原始研究资料'],['视觉检查','vision','图像质量、亮度和清晰度'],
      ['策略与环境','learning','查看 ACT 与 SmolVLA 配置和依赖'],['标定与算力','autonomy','实验登记、验证与节点状态'],
      ['几何与策略回放','demos/research','检查留出误差、停距与候选策略报告']]);
  }
  async function history(host,{api,esc,active,signal}){
    host.innerHTML=`<div class="archive-view">
      <div class="desk-line"><h2>历史资料</h2><a href="#overview">旧版总览 ↗</a></div>
      ${cards(docs.slice(0,4))}
      <div class="desk-fields"><input type="search" id="history-query" placeholder="搜索标题、日期或文件名" aria-label="查找历史资料">
        <select id="history-kind" aria-label="资料分类"><option value="">全部分类</option></select></div>
      <p id="history-total" role="status">正在读取资料目录…</p><div id="history-rows"></div></div>`;
    const result=await api('/api/platform/archive',undefined,false,signal);
    if(!active())return;
    const query=byId('history-query'),kind=byId('history-kind');
    for(const group of new Set(result.items.map(v=>v.group)))kind.add(new Option(group,group));
    let limit=12;
    function filter(){
      const words=query.value.trim().toLowerCase().split(/\s+/);
      const rows=result.items.filter(v=>(!kind.value||v.group===kind.value)&&
        words.every(k=>[v.title,v.date,v.path,v.group].join(' ').toLowerCase().includes(k)));
      byId('history-total').textContent=`${rows.length} 份匹配 · 共 ${result.items.length} 份资料`;
      byId('history-rows').innerHTML=rows.slice(0,limit).map(v=>{
        const label=`<span>${esc(v.group)}<small>${esc(v.date)}</small></span><strong>${esc(v.title)}<small>${esc(v.path)}</small></strong>`;
        return v.pdf?`<a class="archive-link" href="/api/platform/archive/${v.id}" target="_blank" rel="noopener">${label}<b>PDF ↗</b></a>`:
          `<button class="archive-link" data-archive="${v.id}">${label}<b>原文</b></button>`;
      }).join('')||'<p>没有匹配项，请调整关键词。</p>';
      if(rows.length>limit){
        const more=document.createElement('button');
        more.className='button';more.textContent=`继续查看 · 还有 ${rows.length-limit} 份`;
        more.onclick=()=>{limit+=20;filter();};
        byId('history-rows').append(more);
      }
    }
    query.oninput=kind.onchange=()=>{limit=12;filter();};filter();
  }
  function target(status){
    const r=status?.runtime;
    if(status?.upstream_connected&&r?.controller?.controller==='online'){
      if(r.control_profile==='web')return ['结束网页控制','/api/controller/stop'];
      if(r.control_profile==='diagnostic')return ['结束调试','/api/controller/stop'];
      if(!r.controller.paused)return ['暂停手柄','/api/original/pause'];
      return ['结束接管','/api/controller/stop'];
    }
    const job=tasks[status?.job?.kind];
    return job?['停止'+job[0],job[1]]:null;
  }
  function update(status){
    const job=tasks[status?.job?.kind];
    if(byId('task-state')){
      byId('task-state').textContent=job?job[0]+'进行中':status?.upstream_connected?'等待任务':'设备状态待核对';
      byId('task-detail').textContent=status?.job?.reason||'可查看已有记录，启动任务前在对应页面核对条件。';
    }
    paint(status);
    const stop=localControl()?['结束网页控制']:target(status),button=byId('global-pause');
    button.disabled=stopping||!stop;
    button.textContent=stopping?'已请求':stop?.[0]||'停止动作';
    const note=byId('stop-receipt');
    note.hidden=!lastReceipt;
    if(lastReceipt)byId('stop-result').textContent=lastReceipt;
  }
  function localControl(){
    const frame=byId('teleop-frame');
    if(!frame?.hasAttribute('src'))return false;
    return frame.contentWindow?.StudioKeys?.owns();
  }
  function receipt(message){
    ++receiptVersion;
    lastReceipt=message;
    byId('stop-result').textContent=message;
    byId('stop-receipt').hidden=false;
    byId('close-receipt').onclick=()=>{++receiptVersion;lastReceipt='';byId('stop-receipt').hidden=true;};
  }
  async function checkStop(api){
    const version=receiptVersion,check=++stopCheckVersion;
    try{
      const proof=await api('/api/platform/stop-evidence',undefined,false,AbortSignal.timeout(6000));
      if(version!==receiptVersion||check!==stopCheckVersion)return;
      const message=proof.wheels_verified?`双轮零目标、卸力与稳定窗通过（${proof.samples} 次采样）`:'双轮停车证据不足';
      const active=proof.web_active||proof.job;
      receipt(`${message} · ${active?'仍有活动会话':proof.controller==='offline'?'控制已退出':'请核对接管状态'} · ${proof.sample_at?new Date(proof.sample_at).toLocaleTimeString():'等待实机数据'}`);
    }catch{if(version===receiptVersion&&check===stopCheckVersion)receipt('停车待核实 · 设备回读暂不可用');}
  }
  async function stop(status,api,refresh){
    const mine=localControl();
    const plan=mine?['结束网页控制']:target(status);
    if(stopping||!plan)return;
    stopping=true;update(status);receipt('已请求'+plan[0]+'，等待设备回读');
    try{
      const frame=byId('teleop-frame').contentWindow;
      const reply=mine?await frame.StudioKeys.stop():await api(plan[1],{},false,AbortSignal.timeout(8000));
      if(reply?.errors?.length||reply?.controller?.error)throw Error(reply.controller?.error||reply.errors.join('、'));
      const paused=reply?.controller?.paused;
      receipt(paused?'手柄已暂停，接管保留':reply?'停止请求已获响应 · 正在核对双轮':'开启请求已取消，等待会话回读');
      if(!paused)checkStop(api);
    }catch(error){receipt('停止待核实 · '+error.message+'。请核对设备，旧输入不会重发。');}
    finally{stopping=false;await refresh();}
  }
  return {navigation,enter,home,taskPage,lab,history,docs,observe,update,target,stop,checkStop};
})();
