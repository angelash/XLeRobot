'use strict';
const assert=require('node:assert/strict');
const U=require('./platform_static/vr-update.js');
const current='a'.repeat(16),latest='b'.repeat(16);
async function main() {
  let safe=true,next=current,reads=0,reloads=[],notice=[];
  const update=U.create({current,read:async()=>{reads++;return {schema:1,version:next};},
    canReload:()=>safe,reload:v=>reloads.push(v),changed:s=>notice.push(s)});
  await update.check();assert.equal(update.state().pending,false);assert.equal(reloads.length,0);
  safe=false;next=latest;
  await update.check();assert.equal(update.state().pending,true);assert.equal(reloads.length,0);
  assert.equal(update.apply(),false);
  safe=true;assert.equal(update.apply(),true);assert.deepEqual(reloads,[latest]);
  assert.equal(update.apply(),false); // No reload loop before navigation completes.
  const offline=U.create({current,read:()=>{throw new Error('offline');},canReload:()=>true,reload:()=>assert.fail('offline reload')});
  await offline.check();await offline.check();assert.equal(offline.state().error,'offline');assert.equal(offline.state().checking,false);
  let resolve;reads=0;
  const shared=U.create({current,read:()=>{reads++;return new Promise(r=>resolve=r);},canReload:()=>false,reload:()=>assert.fail('live reload')});
  const a=shared.check(),b=shared.check();await Promise.resolve();assert.equal(reads,1);
  resolve({schema:1,version:latest});await Promise.all([a,b]);assert.equal(shared.state().pending,true);
  const malformed=U.create({current,read:async()=>({schema:1,version:'untrusted path'}),canReload:()=>true,reload:()=>assert.fail('invalid version')});
  await malformed.check();assert.ok(malformed.state().error);assert.equal(malformed.state().pending,false);
  let available=true;safe=false;
  const pendingOffline=U.create({current,read:async()=>{if(!available)throw new Error('offline');return {schema:1,version:latest};},
    canReload:()=>safe,reload:v=>reloads.push(v)});
  await pendingOffline.check();assert.equal(pendingOffline.state().pending,true);
  available=false;await pendingOffline.check();safe=true;
  assert.equal(pendingOffline.apply(),false);
  available=true;await pendingOffline.check();assert.equal(pendingOffline.state().reloading,true);
  console.log('VR updates PASS: same version, live deferral, idle update, deduplication, offline recovery, malformed data');
}
main().catch(error=>{console.error(error);process.exitCode=1;});
