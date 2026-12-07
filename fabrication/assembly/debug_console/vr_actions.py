"""VR speed units and calibrated folded-pose targets; no hardware writes."""
import math

BASE_RAW_100 = 160
BASE_MAX_RAW = 1000
MAX_SCALE = BASE_MAX_RAW / BASE_RAW_100
HOME_ANGLES = {2: -105., 3: 98., 4: 0.}


def speed_limits(runtime):
    maximum = min(BASE_MAX_RAW, runtime.settings.data['wheel_max_raw'])
    radius, track = runtime._wheel_geometry()
    return {'base_raw_100': BASE_RAW_100, 'base_max_raw': maximum,
            'max_scale': maximum / BASE_RAW_100,
            'base_m_s_100': BASE_RAW_100 * 2 * math.pi * radius / 4096,
            'base_m_s_max': maximum * 2 * math.pi * radius / 4096,
            'radius_m': radius, 'track_m': track, 'linear_speed_is_geometry_estimate': True,
            'joint_max_deg_s': 45., 'grip_max_raw_s': 400}


def base_twist(runtime, drive, turn, scale):
    radius, track = runtime._wheel_geometry()
    velocity = BASE_RAW_100 * 2 * math.pi * radius / 4096 * scale
    return -drive * velocity, turn * velocity * 2 / track


def home_targets(runtime, port):
    """Return the observed forward orientation and calibrated compact Z fold.

    Pan/roll use their actual A-card readings, not an assumed raw 2048 zero.
    All coordinates remain tied to the physical bus and saved servo settings.
    The gripper is absent so returning an arm cannot release a held object.
    """
    profile = runtime.kinematic_profile
    captures = [v for k, v in profile.get('powered_reference_captures', {}).items()
                if k.endswith('_a') and v.get('port') == port]
    if len(captures) != 1:
        raise ValueError('缺少此物理手臂已保存的朝前／腕回正姿态卡')
    saved = captures[0].get('positions', {})
    motors = runtime.motors()
    targets = {}
    for i in range(1, 6):
        key = f'{port}:{i}'
        motor = motors.get((port, i))
        entry = profile.get('joints', {}).get(key, {})
        if not motor or any(entry.get(k) != motor[k] for k in ('min', 'max', 'homing_raw')):
            raise ValueError(key + '默认姿势坐标与当前设备不符')
        if i in (1, 5):
            value = saved.get(key)
        else:
            ref = runtime.reference(port, i)
            if not ref:
                raise ValueError(key + '默认姿势缺少运动学参考')
            value = ref['reference_raw'] + (HOME_ANGLES[i] - ref['reference_deg']) * ref['direction'] * 4096 / 360
        if (not isinstance(value, (int, float)) or isinstance(value, bool) or not math.isfinite(value)
                or not motor['min'] <= value <= motor['max']):
            raise ValueError(key + '默认姿势超出已保存行程')
        targets[i] = round(value)
    return targets
