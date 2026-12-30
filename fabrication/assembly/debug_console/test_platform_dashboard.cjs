const fs=require('node:fs'),vm=require('node:vm'),assert=require('node:assert/strict');
const source=fs.readFileSync(__dirname+'/platform_static/studio.js','utf8');
const visuals=fs.readFileSync(__dirname+'/platform_static/diagrams.js','utf8');
const context=vm.createContext({module:{exports:{}},console});
vm.runInContext(visuals+'\n'+source,context);
const studio=context.module.exports;
const workspaces=fs.readFileSync(__dirname+'/platform_static/workspaces.js','utf8');
vm.runInContext(workspaces+'\nthis.stopTarget=StudioDesk.target;',context);
const stopPlan=(profile,paused=false)=>context.stopTarget({upstream_connected:true,runtime:{
    control_profile:profile,controller:{controller:'online',paused}
}});
assert.equal(stopPlan('web')[1],'/api/controller/stop');
assert.equal(stopPlan('diagnostic')[1],'/api/controller/stop');
assert.equal(stopPlan('original_hardware')[1],'/api/original/pause');
assert.equal(stopPlan('original_hardware',true)[1],'/api/controller/stop');
assert.equal(context.stopTarget({job:{kind:'grasp'}})[1],'/api/platform/grasp/stop');
assert.equal(context.stopTarget({job:{kind:'autonomy'}})[1],'/api/platform/fieldmap/autonomy/stop');
assert.equal(context.stopTarget({upstream_connected:false}),null);
assert.equal(studio.esc('<img src=x onerror=alert(1)>'),'&lt;img src=x onerror=alert(1)&gt;');
const unsafe=studio.markdown('# Manual\n<script>alert(1)</script>\n[bad](javascript:alert)\n[link](https://github.com/example)\n```html\n<img onerror=x>\n```');
assert(!unsafe.includes('<script>')&&!unsafe.includes('<img'));
assert(unsafe.includes('rel="noopener noreferrer"')&&!unsafe.includes('href="javascript:'));
assert.match(studio.sessionInfo({upstream_connected:true,runtime:{controller:{controller:'online',paused:true,pause_reason:'handpad absent'}}}).text,/接管保留/);
assert.match(studio.sessionInfo({upstream_connected:false}).detail,/不可确认/);
// Preview must not diagnose a hardware disconnection or invent physical COM numbers.
let connections=studio.deviceConnections({preview_only:true,gamepad:{connected:true}});
assert.equal(connections[0].state,'隔离预览');
assert.equal(connections[1].state,'隔离预览');
assert.equal(connections[0].title,'逻辑COM3 / 实际端口待识别');
assert.equal(connections[2].state,'在线');
connections=studio.deviceConnections({preview_only:false,ports:[
  {port:'COM3',physical_port:'COM8',connected:true,motors:Array(8).fill({torque:0})},
  {port:'COM4',physical_port:'COM9',connected:true,motors:Array(8).fill({torque:0})}
]});
assert.equal(connections[0].title,'逻辑COM3 / 实际COM8');
assert.equal(connections[1].title,'逻辑COM4 / 实际COM9');
const installed = studio.deviceConnections({control_settings:{logical_ports:{left:'COM4',right:'COM3'}}});
assert.match(installed[0].detail,/右臂.*头部/);
assert.match(installed[1].detail,/左臂.*双轮/);
assert.match(studio.deviceConnections({})[0].detail,/映射待核对/);
assert.match(studio.deviceConnections({control_settings:{load_error:'broken'}})[0].detail,/映射设置异常/);
assert.equal(connections[0].state,'8个电机');
assert.equal(connections[0].connected,true); // Torque off does not mean disconnected.
connections=studio.deviceConnections({preview_only:false,error:'USB identity missing'});
assert.equal(connections[0].state,'读取失败');
assert.equal(connections[0].connected,false);
assert.equal(studio.deviceConnections({},false)[0].state,'服务离线');
const live={upstream_connected:true,runtime:{controller:{controller:'online',paused:false}}};
assert(studio.heartbeatAllowed(live,'control',true,1000));
assert(!studio.heartbeatAllowed(live,'devices',true,1000));
assert(!studio.heartbeatAllowed(live,'control',false,1000));
assert(!studio.heartbeatAllowed(live,'control',true,3000));
assert(!studio.heartbeatAllowed({...live,upstream_connected:false},'control',true,1000));
const nodes={'sandbox-side':{value:'both'},'sandbox-mode':{value:'position'}};
context.document={getElementById:id=>nodes[id]};
let input=studio.sandboxInput('extend');assert.equal(input.axes[1],-.8);assert.equal(input.axes[3],-.8);
nodes['sandbox-mode'].value='wrist';input=studio.sandboxInput('up');assert.deepEqual(Array.from(input.buttons),[4,5]);
nodes['sandbox-side'].value='right';input=studio.sandboxInput('grip');assert.equal(input.axes[5],1);assert.equal(input.axes[4],0);
for(const kind of ['bringup','gamepad','limits','data','vision','learning','agent','architecture','vr','fabrication','simulation']){
  context.diagramKind=kind;const svg=vm.runInContext('StudioVisuals.diagram(diagramKind)',context);assert(svg.startsWith('<svg')&&svg.includes('role="img"'));
}
// A page switch hides the controller container; it must never remove a live iframe.
assert(!source.includes("/api/controller/stop',{}"));
assert(source.includes("$('control-page').hidden=route!=='control'"));
assert.match(source,/if\(!frame\)\{\s*frame=document.createElement\('iframe'\)/);
console.log('Platform UI PASS: escaped sources, session labels, sandbox mappings, illustrated guides, retained controller frame');
