"""Unified workbench. Proxies the existing controller; never opens serial ports."""
from __future__ import annotations
import asyncio
from contextlib import asynccontextmanager
from datetime import datetime, timezone
import importlib.metadata
import io
import json
import os
from pathlib import Path
import re
import time
import threading
import uuid
import zipfile
from urllib.parse import urlsplit
import ipaddress

import httpx
from fastapi import FastAPI, HTTPException, Request
from fastapi.responses import FileResponse, HTMLResponse, RedirectResponse, Response, StreamingResponse
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel, Field
from starlette.background import BackgroundTask

from .platform_catalog import REPO,GUIDES,CAPABILITIES,SOURCES,MEDIA,catalog
from .upstream_teleop import UpstreamTeleop,JOINTS
from . import access_token
from .studio_archive import install_archive

ROOT=Path(__file__).resolve().parent
STATIC=ROOT/'platform_static'
DATA=Path(os.environ.get('XLEROBOT_PLATFORM_DATA',str(ROOT/'platform-data')))
UPSTREAM='http://127.0.0.1:8765'
ID_RE=re.compile(r'^[a-f0-9]{32}$')
FILE_LOCK=threading.RLock()
STATE_LABELS={'integrated':'平台已接入','adaptation':'示例待适配','guide':'图文流程','reference':'社区参考'}
LOCAL_ORIGINS=frozenset(('http://127.0.0.1:8770','http://localhost:8770',
                         'http://127.0.0.1:18770','http://localhost:18770',
                         # Same-port HTTPS (studio_tls) for WebXR on a headset via adb reverse.
                         'https://127.0.0.1:8770','https://localhost:8770'))


def studio_origins(path=None):
    """Load explicit LAN origins; never reflect arbitrary Host/Origin headers."""
    path=Path(path) if path is not None else REPO/'.local-deploy/studio-network.json'
    if not path.exists():return LOCAL_ORIGINS
    config=json.loads(path.read_text(encoding='utf-8-sig'))
    extra=config.get('allowed_origins',[])
    if not isinstance(extra,list):raise ValueError('allowed_origins must be a list')
    allowed=set(LOCAL_ORIGINS)
    for origin in extra:
        if not isinstance(origin,str):raise ValueError('Each Studio origin must be a URL')
        parsed=urlsplit(origin)
        if (parsed.scheme not in ('http','https') or parsed.port!=8770
                or parsed.username or parsed.password or parsed.path or parsed.query or parsed.fragment):
            raise ValueError('Studio origins require an exact HTTP(S) address on port 8770')
        address=ipaddress.ip_address(parsed.hostname or '')
        if address.is_unspecified or address.is_multicast:raise ValueError('Studio origin must name a host address')
        allowed.add(origin)
    return frozenset(allowed)


ALLOWED_ORIGINS=studio_origins()
STUDIO_TOKEN=access_token.configured()


def stamp():return datetime.now().astimezone().isoformat()
def encode(data):return json.dumps(data,ensure_ascii=False,indent=2)
def safe_id(value):
    if not ID_RE.fullmatch(value):raise HTTPException(404,'未找到这条记录')
    return value

def atomic(path,data):
    # Windows denies replacement while another thread has an ordinary read handle.
    with FILE_LOCK:
        path.parent.mkdir(parents=True,exist_ok=True)
        tmp=path.with_suffix('.tmp');tmp.write_text(encode(data),encoding='utf-8')
        for attempt in range(4):
            try:tmp.replace(path);break
            except PermissionError:
                if attempt==3:raise
                time.sleep(.015)


def read_json(path):
    with FILE_LOCK:return json.loads(path.read_text(encoding='utf-8'))

def available_environments():
    result=[]
    for name in ['.venv-debug','.venv-robot','.venv-sim']:
        env=REPO/name
        site=env/'Lib/site-packages'
        if not site.exists():site=env/'lib'
        search_paths=[str(site)];inherited=False
        config=env/'pyvenv.cfg'
        if config.exists():
            values=dict(line.split('=',1) for line in config.read_text(encoding='utf-8').splitlines() if '=' in line)
            values={k.strip():v.strip() for k,v in values.items()}
            inherited=values.get('include-system-site-packages','').lower()=='true'
            if inherited and values.get('home'):search_paths.append(str(Path(values['home'])/'Lib/site-packages'))
        versions={}
        for path in search_paths:
            for d in importlib.metadata.distributions(path=[path]):versions.setdefault(d.metadata.get('Name','').lower().replace('_','-'),d.version)
        result.append({'name':name,'present':env.is_dir(),'includes_system_packages':inherited,'packages':{k:versions.get(k) for k in ['fastapi','httpx','lerobot','mujoco','ultralytics','torch','opencv-python','numpy']}})
    return result


