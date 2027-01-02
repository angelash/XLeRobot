"""Integration through the normal Studio routes, with a read-only simulated bus."""
import asyncio
from datetime import datetime
import time

from fastapi import FastAPI
import httpx
import pytest

from deployment.grasp.recovery import hardware_readiness, wheel_observation
from .integration import API, install
from .stationary_recovery import StationaryRecovery
from .test_local_scan import Rig


def recovery_rig(tmp_path):
    app = FastAPI()
    install(app, data_dir=tmp_path)
    job = app.state.fieldmap_autonomy
    scan = job.scan
    rig = Rig()
    rig.wheel_speed = 0
    incident = 'a'*32
    (job.root / incident).mkdir()
    job.state.update(id=incident, phase='latched_stop', hard_hold='uncommanded_pose_change',
                     event_sequence=86, cancelled=True, parked_verified=True,
                     events=[dict(kind='intervention_required', sequence=86, reason='uncommanded_pose_change')])
    job._save()

    def readback():
        state = rig.state()
        state.update(updated_at=datetime.now().astimezone().isoformat(), hardware_owner={'telemetry_fresh': True})
        for port in state['ports']:
            port['connected'] = True
            for motor in port['motors']:
                wheel = port['port'] == 'COM4' and motor['id'] in (9, 10)
                motor.update(speed=0, goal_velocity=0, torque=0, status=0, mode=int(wheel),
                             model=777, temperature=30, voltage=11.9)
                if wheel and motor['id'] == 10:
                    motor['speed'] = rig.wheel_speed
        return state

    async def api(path, body=None, timeout=4):
        assert body is None
        assert path in ('/api/status', '/api/servo/status')
        rig.calls.append(path)
        return readback() if path == '/api/status' else {'active': rig.active, 'busy': False}

    async def parking():
        state = readback()
        row = wheel_observation(state)
        rows = [dict(row, at=row['at']-dt) for dt in (.8, .4, 0)]
        return state, rows, hardware_readiness(state, parked_history=rows)

    scan.api, scan.camera, scan.parking_readback = api, rig.camera, parking
    client = httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url='http://local')
    review = dict(scope='stationary_mapping', confirmed=True, incident_id=incident, event_sequence=86,
                  authorization='user explicitly requests recovery of the stopped survey')
    return job, rig, client, review


def test_stationary_release_consumed_once_preserves_incident_and_motor_gate(tmp_path):
    async def exercise():
        job, rig, client, review = recovery_rig(tmp_path)
        # Sign bit + 50 was observed with zero goal, torque off and a stable
        # encoder window. Validate the same window everywhere, including frames.
        rig.wheel_speed = 0x8032
        old = {p: p.read_bytes() for p in (job.root/'latest.json', job.root/job.state['id']/'result.json')}
        async with client:
            response = await client.post(API+'/autonomy/recover', json=review)
            assert response.status_code == 200, response.text
            grant = response.json()
            assert not grant['motion_enabled'] and grant['phase'] == 'authorized'
            request = dict(profile='stationary_mapping', review_id=grant['review_id'])
            assert (await client.post(API+'/autonomy/start', json=dict(request, goal=[1, 1]))).status_code == 409
            response = await client.post(API+'/autonomy/start', json=request)
            assert response.status_code == 200, response.text
            assert response.json()['groups'] == 3
            record = (await client.get(API+'/autonomy/'+grant['id'])).json()
            assert record['motor_commands'] == 0 and record['phase'] == 'completed'
            assert len(list((job.root/grant['id']).glob('*.jpg'))) == 9
            assert 'live_navigation_backend_not_connected' in record['navigation_blockers']
            assert record['next_decision'] == 'waiting_hardware'
            assert (await client.post(API+'/autonomy/start', json=request)).status_code == 409
            original = await client.post(API+'/autonomy/start', json={'confirmed': True, 'authorization': 'original task'})
            assert original.status_code == 409 and 'uncommanded_pose_change' in original.text
            blocked = await client.post(API+'/local-scan/review', json={})
            assert blocked.status_code == 409 and 'non_wheel_torque_off' in blocked.text
            assert 'parking_window_not_yet_verified' not in blocked.text
            assert all(path.read_bytes() == data for path, data in old.items())
            assert not job.starting and job.scan.reserved_by is None and rig.steps == 0
            assert not job.exploration.status()['enabled']
            assert grant['review_id'] not in (await client.get(API+'/autonomy/status')).text
            assert StationaryRecovery(job).status()['phase'] == 'completed'
        await job.scan.close()
    asyncio.run(exercise())


@pytest.mark.parametrize('case', ['stop', 'restart', 'expiry', 'pose', 'takeover', 'mission', 'during_capture', 'speed'])
def test_stale_or_interrupted_stationary_review_never_drives(tmp_path, case):
    async def exercise():
        job, rig, client, review = recovery_rig(tmp_path)
        async with client:
            response = await client.post(API+'/autonomy/recover', json=review)
            assert response.status_code == 200, response.text
            request = dict(profile='stationary_mapping', review_id=response.json()['review_id'])
            if case == 'restart':
                fresh = StationaryRecovery(job)
                assert fresh.status()['phase'] == 'interrupted'
                with pytest.raises(ValueError):
                    await fresh.start(request)
                return
            if case == 'stop':
                await client.post(API+'/local-scan/stop', json={})
            if case == 'expiry':
                job.clock = lambda: time.monotonic()+120
            if case == 'pose':
                rig.pos['COM4:9'] += 5
            if case == 'takeover':
                rig.active = True
            if case == 'speed':
                rig.wheel_speed = 0x8033
            if case == 'mission':
                job.exploration.start('a different authorized session', True)
            if case == 'during_capture':
                original = job.scan.camera

                async def camera(index):
                    if index == 1:
                        await job.stop('stop during capture')
                    return await original(index)

                job.scan.camera = camera
            result = await client.post(API+'/autonomy/start', json=request)
            assert result.status_code == 409
            assert job.state['hard_hold'] == 'uncommanded_pose_change' and not job.starting
            assert job.scan.reserved_by is None and rig.steps == 0
            assert not list(job.root.glob('*/group-*.jpg'))
    asyncio.run(exercise())


def test_only_exact_stopped_event_is_eligible(tmp_path):
    async def exercise():
        job, rig, client, review = recovery_rig(tmp_path)
        async with client:
            for change in [dict(incident_id='b'*32), dict(event_sequence=85), dict(confirmed=False),
                           dict(scope='drive'), dict(clearance=True)]:
                assert (await client.post(API+'/autonomy/recover', json=dict(review, **change))).status_code == 409
            job.state['hard_hold'] = 'parking_not_verified'
            assert (await client.post(API+'/autonomy/recover', json=review)).status_code == 409
            assert not rig.calls
    asyncio.run(exercise())
