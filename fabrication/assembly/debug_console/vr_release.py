"""Content-based version for the VR page and every script it runs."""
import hashlib
from pathlib import Path

FILES = ('vr.html', 'vr.css', 'vr-mapping.js', 'vr-controls.js', 'vr-model.js',
         'vr-preview.js', 'vr-update.js', 'vr.js')


def read_bundle(root):
    root = Path(root)
    def signature():
        return [(name, (root/name).stat().st_mtime_ns, (root/name).stat().st_size) for name in FILES]
    for _ in range(3):
        before = signature()
        data = {name: (root/name).read_bytes() for name in FILES}
        if signature() == before:
            hashes = {name: hashlib.sha256(value).hexdigest() for name, value in data.items()}
            fingerprint = '\n'.join(name + ':' + hashes[name] for name in FILES)
            version = hashlib.sha256(fingerprint.encode('utf-8')).hexdigest()[:16]
            return data, {'schema': 1, 'version': version, 'assets': hashes}
    raise RuntimeError('VR页面正在更新，请稍后重试')


def release(root):
    return read_bundle(root)[1]


def page(root):
    data, manifest = read_bundle(root)
    html = data['vr.html'].decode('utf-8-sig').replace('__VR_RELEASE__', manifest['version'])
    return html, manifest