class RecordRequest(BaseModel):
    name:str=Field(min_length=1,max_length=80)
    task:str=Field(default='',max_length=400)
    fps:int=Field(default=5,ge=2,le=10)

class PoseRequest(BaseModel):
    name:str=Field(min_length=1,max_length=80)
    note:str=Field(default='',max_length=500)
    source:str='runtime'

class ExperimentRequest(BaseModel):
    name:str=Field(min_length=1,max_length=80)
    policy:str='act'
    dataset:str=Field(pattern=r'^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$',max_length=100)
    steps:int=Field(default=20000,ge=100,le=1000000)
    batch_size:int=Field(default=4,ge=1,le=128)
    task:str=Field(default='',max_length=400)

class SandboxInput(BaseModel):
    axes:list[float]=Field(default_factory=lambda:[0]*6,min_length=6,max_length=6)
    buttons:list[int]=Field(default_factory=list,max_length=17)
    hat:list[int]=Field(default_factory=lambda:[0,0],min_length=2,max_length=2)
    dt:float=Field(default=.08,gt=0,le=.1)


class Workbench:
    def __init__(self,root=DATA,provider=None):
        self.root=Path(root);self.provider=provider;self.client=None
        self.recording=None;self.record_task=None;self.record_lock=asyncio.Lock()
        self.sandbox=UpstreamTeleop();self.environment=None;self.recording_error=None
        self.pending_snapshot = None

    async def compact(self):
        if self.provider:
            return await self.provider()
        if self.pending_snapshot is None or self.pending_snapshot.done():
            self.pending_snapshot = asyncio.create_task(self._snapshot())
        return await asyncio.shield(self.pending_snapshot)

    async def _snapshot(self):
        try:
            response = await self.client.get(UPSTREAM + '/api/studio/snapshot', timeout=2.5)
            if response.status_code == 404:
                return await self.status()
            response.raise_for_status()
            return response.json()
        except (httpx.HTTPError, ValueError) as exc:
            raise HTTPException(503, '控制服务未连接') from exc

    async def status(self):
        if self.provider:return await self.provider()
        try:
            response=await self.client.get(UPSTREAM+'/api/original/status',timeout=2.5)
            response.raise_for_status();return response.json()
        except (httpx.HTTPError,ValueError) as exc:
            raise HTTPException(503,'控制服务未连接：'+str(exc)) from exc

    def list_items(self,kind):
        result=[]
        folder=self.root/kind
        if not folder.exists():return result
        files=folder.glob('*/meta.json') if kind=='recordings' else folder.glob('*.json')
        for p in files:
            try:
                data=read_json(p)
                if kind=='recordings' and data.get('status')=='recording' and (not self.recording or data['id']!=self.recording['id']):
                    data['status']='interrupted';data['note']='上次服务结束，录制未正常封口；已有帧仍可回看'
                result.append(data)
            except (ValueError,OSError):continue
        return sorted(result,key=lambda x:x.get('created_at',''),reverse=True)

    def recording_meta(self,id):
        p=self.root/'recordings'/safe_id(id)/'meta.json'
        if not p.is_file():raise HTTPException(404,'轨迹不存在')
        data=read_json(p)
        if self.recording and self.recording['id']==id:return dict(self.recording)
        if data.get('status')=='recording':data['status']='interrupted'
        return data

    async def start_record(self,request):
        async with self.record_lock:
            if self.recording:raise HTTPException(409,'已有录制进行中，请先停止当前录制')
            state=await self.status()
            if not state.get('original') and not state.get('ports'):raise HTTPException(409,'没有可记录的状态')
            self.recording_error=None
            id=uuid.uuid4().hex
            self.recording={'id':id,'name':request.name.strip(),'task':request.task,'fps':request.fps,
                'created_at':stamp(),'status':'recording','frame_count':0,'errors':0,'duration_s':0.,
                'source_profiles':[],'contains_images':False,'format':'xlerobot-state-trajectory-v1',
                'native_lerobot_dataset':False,'note':'只记录状态与输入，未同步相机帧；回看不驱动实机'}
            folder=self.root/'recordings'/id;folder.mkdir(parents=True,exist_ok=True)
            atomic(folder/'meta.json',self.recording)
            self.record_task=asyncio.create_task(self.capture(id))
            return dict(self.recording)

    async def capture(self,id):
        start=time.monotonic();folder=self.root/'recordings'/id
        try:
            while self.recording and self.recording['id']==id:
                tick=time.monotonic()
                try:
                    state=await self.status()
                    profile=state.get('control_profile','unknown')
                    if profile not in self.recording['source_profiles']:self.recording['source_profiles'].append(profile)
                    frame={'t':round(time.monotonic()-start,4),'time':stamp(),'profile':profile,
                           'controller':state.get('controller',{}),'original':state.get('original'),
                           'ports':state.get('ports',[]),'gamepad':state.get('gamepad',{}),
                           'updated_at':state.get('updated_at'),'input_age_ms':state.get('input_age_ms')}
                    with (folder/'frames.jsonl').open('a',encoding='utf-8') as f:f.write(json.dumps(frame,ensure_ascii=False)+'\n')
                    self.recording['frame_count']+=1
                except (HTTPException,httpx.HTTPError,OSError):self.recording['errors']+=1
                self.recording['duration_s']=round(time.monotonic()-start,2)
                atomic(folder/'meta.json',self.recording)
                if self.recording['frame_count']>=10000 or time.monotonic()-start>1800:
                    self.recording['status']='stopped';self.recording['ended_at']=stamp();break
                await asyncio.sleep(max(.005,1/self.recording['fps']-(time.monotonic()-tick)))
        except asyncio.CancelledError:pass
        except OSError as exc:
            self.recording_error='录制存储失败：'+str(exc)
        finally:
            if self.recording and self.recording['id']==id:
                self.recording['status']='interrupted' if self.recording_error else 'stopped'
                self.recording['ended_at']=stamp()
                if self.recording_error:self.recording['note']=self.recording_error
                try:atomic(folder/'meta.json',self.recording)
                except OSError as exc:self.recording_error='录制封口失败，已有帧仍可读取：'+str(exc)
                finally:self.recording=None

    async def stop_record(self):
        async with self.record_lock:
            if not self.recording:raise HTTPException(409,'当前没有录制')
            id=self.recording['id']
            if self.record_task:
                self.record_task.cancel()
                try:await self.record_task
                except asyncio.CancelledError:pass
            # A task cancelled before its first event-loop turn cannot run finally.
            if self.recording and self.recording['id']==id:
                self.recording['status']='stopped';self.recording['ended_at']=stamp()
                atomic(self.root/'recordings'/id/'meta.json',self.recording)
                self.recording=None
            self.record_task=None
            return self.recording_meta(id)

    def frames(self,id):
        self.recording_meta(id);path=self.root/'recordings'/id/'frames.jsonl'
        frames=[]
        if path.exists():
            for line in path.read_text(encoding='utf-8').splitlines():
                try:frames.append(json.loads(line))
                except ValueError:continue
        return frames

    async def pose(self,request):
        if request.source=='sandbox':
            state={'control_profile':'sandbox','original':self.sandbox.snapshot(),'ports':[]}
        elif request.source=='runtime':state=await self.status()
        else:raise HTTPException(422,'姿态来源无效')
        id=uuid.uuid4().hex
        data={'id':id,'name':request.name.strip(),'note':request.note,'created_at':stamp(),
              'profile':state.get('control_profile'),'original':state.get('original'),
              'motors':[{'port':p['port'],'id':m['id'],'position':m['position'],'min':m['min'],'max':m['max'],'homing_raw':m.get('homing_raw')} for p in state.get('ports',[]) for m in p.get('motors',[])],
              'hardware_move_supported':False,'verified_reference_pose':False}
        atomic(self.root/'poses'/(id+'.json'),data);return data

    def sandbox_pose(self,id):
        path=self.root/'poses'/(safe_id(id)+'.json')
        if not path.is_file():raise HTTPException(404,'姿态不存在')
        data=read_json(path)
        if data.get('profile') not in ('sandbox','original_preview'):raise HTTPException(409,'实机未标定的计划姿态不能作为有效模型姿态载入；保留原始编码器供查看')
        arms=(data.get('original') or {}).get('arms',{})
        if not all(side in arms for side in ('left','right')):raise HTTPException(409,'这份记录没有模型姿态')
        q={s:{j:float(arms[s]['joints'][j]) for j in JOINTS} for s in arms}
        self.sandbox=UpstreamTeleop(q)
        original=data['original']
        self.sandbox.head=list(original.get('head_deg',[0.,0.]))
        self.sandbox.base=list(original.get('base_pose',[0.,0.,0.]))
        # Loading a pose has zero motion command even if it was saved while driving.
        self.sandbox.wheels=[0,0]
        return self.sandbox.snapshot()

    def experiment(self,request):
        if request.policy not in ('act','smolvla'):raise HTTPException(422,'本版只生成ACT与SmolVLA配置')
        id=uuid.uuid4().hex;job='experiment_'+id[:8]
        args=['lerobot-train','--dataset.repo_id='+request.dataset,'--output_dir=outputs/train/'+job,
              '--job_name='+job,'--policy.device=cuda','--batch_size='+str(request.batch_size),
              '--steps='+str(request.steps),'--wandb.enable=false','--policy.push_to_hub=false']
        args.append('--policy.type=act' if request.policy=='act' else '--policy.path=lerobot/smolvla_base')
        data={**request.model_dump(),'id':id,'created_at':stamp(),'status':'configuration_only',
              'command':' `\n  '.join(args),'args':args,'executed':False,
              'prerequisites':['原生LeRobot同步相机/动作数据','对应版本的lerobot-train与策略依赖','确认可用显存和独立评估集'],
              'note':'依据仓库教程生成，未启动训练、未下载权重、未上传数据。命令需在匹配的LeRobot环境执行。'}
        atomic(self.root/'experiments'/(id+'.json'),data);return data


