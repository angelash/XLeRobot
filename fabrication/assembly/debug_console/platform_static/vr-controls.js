'use strict';
// The same labelled controller diagram is used on the page and beside each XR hand.
(function(root) {
  const GEARS = [.5, 1, 2, 3, 4, 5, 6.25];
  const HOME = {pan: 0, lift: -105, elbow: 98, wrist: 0, roll: 0};
  const HOME_HOLD_MS = 600;
  const gears = maximum => [...new Set([...GEARS.filter(v => v <= maximum), maximum])].sort((a,b) => a-b);
  function nextGear(current, maximum=5) {
    const values = gears(maximum);
    return values.find(v => v > current + .001) ?? values[0];
  }
  const homeHeld = (pad, heldMs=0) => !!pad?.primary && heldMs >= HOME_HOLD_MS;
  function labels(side) {
    return side === 'left' ? {primary: 'X', secondary: 'Y', name: '左手'} : {primary: 'A', secondary: 'B', name: '右手'};
  }
  function draw(canvas, side, pad={}, options={}) {
    const g = canvas.getContext('2d'), W = canvas.width, H = canvas.height;
    const l = labels(side), color = side === 'left' ? '#60a5fa' : '#fb923c';
    g.save(); g.scale(W/512, H/384);
    g.fillStyle = '#11161c'; g.fillRect(0,0,512,384);
    const text = (value,x,y,size=22,ink='#e8edf2') => {
      g.font = `${size}px "Microsoft YaHei", "Noto Sans CJK SC", sans-serif`;
      g.fillStyle=ink; g.textAlign='left'; g.fillText(value,x,y);
    };
    text(`${l.name} · ${l.primary} / ${l.secondary}`,20,36,30,color);
    text(`${Math.round((options.scale ?? .5)*100)}%`,390,36,24);
    const circle = (x,y,r,name,pressed) => {
      g.beginPath(); g.arc(x,y,r,0,Math.PI*2); g.fillStyle=pressed?color:'#293442'; g.fill();
      g.lineWidth=3; g.strokeStyle=color; g.stroke();
      g.font='bold 30px "Microsoft YaHei", sans-serif'; g.textAlign='center';
      g.fillStyle=pressed?'#11161c':'#e8edf2'; g.fillText(name,x,y+11); g.textAlign='left';
    };
    const stickX = side==='left'?132:380, primaryX = side==='left'?304:208, secondaryX = side==='left'?376:136;
    circle(stickX,148,47,'杆',pad.stickPress);
    g.beginPath(); g.arc(stickX+(pad.stickX||0)*27,148+(pad.stickY||0)*27,8,0,Math.PI*2);
    g.fillStyle='#e8edf2'; g.fill();
    circle(primaryX,194,29,l.primary,pad.primary);
    circle(secondaryX,105,29,l.secondary,pad.secondary);
    text(side==='left'?'按杆：切换速度档位':'按杆：精细模式',side==='left'?38:267,226,19);
    for(const [value,y,name] of [[pad.trigger||0,249,'扳机：夹爪'],[pad.squeeze?1:0,284,'握把：手臂跟随']]) {
      g.fillStyle='#293442'; g.fillRect(20,y,14,23); g.fillStyle=color; g.fillRect(20,y+23*(1-value),14,23*value);
      text(name,46,y+21,22,value?color:'#e8edf2');
    }
    text(`长按 ${l.primary}：回正${side==='left'?'左':'右'}臂 · 松开保持`,20,338,21,options.homeActive?color:'#e8edf2');
    const state = options.homeBlocked ? `追踪已恢复，请先松开 ${l.primary}` : options.homeState==='unavailable' ? '默认姿势暂不可用，查看状态原因' :
      options.homeState==='home_complete' ? '已到默认Z字姿势' : options.homeActive ? '正在回正 · 夹爪开合不变' : pad.primary ? '继续按住 0.6 秒开始回正' :
      side==='left' ? '短按 X：逐关节／手部跟随' : '短按 A：校准／逐关节时选关节';
    text(state,20,369,19);
    g.restore();
  }
  const api = {GEARS, HOME, HOME_HOLD_MS, gears, nextGear, homeHeld, labels, draw};
  if(typeof module!=='undefined' && module.exports) module.exports=api;
  else root.VRControls=api;
})(typeof self!=='undefined'?self:this);
