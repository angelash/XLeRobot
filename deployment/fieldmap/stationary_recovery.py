"""A single operator-reviewed camera survey while the original motion hold persists."""
from __future__ import annotations

import asyncio
from copy import deepcopy
import json
import time
import uuid

from deployment.grasp.recovery import hardware_readiness, wheel_observation
from .autonomy import anchor, anchor_delta, changed_anchor, decision, replace_json
from .local_scan import readiness_issues
from .store import stamp


def fixed_pose(state):
    pose = anchor(state)
    # Even the head is stationary for this operation.
    motors = {f"{p['port']}:{m['id']}": m for p in state['ports'] for m in p['motors']}
    pose['positions'] = {k: m['position'] for k, m in motors.items()}
    pose['torque'] = {k: m['torque'] for k, m in motors.items()}
    return pose


class StationaryRecovery:
    """No servo, agent, mission start or actuator calls. Never edit the stopped run."""

    def __init__(self, job):
        self.job = job
        self.ticket = None
        self.active = False
        self.latest = job.root / 'stationary-review.json'
        self.report = {}
        if self.latest.exists():
            self.report = json.loads(self.latest.read_text(encoding='utf8'))
            if self.report['phase'] in ('checking', 'authorized', 'observing'):
                self.report.update(phase='interrupted', note='服务重启，原驻点观察许可失效')
                self._save()

    def _save(self):
        self.report['updated_at'] = stamp()
        replace_json(self.job.root / self.report['id'] / 'result.json', self.report)
        replace_json(self.latest, self.report)

    def status(self):
        if not self.report or self.report['incident_id'] != self.job.state.get('id'):
            return None
        result = {k: deepcopy(self.report[k]) for k in
                  ('id', 'phase', 'note', 'incident_id', 'groups', 'motion_enabled',
                   'navigation_blockers', 'updated_at') if k in self.report}
        if result['phase'] == 'authorized' and not self._valid_ticket():
            result.update(phase='expired', note='本次只读观察许可已失效')
        return result

    def _valid_ticket(self):
        return (self.ticket is not None and self.ticket['generation'] == self.job.generation
                and self.job.clock() < self.ticket['deadline'])

    def _check(self, reference):
        job = self.job
        mission = job.exploration.status()
        if (job.generation != reference['generation'] or mission['enabled']
                or mission.get('revision') != reference['revision']
                or job.state.get('id') != reference['incident_id']
                or job.state.get('event_sequence') != reference['event_sequence']
                or job.state.get('phase') != 'latched_stop'
                or job.state.get('hard_hold') != 'uncommanded_pose_change'
                or job.state.get('running') or job.state.get('persistence_error')
                or job.state.get('stop_error') or job.state.get('parking_error')
                or job.scan.state.get('review_required') or job.scan.busy()):
            raise ValueError('任务、停止代次或执行状态变化，不能继续驻点观察')

    def _verify_pose(self, state, reference, health):
        self._check(reference)
        if not health['telemetry_ready'] or not health['stationary_base_verified']:
            issues = health['issues'] or ['parking_window_not_yet_verified']
            raise ValueError('驻点停车复核未通过，' + ','.join(issues))
        if not state.get('hardware_owner', {}).get('telemetry_fresh'):
            raise ValueError('硬件遥测已过期')
        if state.get('joint_faults') or state.get('service_blocked'):
            raise ValueError('关节故障或服务检修保护生效')
        if (state.get('manual_calibration', {}).get('active')
                or state.get('operator', {}).get('active') or state['web_control']['active']
                or state['controller']['controller'] != 'offline' or state['agent_run']['running']
                or state.get('limit_selftest', {}).get('running')):
            raise ValueError('检测到接管或其他控制任务')
        pose = fixed_pose(state)
        previous = reference.setdefault('anchor', pose)
        changed = changed_anchor(previous, pose)
        if changed or previous['torque'] != pose['torque']:
            self.report['reference_delta'] = anchor_delta(previous, pose)
            raise ValueError(changed or 'torque_changed')

    async def _parked(self, reference):
        state, rows, health = await self.job.scan.parking_readback()
        self._verify_pose(state, reference, health)
        reference['window'] = rows
        self.report['parking'].append({'at': state['updated_at'], 'samples': len(rows),
                                       'wheels': rows[-1]['wheels'], 'issues': readiness_issues(health)})

    async def _observe(self, reference):
        until = time.monotonic() + 8
        while time.monotonic() < until:
            self._check(reference)
            obs = await self.job.inputs()
            if obs.get('hard_stop'):
                raise ValueError(obs['hard_stop'])
            # Extend the verified window with each distinct hardware sample.
            # Never infer wheel motion or parking from one raw speed register.
            row = wheel_observation(obs['state'])
            previous_rows = reference['window']
            if row['at'] is None or row['at'] < previous_rows[-1]['at']:
                raise ValueError('驻点遥测时间缺失或倒退')
            rows = [r for r in previous_rows if 0 < row['at'] - r['at'] <= 2.5] + [row]
            health = hardware_readiness(obs['state'], parked_history=rows)
            self._verify_pose(obs['state'], reference, health)
            reference['window'] = rows
            previous = reference.get('frames', {})
            frames = self.job.scan.frames
            if (obs['sources_fresh'] and set(frames) == {0, 1, 2}
                    and all(meta['sequence'] > previous.get(c, -1)
                            and -.1 <= time.time() - meta['captured_at'] <= .8
                            for c, (_, meta) in frames.items())):
                reference['frames'] = {c: meta['sequence'] for c, (_, meta) in frames.items()}
                return obs
            await asyncio.sleep(.25)
        raise ValueError('三路共享相机未在预算内取得新帧')

    def _reserve(self, identifier):
        job = self.job
        if self.active or job.starting or (job.task and not job.task.done()):
            raise ValueError('自主任务正在运行或预检')
        job.scan.reserve(identifier)
        self.active = job.starting = True

    def _release(self, identifier):
        self.job.scan.release(identifier)
        self.active = self.job.starting = False

    async def review(self, value):
        if (set(value) != {'confirmed', 'scope', 'incident_id', 'event_sequence', 'authorization'}
                or value['scope'] != 'stationary_mapping' or value['confirmed'] is not True
                or type(value['event_sequence']) is not int or not isinstance(value['incident_id'], str)
                or not isinstance(value['authorization'], str) or not 8 <= len(value['authorization'].strip()) <= 1000):
            raise ValueError('仅接受绑定原停止事件的明确驻点观察授权')
        job = self.job
        reference = dict(incident_id=value['incident_id'], event_sequence=value['event_sequence'],
                         revision=job.exploration.status().get('revision'), generation=job.generation)
        self._check(reference)
        events = job.state.get('events', [])
        if (not events or events[-1].get('sequence') != value['event_sequence']
                or events[-1].get('kind') != 'intervention_required'
                or events[-1].get('reason') != 'uncommanded_pose_change'):
            raise ValueError('未匹配原始停止事件')
        identifier = uuid.uuid4().hex
        self._reserve(identifier)
        self.ticket = None
        try:
            (job.root / identifier).mkdir()
            self.report = dict(id=identifier, **value, phase='checking', started_at=stamp(), groups=0,
                               parking=[], observations=[], motor_commands=0, motion_enabled=False,
                               motion_hold=job.state['hard_hold'], adds_explored_area=False)
            self._save()
            await self._parked(reference)
            await self._observe(reference)
            self.report.update(phase='authorized', note='一次驻点观察已获准，运动保护保留',
                               anchor=reference['anchor'])
            self._save()
            self.ticket = dict(**reference, token=uuid.uuid4().hex, deadline=job.clock()+90)
            return dict(self.status(), review_id=self.ticket['token'], expires_in_s=90)
        except BaseException as exc:
            self.report.update(phase='rejected', note=str(exc)[:240])
            self._save()
            raise
        finally:
            self._release(identifier)

    async def start(self, value):
        if (set(value) != {'profile', 'review_id'} or value['profile'] != 'stationary_mapping'
                or not self._valid_ticket() or value['review_id'] != self.ticket['token']):
            raise ValueError('驻点观察许可不存在、已使用或已失效')
        identifier = self.report['id']
        self._reserve(identifier)
        reference, self.ticket = self.ticket, None
        try:
            self._check(reference)
            self.report.update(phase='observing', note='车载相机正在复核驻点')
            self._save()
            await self._parked(reference)
            for index in range(3):
                obs = await self._observe(reference)
                images = []
                for camera, (raw, meta) in self.job.scan.frames.items():
                    name = f'group-{index}-cam{camera}.jpg'
                    with (self.job.root / identifier / name).open('xb') as f:
                        f.write(raw)
                    images.append(dict(meta, file=name))
                self.report['observations'].append(dict(at=stamp(), photos=images))
                self.report['groups'] += 1
                self._save()
                if index < 2:
                    await asyncio.sleep(.5)
            await self._parked(reference)
            phase, reasons = decision(obs, scanned=True)
            self.report.update(phase='completed', note='驻点观察完成，运动仍锁定', next_decision=phase,
                               decision_reasons=reasons, navigation_blockers=obs['navigation_blockers'],
                               phone=obs.get('phone'), perception=obs.get('perception'), finished_at=stamp())
            self._save()
            return self.status()
        except BaseException as exc:
            self.report.update(phase='interrupted', note=str(exc)[:240])
            self._save()
            raise
        finally:
            self._release(identifier)