service=Workbench()

@asynccontextmanager
async def lifespan(app):
    service.client=httpx.AsyncClient(trust_env=False,timeout=3)
    app.state.camera_views=CameraViews(lambda: service.client, UPSTREAM)
    service.environment=available_environments()
    app.state.fieldmap_history.start()
    app.state.spatial_journal.start()
    app.state.storage.start()
    try:
        yield
    finally:
        await demo_integration.close(app)
        await app.state.fieldmap_autonomy.close()
        await app.state.local_scan.close()
        await app.state.camera_views.close()
        await asyncio.to_thread(app.state.spatial_journal.close)
        await asyncio.to_thread(app.state.phone_dense.close)
        await asyncio.to_thread(app.state.phone_vision.close)
        app.state.fieldmap_history.stop()
        await asyncio.to_thread(app.state.storage.close)
        if service.recording:await service.stop_record()
        await service.client.aclose()

app=FastAPI(title='XLeRobot Studio',lifespan=lifespan)
app.mount('/assets',StaticFiles(directory=STATIC),name='platform-assets')
from .camera_views import CameraViews
app.state.camera_views=CameraViews(lambda: service.client, UPSTREAM)

# Register before the generic /api/{path:path} controller allowlist.
from deployment.demos import integration as demo_integration
demo_integration.install(app, DATA/'demos', UPSTREAM, service)
from presentation.api import install as install_presence
install_presence(app, data_dir=DATA/'presence', onboard_url='http://127.0.0.1:8781',
                 controller_url=UPSTREAM, allowed_origins=lambda: ALLOWED_ORIGINS)
