/* Passive memory controls stay inside the existing space workspace. */
(() => {
  const api='/api/platform/fieldmap',labels={fixed:'固定结构',movable:'可搬动物体',dynamic:'人员／动态物体',unknown:'待确认'};
  const host=document.createElement('section');host.className='spatial-memory';host.innerHTML='<div><p class="eyebrow">SPATIAL MEMORY / 持续积累</p><h2>看见，也记住。</h2><p id="memory-status" role="status">正在核对空间记录…</p></div><div class="memory-actions"><button id="memory-toggle">启用操控与成像记录</button><button id="memory-checkpoint">保存当前地图快照</button><a href="/#phones" target="_top">AR深度与累积点云 ↗</a></div><p class="memory-boundary">固定结构、可搬动物体与动态人员分别记录。可搬动的椅子仍会挡路；未知地面保持待观察。每个AR会话独立留档，跨会话尚未配准。</p><div id="mobility-summary" class="mobility-summary"></div>';
  const intro=document.querySelector('.intro');intro?.after(host);let enabled=false;
  async function req(path,body){const r=await fetch(api+path,body?{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)}:{});if(!r.ok)throw Error((await r.json()).detail||'空间记录暂不可用');return r.json();}
  let reading=false;
  async function poll(){
    if(reading||!window.SpacePanels.active('scan'))return;
    reading=true;
    try{
      const s=await req('/journal/status?background=true');
      enabled=s.enabled;
      const labels=[enabled?'持续记录已启用':'持续记录已暂停'];
      if(s.retained_runs!=null)labels.push(`留存 ${s.retained_samples} 份遥测 / ${s.retained_images} 张影像 / ${s.retained_depth_frames} 组深度`);
      if(s.totals_pending)labels.push('正在核对历史资料');
      if(s.unreadable_runs)labels.push(`${s.unreadable_runs} 条历史记录待核对`);
      if(s.dropped_input_events)labels.push(`${s.dropped_input_events} 条输入缺失`);
      host.querySelector('#memory-status').textContent=labels.concat(s.error,s.totals_error).filter(Boolean).join(' · ');
      host.querySelector('#memory-toggle').textContent=enabled?'暂停新增记录':'启用操控与成像记录';
    }catch(e){host.querySelector('#memory-status').textContent=e.message;}
    finally{reading=false;}
  }
  host.querySelector('#memory-toggle').addEventListener('click',async()=>{try{await req('/journal/configure',{enabled:!enabled});poll();}catch(e){host.querySelector('#memory-status').textContent=e.message;}});
  host.querySelector('#memory-checkpoint').addEventListener('click',async()=>{try{const r=await req('/checkpoint',{});host.querySelector('#memory-status').textContent=r?'当前图已保存，旧图与原始证据保留。':'当前尚无地图。';}catch(e){host.querySelector('#memory-status').textContent=e.message;}});
  async function mobility(){try{const data=await req('/map');const {environment}=await import('/fieldmap/assets/app.js');if(environment.canRefresh&&environment.data&&!environment.data.readonly&&(environment.data.id!==data.id||environment.data.updated_at!==data.updated_at))await environment.load();const selected=environment.data||data;const list=host.querySelector('#mobility-summary');list.replaceChildren();for(const f of selected.features){const m=selected.review?.items?.[f.id]?.mobility||f.mobility||'unknown';const item=document.createElement('span');item.dataset.mobility=m;item.textContent=f.name+' · '+(labels[m]||labels.unknown);item.title=f.mobility_basis||f.description||'';list.append(item);}}catch{}}
  window.SpacePanels.on('scan',()=>{poll();mobility();});
  setInterval(poll,2500);setInterval(()=>{if(window.SpacePanels.active('scan'))mobility();},15000);
})();
