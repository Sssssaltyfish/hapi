#!/usr/bin/env python3
"""After a successful rollout, keep the live release and its direct rollback targets."""
import argparse
import os
from pathlib import Path
import re
import shutil
from urllib.request import urlopen

root = Path.home() / '.local/share/hapi'
releases = root / 'releases'
clients = root / 'cli-releases'
backups = root / 'backups'
revision = '[0-9a-f]{12}'


def checked(path, parent, pattern):
    if path.parent != parent or not re.fullmatch(pattern, path.name) or path.resolve(strict=True) != path:
        raise ValueError(f'Unexpected release path: {path}')
    return path


def live_targets():
    hub = checked((root / 'current').resolve(strict=True), releases, 'hub-' + revision)
    cli = checked((root / 'cli-current').resolve(strict=True), clients, revision)
    return hub, cli, (hub / 'web/dist').resolve(strict=True)


def web_bundle(dist):
    if dist.name != 'dist' or not (dist / 'index.html').is_file():
        raise ValueError(f'Invalid web build: {dist}')
    return checked(dist.parent, releases, 'web-' + revision)


def named(parent, pattern, cutoff):
    # A staged release awaiting activation can be newer than the live build.
    return {checked(p, parent, pattern) for p in parent.iterdir()
            if re.fullmatch(pattern, p.name) and p.is_dir() and p.stat().st_mtime_ns <= cutoff}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--apply', action='store_true')
    parser.add_argument('--web-only', action='store_true')
    args = parser.parse_args()
    hub, cli, dist = live_targets()
    snapshot = checked(backups / ('upgrade-' + hub.name[4:]), backups, 'upgrade-' + revision)
    previous = checked(Path((snapshot / 'previous-hub').read_text().strip()), releases, 'hub-' + revision)
    old_cli = checked(Path((snapshot / 'previous-cli').read_text().strip()), clients, revision)
    keep = {hub, cli, snapshot, previous, old_cli}
    for item in (hub, previous):
        if (item / 'web/dist').is_symlink():
            keep.add(web_bundle((item / 'web/dist').resolve(strict=True)))
    older = None
    if dist.parent in keep:
        rollback = dist.parent / 'previous-dist'
        if rollback.is_symlink():
            last_web = web_bundle(rollback.resolve(strict=True))
            keep.add(last_web)
            older = last_web / 'previous-dist'
        elif not (rollback / 'index.html').is_file():
            raise ValueError('No web rollback build')
    def stamp(path):
        marker = path / 'DEPLOYED_COMMIT'
        return (marker if marker.exists() else path).stat().st_mtime_ns

    candidates = named(releases, 'web-' + revision, stamp(dist.parent if dist.parent in keep else hub))
    if not args.web_only:
        candidates |= named(releases, 'hub-' + revision, stamp(hub)) | named(clients, revision, stamp(cli))
        candidates |= named(backups, 'upgrade-' + revision, stamp(snapshot))
    remove = candidates - keep
    for entry in keep:
        print('keep', entry.relative_to(root))
    print('obsolete', len(remove), flush=True)
    if not args.apply:
        return
    port = int(os.environ.get('HAPI_LISTEN_PORT', '3006'))
    with urlopen(f'http://127.0.0.1:{port}/index.html', timeout=5) as response:
        if response.read() != (dist / 'index.html').read_bytes():
            raise RuntimeError('Hub is not serving the selected build')
    with urlopen(f'http://127.0.0.1:{port}/health', timeout=5) as response:
        if response.status != 200:
            raise RuntimeError('Hub not ready')
    for entry in remove:
        if entry.is_mount() or any((entry / name).exists() for name in ('.git', '.hapi')):
            raise RuntimeError(f'Unexpected contents in {entry}')
    bun = root / 'build-tools/bun/bin/bun'
    if not remove.isdisjoint(bun.resolve().parents):
        raise RuntimeError('Detach the shared Bun executable before pruning')
    # An older runner or a separately installed tool may still be using a release.
    for proc in Path('/proc').glob('[0-9]*'):
        for field in ('cwd', 'exe'):
            try:
                ref = Path(os.readlink(proc / field))
            except OSError:
                continue
            if not remove.isdisjoint(ref.parents) or ref in remove:
                raise RuntimeError(f'{proc.name} uses {ref}')
    if older and older.is_symlink() and older.resolve().parent in remove:
        older.unlink()
    elif older and older.is_dir() and not older.is_symlink() and (older / 'index.html').is_file():
        shutil.rmtree(older)
    start = shutil.disk_usage(root).free
    for entry in sorted(remove):
        if live_targets() != (hub, cli, dist):
            raise RuntimeError('Deployment changed during cleanup')
        if entry.is_dir():
            shutil.rmtree(entry)
    print('filesystem free space change (bytes)', shutil.disk_usage(root).free - start)


if __name__ == '__main__':
    main()