from deployment.fieldmap.integration import install as install_fieldmap, data_directory as fieldmap_directory, history_configuration
install_fieldmap(app, data_dir=fieldmap_directory(REPO, DATA), allowed_origins=lambda: ALLOWED_ORIGINS,
                 activity_provider=lambda: service.recording, **history_configuration(REPO))
from deployment.autonomy.integration import install as install_autonomy
install_autonomy(app, data_dir=DATA/'autonomy', evidence_root=REPO/'fabrication/assembly/evidence',
                 allowed_origins=lambda: ALLOWED_ORIGINS)
from deployment.perception.integration import install as install_perception
install_perception(app, data_dir=DATA/'perception', allowed_origins=lambda: ALLOWED_ORIGINS,
                   ledger_provider=lambda: app.state.autonomy['ledger'], controller=UPSTREAM)
from deployment.grasp.integration import install as install_grasp
install_grasp(app, data_dir=DATA/'grasp', allowed_origins=lambda: ALLOWED_ORIGINS, controller=UPSTREAM,
              fabric_provider=lambda: getattr(app.state, 'autonomy', {}).get('fabric'))
app.state.grasp.calibration_provider=lambda: app.state.autonomy['ledger'].calibrations(summary=False)
from deployment.phone_vision.integration import install as install_phone_vision
install_phone_vision(app, repo=REPO, data_dir=DATA/'phone-vision', allowed_origins=lambda: ALLOWED_ORIGINS)
from deployment.storage.integration import install as install_storage
from deployment.storage.service import install_roots as storage_roots
install_storage(app, repo=REPO, data_dir=DATA/'storage',
                roots=storage_roots(REPO, DATA, fieldmap_directory(REPO, DATA),
                                    history_configuration(REPO)['history_fieldtests_root']),
                allowed_origins=lambda: ALLOWED_ORIGINS)

