'use strict';
// A retained VR tab keeps executing its old script until navigation. Detect
// that explicitly; never replace a page that still owns live control or XR.
(function(root) {
  const valid = value => typeof value==='string' && /^[a-f0-9]{16}$/.test(value);
  function create({current, read, canReload, reload, changed=()=>{}}) {
    const state = {current:valid(current)?current:null, latest:null, pending:false, checking:false,
      reloading:false, error:null};
    let flight=null;
    const snapshot = () => ({...state});
    function apply() {
      if(!state.pending || state.reloading || state.checking || state.error || !canReload())return false;
      state.reloading=true; changed(snapshot()); reload(state.latest); return true;
    }
    function check() {
      if(!state.current)return Promise.resolve(snapshot());
      if(flight)return flight;
      state.checking=true;
      flight=(async()=>{
        await Promise.resolve(); // Assign flight before any synchronous reader failure.
        try {
          const data=await read();
          if(data?.schema!==1 || !valid(data.version))throw new Error('页面版本信息无效');
          state.latest=data.version;state.pending=data.version!==state.current;state.error=null;state.checking=false;
          changed(snapshot());apply();
        } catch(error) {
          state.error=error.message || '暂时无法检查更新';changed(snapshot());
        } finally {state.checking=false;flight=null;}
        return snapshot();
      })();
      return flight;
    }
    return {check,apply,state:snapshot};
  }
  const api={create,valid};
  if(typeof module!=='undefined' && module.exports)module.exports=api;
  else root.VRUpdates=api;
})(typeof self!=='undefined'?self:this);
