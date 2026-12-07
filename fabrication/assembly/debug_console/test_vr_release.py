"""Release identity and HTTP freshness; no robot connections."""
import re
from pathlib import Path

import pytest
from fastapi.testclient import TestClient

from fabrication.assembly.debug_console import vr_release


def bundle(tmp_path):
    source=Path(__file__).parent/'platform_static'
    for name in vr_release.FILES:(tmp_path/name).write_bytes((source/name).read_bytes())
    return tmp_path


def test_release_is_stable_and_covers_every_loaded_asset(tmp_path):
    root=bundle(tmp_path)
    html,manifest=vr_release.page(root)
    assert vr_release.release(root)==manifest
    assert re.fullmatch('[a-f0-9]{16}',manifest['version'])
    assert '__VR_RELEASE__' not in html
    sources=re.findall(r'(?:src|href)="(/assets/vr[^\"]+)"',html)
    assert len(sources)==7
    assert all('?v='+manifest['version'] in src for src in sources)
    assert 'content="'+manifest['version']+'"' in html
    assert set(manifest['assets'])==set(vr_release.FILES)


@pytest.mark.parametrize('name',vr_release.FILES)
def test_any_vr_asset_change_including_worker_dependencies_changes_release(tmp_path,name):
    root=bundle(tmp_path)
    before=vr_release.release(root)
    with (root/name).open('ab') as stream:stream.write(b'\n/* changed */\n')
    after=vr_release.release(root)
    assert before['version']!=after['version'] and before['assets'][name]!=after['assets'][name]


def test_version_route_and_versioned_page_never_cache_or_expose_project_metadata(monkeypatch,tmp_path):
    from fabrication.assembly.debug_console import platform_app as app
    monkeypatch.setattr(app,'STATIC',bundle(tmp_path))
    client=TestClient(app.app)  # No lifespan: this endpoint only reads static files.
    manifest=client.get('/api/platform/vr-version')
    page=client.get('/vr/')
    assert manifest.status_code==page.status_code==200
    assert manifest.headers['cache-control']==page.headers['cache-control']=='no-store'
    assert set(manifest.json())=={'schema','version','assets'}
    assert page.headers['x-xlerobot-vr-version']==manifest.json()['version']
    assert page.headers['permissions-policy']=='xr-spatial-tracking=(self)'
    for asset in ('vr.js','vr-update.js','vr-preview.js'):
        response=client.get('/assets/'+asset+'?v='+manifest.json()['version'])
        assert response.status_code==200 and response.headers['cache-control']=='no-store'


def test_missing_or_mid_update_bundle_returns_retryable_error(monkeypatch,tmp_path):
    from fabrication.assembly.debug_console import platform_app as app
    monkeypatch.setattr(app,'STATIC',bundle(tmp_path))
    (tmp_path/'vr.js').unlink()
    client=TestClient(app.app)
    for path in ('/vr/','/api/platform/vr-version'):
        response=client.get(path)
        assert response.status_code==503 and '正在更新' in response.json()['detail']