@app.middleware('http')
async def local_only(request,call_next):
    origin=request.headers.get('origin')
    if request.method not in ('GET','HEAD') and origin and origin not in ALLOWED_ORIGINS:
        return Response('Only a configured workbench origin may change state',403)
    if not access_token.allowed(request,STUDIO_TOKEN):
        return Response('需要访问口令：在这台设备的浏览器打开 /access 输入一次',401)
    response=await call_next(request)
    response.headers['Cache-Control']='no-store'
    response.headers['X-Content-Type-Options']='nosniff'
    return response

@app.get('/')
def index():return FileResponse(STATIC/'index.html')

class AccessRequest(BaseModel):
    token:str=Field(max_length=200)

@app.get('/access')
def access_page():return HTMLResponse(access_token.PAGE)

@app.post(access_token.LOGIN)
def access(payload:AccessRequest):
    if not STUDIO_TOKEN:return {'required':False}
    if not access_token.matches(payload.token,STUDIO_TOKEN):raise HTTPException(401,'口令不对')
    response=Response(encode({'required':True,'accepted':True}),media_type='application/json')
    response.set_cookie(access_token.COOKIE,STUDIO_TOKEN,max_age=30*86400,httponly=True,samesite='strict')
    return response

@app.get('/teleop/view')
def web_teleop_view():
    return FileResponse(STATIC/'web-teleop.html', headers={
        'Content-Security-Policy': "frame-ancestors 'self'", 'X-Frame-Options': 'SAMEORIGIN'})

@app.get('/vr/')
def vr_view():
    # Top-level WebXR page; Studio may also embed it with xr-spatial-tracking allowed.
    from . import vr_release
    try:
        html, manifest = vr_release.page(STATIC)
    except (OSError, RuntimeError) as exc:
        raise HTTPException(503, 'VR页面正在更新，请稍后重试') from exc
    return HTMLResponse(html, headers={
        'Content-Security-Policy': "frame-ancestors 'self'", 'X-Frame-Options': 'SAMEORIGIN',
        'Permissions-Policy': 'xr-spatial-tracking=(self)',
        'X-XLeRobot-VR-Version': manifest['version']})

@app.get('/api/platform/vr-version')
def vr_version():
    from . import vr_release
    try:
        return vr_release.release(STATIC)
    except (OSError, RuntimeError) as exc:
        raise HTTPException(503, 'VR页面正在更新，请稍后重试') from exc

@app.get('/vr')
def vr_redirect():return RedirectResponse('/vr/')

@app.get('/vr/ca.crt')
def vr_certificate():
    # Only the public local CA from studio-network.json; private keys are never served.
    from .studio_tls import tls_settings
    try:settings=tls_settings()
    except (OSError,ValueError) as exc:raise HTTPException(404,'HTTPS未配置') from exc
    path=(settings or {}).get('ca')
    if not path or not Path(path).is_file():raise HTTPException(404,'HTTPS未配置或未提供本地根证书')
    data=Path(path).read_bytes()
    if b'PRIVATE KEY' in data or b'-----BEGIN CERTIFICATE-----' not in data:raise HTTPException(404,'根证书文件无效')
    return Response(data,media_type='application/x-x509-ca-cert',
                    headers={'Content-Disposition':'attachment; filename="xlerobot-studio-ca.crt"'})

@app.get('/api/platform/catalog')
def get_catalog():return catalog()

install_archive(app, REPO)


def current_job():
    """Follow the owning task, not the currently displayed page."""
    if app.state.grasp.op or app.state.grasp.executor.active:
        return {'kind': 'grasp', 'reason': app.state.grasp.op or '执行中'}
    for kind, operation in [('calibration', app.state.fieldmap_turn_calibration),
                            ('autonomy', app.state.fieldmap_autonomy), ('scan', app.state.local_scan)]:
        if operation.starting or operation.task and not operation.task.done():
            return {'kind': kind, 'reason': operation.state.get('note') or operation.state.get('phase')}
    state = app.state.fieldmap_autonomy.state
    return {'kind': None, 'reason': state.get('hard_hold') or state.get('note')}


