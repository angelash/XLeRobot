'use strict';
const StudioDemos = (() => {
  const base = '/api/platform/demos';
  const stages = {acquire:'找物', approach:'接近', close:'闭合', lift:'离桌', hold:'持有', place:'放下', release:'撤爪'};
  const outcomes = {unknown:'未知', failure:'失败', success:'完整成功'};
  function options(entries) {
    return Object.entries(entries).map(([value,label]) => `<option value="${value}">${label}</option>`).join('');
  }

  function mount(root, {api, heading, toast, active}) {
    const get = id => root.querySelector(`#${id}`);
    root.innerHTML = heading('DEMONSTRATIONS','示范与验证','先启动录制，再用 VR、手柄或键盘示范。录制只读取手动控制期间的样本。',
      '<a class="button" href="#data">状态轨迹</a>') + `
      <section class="grid two">
        <form id="demo-record" class="card">
          <label class="field">任务<input name="task" required maxlength="120" placeholder="例如，把充电头放入收纳盒"></label>
          <div class="field-inline">
            <label class="field">录制上限（秒）<input type="number" name="seconds" min="1" max="600" value="60" required></label>
            <label class="field">目标频率<select name="fps"><option>5</option><option>10</option><option selected>15</option><option>30</option></select></label>
          </div>
          <div class="actions"><button id="demo-start" class="button primary" disabled>开始录制</button>
          <button type="button" id="demo-end" class="button" disabled>停止并保存</button></div>
          <p class="record-status" role="status" id="demo-current">正在核对控制服务</p>
        </form>
        <section class="card"><h2>复核记录</h2><p id="demo-summary"></p>
          <label class="field">最近的演示<select id="demo-list"></select></label>
          <p id="demo-quality" class="subtle"></p>
          <div class="actions"><button class="button" id="demo-refresh">刷新</button>
          <a href="#vr" class="button">VR 遥控</a><a href="#teleop" class="button">键盘遥控</a></div>
        </section>
      </section>
      <section id="demo-review" hidden>
        <div class="section-heading"><h2>三路回看</h2><span id="demo-tick"></span></div>
        <div class="card">
          <div class="demo-images">${[0,1,2].map(c=>`<figure><img id="demo-img-${c}" alt="相机 ${c}"><figcaption id="demo-caption-${c}"></figcaption></figure>`).join('')}</div>
          <label class="field">样本时间轴<input id="demo-frame" type="range" min="0" max="0" step="1" value="0"></label>
          <output id="demo-joints"></output>
        </div>
        <div class="section-heading"><h2>独立复核</h2><span>以物体离桌、持续持有、落点和撤爪为准</span></div>
        <form id="demo-label" class="card">
          <div class="grid two">
            <label class="field">场次编号<input name="scene" maxlength="80" required placeholder="同一布置与场次使用同一个编号"></label>
            <label class="field">数据用途<select name="split">${options({train:'训练', validation:'验证', test:'测试'})}</select></label>
            <label class="field">复核来源<select name="source">${options({unconfirmed:'未确认',side_view:'独立侧视',operator:'人员现场观察'})}</select></label>
            <label class="field">最后阶段<select name="stage">${options(stages)}</select></label>
            <label class="field">实物结果<select name="outcome">${options(outcomes)}</select></label>
            <label class="field">程序原判<select name="prediction">${options(outcomes)}</select></label>
          </div>
          <label class="field">观察证据<input name="evidence" maxlength="500" required></label>
          <div class="actions"><button class="button primary">保存复核</button><span id="demo-id"></span></div>
        </form>
      </section>
      <section class="card" id="demo-lab"><h2>定位与仿真回放</h2>
        <form id="lab-geometry" class="field-inline">
          <label class="field">镜头离地（厘米）<input name="height" type="number" value="96" min="1" max="300" step="any" required></label>
          <label class="field">向下俯角（度）<input name="tilt" type="number" value="16" min="0" max="90" step="any" required></label>
          <label class="field">垂直视场（度）<input name="fov" type="number" value="72" min="1" max="179" step="any" required></label>
          <button class="button">计算近地盲区</button>
        </form>
        <p id="lab-blind" role="status"></p>
        <label class="field">载入实验 JSON<input id="lab-file" type="file" accept=".json,application/json"></label>
        <p class="subtle">轮组、手眼、停车或标记定位数据可提交给本机 Studio 复算。策略结果和双轮仿真报告可直接查看。</p>
        <div class="actions"><button class="button" id="lab-run" disabled>在 Studio 复算</button>
        <a class="button" href="/fieldmap/metric/view">栅格地图回放</a></div>
        <p id="lab-summary" role="status"></p>
        <canvas id="lab-path" width="920" height="300" hidden aria-label="回放轨迹，横纵坐标单位为米"></canvas>
        <pre id="lab-results"></pre>
      </section>`;
    const list = get('demo-list'), slider = get('demo-frame'), review = get('demo-label');
    let episodes = [], current = null, frameVersion = 0, statusVersion = 0, busy = false;
    let lastShown = '', pendingFrame;
    const cameras = ['头部', '右腕', '左腕'];

    async function decodeFrame(prefix, row, camera) {
      const image = new Image();
      image.id = `demo-img-${camera}`;
      image.alt = cameras[camera];
      const frame = row.cameras[camera];
      if (!frame) return {image, label:'缺帧'};
      image.src = `${prefix}/${camera}.jpg`;
      try {
        await image.decode();
        return {image, label:`${frame.age_ms} ms`};
      } catch {
        image.removeAttribute('src');
        return {image, label:'读取失败'};
      }
    }

    async function displayFrame() {
      const version = ++frameVersion;
      const prefix = `${base}/${list.value}/frames/${slider.value}`;
      get('demo-tick').textContent = lastShown ? `${lastShown} · 正在切换` : '正在读取样本';
      try {
        const row = await api(prefix);
        if (!active() || version !== frameVersion) return;
        // Publish the whole decoded set and its telemetry together. A newer scrub wins.
        const frames = await Promise.all(cameras.map((_,i)=>decodeFrame(prefix,row,i)));
        if (!active() || version !== frameVersion) return;
        frames.forEach(({image,label},i)=>{
          get(`demo-img-${i}`).replaceWith(image);
          get(`demo-caption-${i}`).textContent = `${cameras[i]} · ${label}`;
        });
        lastShown = `${row.tick+1} / ${Number(slider.max)+1} · ${row.t.toFixed(3)} 秒`;
        get('demo-tick').textContent = lastShown;
        get('demo-joints').textContent = `编码器  ${row.state.join('  ')}\n设备目标  ${row.action.join('  ')}`;
      } catch (error) {
        if (active() && version === frameVersion) {
          get('demo-tick').textContent = [lastShown, error.message].filter(Boolean).join(' · ');
        }
      }
    }
    function select() {
      clearTimeout(pendingFrame);
      frameVersion++;
      lastShown = '';
      cameras.forEach((name,i)=>{
        get(`demo-img-${i}`).removeAttribute('src');
        get(`demo-caption-${i}`).textContent = name;
      });
      get('demo-joints').textContent = '';
      const item = episodes.find(row=>row.id===list.value);
      const q = item?.quality;
      get('demo-review').hidden = !q?.ticks;
      get('demo-quality').textContent = item?.error || (q ? [
        `${q.ticks} 拍，实得 ${q.achieved_fps ?? '—'} Hz`,
        `源端 ${Object.values(q.owner_fps || {}).join(' / ') || '—'} 帧/秒`,
        q.usable_for_training ? '已通过复核' : q.paired ? '等待独立成功复核' :
          q.reasons.map(reason=>reason.replace(/^(\d+)次状态读取失败$/, '$1 拍状态未通过训练检查')).join('、')
      ].join(' · ') : '尚无已保存的样本');
      if (!q?.ticks) return;
      review.reset();
      for (const key of Object.keys(item.review || {})) {
        if (review.elements.namedItem(key)) review.elements.namedItem(key).value = item.review[key];
      }
      get('demo-id').textContent = item.id;
      slider.max = q.ticks-1;
      slider.value = 0;
      displayFrame();
    }
    async function refresh(prefer) {
      const response = await api(`${base}/episodes`);
      if (!active()) return;
      const selected = prefer || list.value;
      episodes = response.items;
      const s = response.statistics;
      get('demo-summary').textContent = `${s.episodes} 段 · 已复核 ${s.reviewed} · 成功 ${s.confirmed} · 误报 ${s.false_positive} · 未知 ${s.unknown}`;
      list.replaceChildren(...episodes.map(row=>new Option(`${new Date(row.created).toLocaleString()}  ${row.task}`,row.id)));
      if (episodes.some(item=>item.id===selected)) list.value = selected;
      select();
    }
    async function poll() {
      const version = ++statusVersion;
      if (!active()) return;
      try {
        const status = await api(`${base}/status`);
        if (!active() || version !== statusVersion) return;
        const previous = current;
        current = status.id;
        const phase = {waiting_manual:'等待手动接管',waiting_cameras:'等待三路新帧',recording:'录制中',saving:'保存中'};
        get('demo-current').textContent = current ?
          `${phase[status.phase] || '启动中'} · ${status.seconds} 秒 · ${status.ticks} 拍 · 丢弃 ${status.dropped}` :
          status.last?.error || '当前空闲';
        get('demo-start').disabled = Boolean(current) || busy;
        get('demo-end').disabled = !current || busy;
        if (previous && !current) await refresh(previous);
      } catch (error) {
        if (!active() || version !== statusVersion) return;
        get('demo-current').textContent = error.message;
        get('demo-start').disabled = true;
      } finally {
        if (active() && version === statusVersion) setTimeout(poll, 1250);
      }
    }
    async function change(path, body) {
      if (busy) return;
      busy=true;
      statusVersion++;
      get('demo-start').disabled=get('demo-end').disabled=true;
      try { await api(base+path, body); }
      catch (error) { if (active()) toast(error.message,true); }
      finally { busy=false; poll(); }
    }
    get('demo-record').onsubmit = event => {
      event.preventDefault();
      const data = Object.fromEntries(new FormData(event.target));
      change('/start',{task:data.task,seconds:Number(data.seconds),fps:Number(data.fps)});
    };
    get('demo-end').onclick = () => { if (current) change(`/${current}/stop`,{}); };
    list.onchange = select;
    slider.oninput = () => {
      frameVersion++;
      clearTimeout(pendingFrame);
      pendingFrame = setTimeout(()=>{ if (active()) displayFrame(); },60);
    };
    get('demo-refresh').onclick = () => refresh().catch(e=>toast(e.message,true));
    review.onsubmit = async event => {
      event.preventDefault();
      const id = list.value;
      const button = review.querySelector('button');
      button.disabled = true;
      try {
        await api(`${base}/${id}/review`,Object.fromEntries(new FormData(review)));
        if (active() && id===list.value) { await refresh(id); toast('已保存复核'); }
      } catch (error) { if (active()) toast(error.message,true); }
      finally { button.disabled = false; }
    };
    const compute = value => api('/api/platform/fieldmap/metric/replay', value);
    get('lab-geometry').onsubmit = async event => {
      event.preventDefault();
      const fields = new FormData(event.target);
      try {
        const result = await compute({experiment:'visibility',height_m:Number(fields.get('height'))/100,
          tilt_deg:Number(fields.get('tilt')),vertical_fov_deg:Number(fields.get('fov'))});
        if (active()) get('lab-blind').textContent = `地面最近可见点距镜头投影约 ${(100*result.first_visible_floor_m).toFixed(1)} 厘米，实际遮挡与深度量程另测。`;
      } catch (error) { if (active()) toast(error.message,true); }
    };
    let input = null, revision = 0;
    function showReport(report) {
      get('lab-results').textContent = JSON.stringify(report,null,2);
      const canvas = get('lab-path');
      canvas.hidden = true;
      get('lab-summary').textContent = report.decision ? `回放判定 ${report.decision}` :
        report.policy ? `${report.policy} · ${report.frames} 帧 · 平均绝对偏差 ${Number(report.mae_raw).toFixed(2)} 计数` : '';
      if (!Array.isArray(report.path) || !report.path.length || report.path.length>2000 ||
          !report.path.every(p=>p && Number.isFinite(p.x_m) && Number.isFinite(p.y_m))) return;
      canvas.hidden = false;
      const ctx = canvas.getContext('2d'), path = report.path;
      const xs = path.map(p=>p.x_m), ys = path.map(p=>p.y_m);
      const minX = Math.min(...xs), minY = Math.min(...ys);
      const dx = Math.max(...xs)-minX, dy = Math.max(...ys)-minY;
      const scale = Math.min(760/Math.max(.001,dx),190/Math.max(.001,dy));
      ctx.clearRect(0,0,920,300);
      ctx.lineWidth=4; ctx.strokeStyle='#32765b'; ctx.fillStyle='#1b2d28'; ctx.font='17px Segoe UI, Microsoft YaHei';
      ctx.beginPath();
      path.forEach((p,i)=>{
        const x=460+(p.x_m-minX-dx/2)*scale, y=148-(p.y_m-minY-dy/2)*scale;
        ctx.lineTo(x,y);
        if (i===0 || i===path.length-1) {
          ctx.fillRect(x-4,y-4,8,8);
          ctx.fillText(i===0?'起点':'终点',x-15,y+(i===0?-12:25));
        }
      });
      ctx.stroke();
      ctx.fillText(`X 跨度 ${dx.toFixed(3)} m    Y 跨度 ${dy.toFixed(3)} m`,18,289);
      get('lab-summary').textContent = `回放 ${path.length} 个位置 · 仅离线分析`;
    }
    get('lab-file').onchange = async event => {
      const file = event.target.files[0];
      const version = ++revision;
      input = null;
      get('lab-run').disabled = true;
      get('lab-results').textContent = '';
      get('lab-summary').textContent = '';
      get('lab-path').hidden = true;
      if (!file) return;
      try {
        if (file.size>1024*1024) throw new Error('请选择 1 MB 以内的报告');
        const report = JSON.parse(await file.text());
        if (!active() || version !== revision) return;
        if (!report || typeof report!=='object') throw new Error('实验数据格式无效');
        input = report;
        get('lab-run').disabled = !['wheel_fit','stopping','navigation','hand_eye','visibility'].includes(input.experiment);
        showReport(report);
      } catch (error) { if (active()) toast(error.message,true); }
    };
    get('lab-run').onclick = async () => {
      const version = revision;
      try {
        const result = await compute(input);
        if (active() && version === revision) showReport(result);
      } catch (error) { if (active()) toast(error.message,true); }
    };
    refresh().catch(e=>toast(e.message,true));
    poll();
  }
  return {mount};
})();
