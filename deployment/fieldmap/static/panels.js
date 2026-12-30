'use strict';

// Keep the standalone inspection view intact. Embedded panels share the
// existing map, review form and timeline rather than creating extra readers.
window.SpacePanels = (() => {
  const embedded = window.parent !== window;
  const views = {ring:'环视',plan:'俯视与标注',cloud:'三维',history:'时间轴',scan:'探索与快照',metric:'度量回放'};
  let selected = 'ring';
  function active(...names){
    if(document.hidden || window.frameElement?.closest('[hidden]'))return false;
    return !embedded || !names.length || names.includes(selected);
  }
  function apply(){
    if(embedded){
      const [,part]=window.parent.location.hash.split('/');
      selected=Object.hasOwn(views,part)?part:'ring';
      if(document.body)document.body.dataset.panel=selected;
      document.querySelectorAll('#space-panels a').forEach(a=>{
        if(a.dataset.panel===selected)a.setAttribute('aria-current','page');
        else a.removeAttribute('aria-current');
      });
    }
    window.dispatchEvent(new Event('space-view'));
  }
  function on(...args){
    const fn=args.pop();
    const run=()=>{if(active(...args))fn();};
    window.addEventListener('space-view',run);
    run();
  }
  if(embedded){
    document.addEventListener('DOMContentLoaded',()=>{
      const nav=document.getElementById('space-panels');
      nav.hidden=false;
      for(const [id,text] of Object.entries(views)){
        const link=document.createElement('a');
        link.href='/#fieldmap/'+id;link.target='_parent';link.textContent=text;link.dataset.panel=id;
        nav.append(link);
      }
      apply();
    });
    window.addEventListener('message',e=>{
      if(e.origin===location.origin&&e.source===window.parent&&e.data?.type==='studio-page')apply();
    });
    apply();
  }
  document.addEventListener('visibilitychange',apply);
  return {active,on,current:()=>selected};
})();