@app.get('/api/platform/stop-evidence')
async def stop_evidence():
    """Collect distinct owner samples, without sending commands or changing any stop latch."""
    from deployment.grasp.recovery import hardware_readiness, parked_wheels, wheel_observation
    rows = []
    deadline = time.monotonic() + 2.5
    while True:
        state = await service.compact()
        row = wheel_observation(state)
        if row['at'] is None or state.get('preview_only'):
            return {'wheels_verified': False, 'reason': '缺少实机遥测'}
        if not rows or row['at'] > rows[-1]['at']:
            rows.append(row)
        if (len(rows) >= 3 and rows[-1]['at'] - rows[0]['at'] >= .6) or time.monotonic() >= deadline:
            break
        await asyncio.sleep(.16)
    health = hardware_readiness(state, parked_history=rows)
    return {'wheels_verified': bool(health['telemetry_ready'] and parked_wheels(rows, time.time())),
            'samples': len(rows), 'sample_at': state.get('updated_at'), 'issues': health['issues'],
            'controller': state.get('controller', {}).get('controller'),
            'web_active': state.get('web_control', {}).get('active'), 'job': current_job()['kind']}


@app.get('/api/platform/status')
async def status(compact: bool = False):
    try:state=await (service.compact() if compact else service.status());connected=True;error=None
    except HTTPException as exc:state={};connected=False;error=exc.detail
    result={'upstream_connected':connected,'upstream_url':UPSTREAM,'upstream_error':error,'runtime':state,
            'recording':service.recording,'recording_error':service.recording_error,
            'version':'2.0-studio','server_time':stamp(),'job':current_job(),'demo':state.get('demo')}
    if not compact:
        result['counts'] = await asyncio.to_thread(
            lambda: {k: len(service.list_items(k)) for k in ('recordings','poses','experiments')})
        result['environment'] = service.environment or available_environments()
    return result

@app.get('/api/platform/sources/{id}')
def source(id:str):
    if id not in SOURCES:raise HTTPException(404,'文档未在公开源文件索引内')
    path=REPO/SOURCES[id]
    return {'id':id,'path':SOURCES[id],'content':path.read_text(encoding='utf-8-sig'),'kind':path.suffix[1:]}

@app.get('/api/platform/media/{id}')
def media(id:str):
    if id not in MEDIA or not (REPO/MEDIA[id]).is_file():raise HTTPException(404,'图片未归档')
    return FileResponse(REPO/MEDIA[id])

@app.get('/api/platform/library')
def library():return {k:service.list_items(k) for k in ['recordings','poses','experiments']}

@app.post('/api/platform/recordings/start')
async def record_start(payload:RecordRequest):
    async with app.state.recorder_lock:
        task=app.state.demo_task
        if task and not task.done():
            raise HTTPException(409,'请先结束同步示范录制')
        return await service.start_record(payload)

@app.post('/api/platform/recordings/stop')
async def record_stop():return await service.stop_record()

@app.get('/api/platform/recordings/{id}')
def record_data(id:str):return {'meta':service.recording_meta(id),'frames':service.frames(id)}

@app.get('/api/platform/recordings/{id}/export')
def export_record(id:str):
    meta=service.recording_meta(id);frames=service.frames(id)
    archive=io.BytesIO()
    with zipfile.ZipFile(archive,'w',zipfile.ZIP_DEFLATED) as z:
        z.writestr('manifest.json',encode(meta));z.writestr('frames.jsonl','\n'.join(json.dumps(f,ensure_ascii=False) for f in frames)+'\n')
        z.writestr('README.txt','状态轨迹；不含相机帧；不是原生LeRobot数据集。网页回看不向实机发指令。\n')
    return Response(archive.getvalue(),media_type='application/zip',headers={'Content-Disposition':f'attachment; filename="trajectory-{id[:8]}.zip"'})

@app.post('/api/platform/poses')
async def save_pose(payload:PoseRequest):return await service.pose(payload)

@app.post('/api/platform/sandbox/pose/{id}')
def sandbox_pose(id:str):return service.sandbox_pose(id)

@app.get('/api/platform/sandbox')
def sandbox():return service.sandbox.snapshot()

@app.post('/api/platform/sandbox/reset')
def sandbox_reset():service.sandbox=UpstreamTeleop();return service.sandbox.snapshot()

@app.post('/api/platform/sandbox/step')
def sandbox_step(payload:SandboxInput):
    if any(not -1<=x<=1 for x in payload.axes) or any(i not in range(17) for i in payload.buttons) or any(i not in (-1,0,1) for i in payload.hat):raise HTTPException(422,'输入超出范围')
    b=[i in payload.buttons for i in range(17)]
    return service.sandbox.step({'connected':True,'axes':payload.axes,'buttons':b,'hat':payload.hat},payload.dt)

@app.get('/api/platform/sandbox/demo/{id}')
def sandbox_demo(id:str):
    routines={
        'reach':[([0,-.8,0,-.8,0,0],[],[0,0],30),([.8,0,.8,0,0,0],[],[0,0],30),([.5,-.4,.5,-.4,0,0],[4,5],[0,0],30),([0,0,0,0,1,1],[],[0,0],25)],
        'drive':[([0]*6,[],[0,-1],25),([0]*6,[],[-1,0],30),([0]*6,[],[0,1],25)],
    }
    if id not in routines:raise HTTPException(404,'演示不存在')
    e=UpstreamTeleop();frames=[];t=0.
    for axes,buttons,hat,count in routines[id]:
        for _ in range(count):
            state=e.step({'connected':True,'axes':axes,'buttons':[i in buttons for i in range(17)],'hat':hat},.08)
            frames.append({'t':round(t,3),'profile':'sandbox_demo','original':state});t+=.08
    return {'meta':{'name':'双臂伸取示例' if id=='reach' else '差速驾驶示例','duration_s':round(t,2),'frame_count':len(frames),'source_profiles':['sandbox_demo']},'frames':frames}

@app.post('/api/platform/experiments')
def experiment(payload:ExperimentRequest):return service.experiment(payload)

@app.post('/api/platform/vision/quality')
async def quality(request:Request):
    body=await request.body()
    if len(body)>8_000_000:raise HTTPException(413,'图片需小于8MB')
    try:
        from PIL import Image
        import numpy as np
        import cv2
        with Image.open(io.BytesIO(body)) as image:
            if image.width*image.height>20_000_000:raise ValueError('图片像素过大')
            im=np.asarray(image.convert('RGB'))
        gray=cv2.cvtColor(im,cv2.COLOR_RGB2GRAY)
        bright=float(gray.mean());sharp=float(cv2.Laplacian(gray,cv2.CV_64F).var())
        dark=float((gray<20).mean());over=float((gray>240).mean())
        notes=[]
        if bright<55:notes.append('整体偏暗，建议增加柔和照明')
        if over>.2:notes.append('高亮像素较多，检查反光和过曝')
        if sharp<60:notes.append('高频细节较少，检查对焦、运动模糊或低纹理')
        if not notes:notes.append('当前统计未见明显异常，仍需检查目标是否完整入镜')
        return {'width':im.shape[1],'height':im.shape[0],'brightness':round(bright,1),'laplacian_variance':round(sharp,1),'dark_fraction':round(dark,3),'bright_fraction':round(over,3),'notes':notes,
                'method':'像素统计与Laplacian方差；阈值为启发式，非识别/抓取成功判断','saved':False}
    except (ImportError,ValueError,OSError) as exc:raise HTTPException(422,'图片无法分析：'+str(exc)) from exc

@app.get('/api/platform/camera/{camera}/frame')
async def camera_frame(camera:int):
    if camera not in (0,1,2):raise HTTPException(404,'相机编号无效')
    # A live consumer (e.g. obstacle perception) owns the device: reuse its newest frame.
    try:
        shared=await service.client.get(UPSTREAM+f'/api/camera/{camera}/snapshot',timeout=2)
        if shared.status_code==200:return Response(shared.content,media_type='image/jpeg')
    except httpx.HTTPError:pass
    data=bytearray()
    try:
        async with service.client.stream('GET',UPSTREAM+f'/camera/{camera}.mjpg',timeout=4) as response:
            response.raise_for_status()
            async for chunk in response.aiter_bytes():
                data.extend(chunk);start=data.find(b'\xff\xd8');end=data.find(b'\xff\xd9',start+2) if start>=0 else -1
                if start>=0 and end>=0:return Response(bytes(data[start:end+2]),media_type='image/jpeg')
                if len(data)>4_000_000:break
    except httpx.HTTPError as exc:raise HTTPException(503,'当前相机没有可读取画面') from exc
    raise HTTPException(503,'相机未返回有效图像，请检查设备连接')

@app.get('/api/platform/camera/{camera}/live')
async def camera_live(camera:int):
    content,headers=await app.state.camera_views.frame(camera)
    return Response(content,media_type='image/jpeg',headers=headers)

# A fixed route allowlist prevents the gateway becoming a generic HTTP proxy.
PROXY_GET={'original/status','status','events','log/download','owner-health'}
PROXY_GET.add('web/status')
PROXY_GET.add('web/receipt')
PROXY_GET.add('web/vr-readiness')
PROXY_POST={'original/start','original/pause','controller/start','controller/stop','controller/resume','controller/heartbeat','controller/select','controller/settings','control-settings','torque','calibration/read','hardware/prepare','limit-test/start','limit-test/stop','limit-test/upright','manual-pose'}
PROXY_POST.update(('web/start','web/input','web/vr-input','web/stop'))
PROXY_POST.update('whole-calibration/'+a for a in ('start','resume','recover','merge-checkpoint','capture','capture-item','delete-item','clear-captures','rewind','base-test','base-confirm','wheels','apply','apply-ranges','cancel'))

async def proxy(request,path,stream=False):
    try:
        if stream:
            req=service.client.build_request('GET',UPSTREAM+path,timeout=httpx.Timeout(8,read=20))
            response=await service.client.send(req,stream=True)
            return StreamingResponse(response.aiter_bytes(),status_code=response.status_code,
                media_type=response.headers.get('content-type'),background=BackgroundTask(response.aclose))
        raw=await request.body()
        response=await service.client.request(request.method,UPSTREAM+path,content=raw,
            headers={'Content-Type':request.headers.get('content-type','application/json'),'Origin':UPSTREAM},
            timeout=45 if path.startswith('/api/whole-calibration/') else 18 if path=='/api/web/start' else 8)
        if request.method=='POST' and path.startswith('/api/web/') and response.is_success:
            try:app.state.spatial_journal.accepted_input(path,json.loads(raw or b'{}'),response.json())
            except (ValueError,TypeError):pass
        headers={k:response.headers[k] for k in ('content-disposition',) if k in response.headers}
        return Response(response.content,status_code=response.status_code,media_type=response.headers.get('content-type'),headers=headers)
    except httpx.HTTPError as exc:raise HTTPException(503,'控制服务未响应，接管状态请以控制器为准') from exc

@app.api_route('/api/{path:path}',methods=['GET','POST'])
async def controller_proxy(path:str,request:Request):
    allowed=PROXY_GET if request.method=='GET' else PROXY_POST
    if path not in allowed:raise HTTPException(404,'接口未开放')
    if path=='web/start' and service.recording:
        raise HTTPException(409,'正在录制，请先结束录制再开启网页控制')
    suffix='?'+request.url.query if request.url.query else ''
    return await proxy(request,'/api/'+path+suffix)

@app.get('/camera/{camera}.mjpg')
async def camera_proxy(camera:int,request:Request):
    if camera not in (0,1,2):raise HTTPException(404,'相机编号无效')
    return await proxy(request,f'/camera/{camera}.mjpg',True)

@app.get('/static/{path:path}')
async def runtime_static(path:str):
    # Only the exact shipped runtime files needed by the two console pages.
    if path not in ('mapping.css','original.css','original.js','whole-calibration.js','limit-selftest.js','manual-pose.js','app.js','style.css','bringup.css'):raise HTTPException(404)
    if path=='mapping.css':
        css=(ROOT/'static'/path).read_text(encoding='utf-8')
        # The workbench remains usable offline; inherited Google Fonts are optional.
        return Response('\n'.join(line for line in css.splitlines() if not line.lstrip().startswith('@import')),media_type='text/css')
    return FileResponse(ROOT/'static'/path)

@app.get('/runtime/{name}')
async def runtime_page(name:str):
    if name not in ('original','diagnostic'):raise HTTPException(404)
    content=(ROOT/'static'/('original.html' if name=='original' else 'index.html')).read_text(encoding='utf-8')
    content=content.replace('</head>','<link rel="stylesheet" href="/assets/embed.css"></head>')
    content=content.replace('href="http://127.0.0.1:8765/diagnostic"','href="/runtime/diagnostic"').replace('href="/original"','href="/runtime/original"')
    content=content.replace('href="http://127.0.0.1:8770/"','href="/"')
    return HTMLResponse(content)

if __name__=='__main__':
    import uvicorn
    uvicorn.run('fabrication.assembly.debug_console.platform_app:app',host='127.0.0.1',port=8770,log_level='warning')
