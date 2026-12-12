#!/usr/bin/env python3
"""Switch a staged Web build on the same filesystem as the local Hub."""
import ctypes
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys

stage, rev, old_entry, new_entry, expected_hub = sys.argv[1:]
root = Path.home() / '.local/share/hapi'
live = (root / 'current').resolve(strict=True)
if not re.fullmatch('[a-f0-9]{40}', rev) or not re.fullmatch('hub-[0-9a-f]{12}', expected_hub):
    raise ValueError('Invalid release identifier')
if live != root / 'releases' / expected_hub:
    raise RuntimeError('Hub version changed')

dst = live / 'web/dist'
candidate = Path(stage).resolve(strict=True) / 'web/dist'
for folder, entry in ((dst, old_entry), (candidate, new_entry)):
    if not re.fullmatch(r'index-[A-Za-z0-9_-]+\.js', entry) or not (folder / 'assets' / entry).is_file():
        raise ValueError('Missing Web entry')
    if f'src="/assets/{entry}"' not in (folder / 'index.html').read_text():
        raise ValueError('Unexpected Web build')

bundle = root / 'releases' / ('web-' + rev[:12])
bundle.mkdir()
shutil.copytree(candidate, bundle / 'dist', copy_function=os.link)
# An open tab may still request lazy chunks from the preceding release.
# Write the manifest before importing any of those chunks.
assets = sorted(str(p.relative_to(candidate)) for p in (candidate / 'assets').rglob('*') if p.is_file())
(bundle / 'assets.json').write_text(json.dumps(assets))
manifest = dst.resolve().parent / 'assets.json'
outgoing = set(json.loads(manifest.read_text())) if manifest.is_file() else None
for file in (dst / 'assets').rglob('*'):
    relative = file.relative_to(dst)
    if outgoing is not None and str(relative) not in outgoing:
        continue
    other = bundle / 'dist' / relative
    if file.is_file() and not other.exists():
        other.parent.mkdir(parents=True, exist_ok=True)
        os.link(file, other)
(bundle / 'DEPLOYED_COMMIT').write_text(rev + '\n')

link = dst.with_name('.web-dist-switch-' + rev[:12])
link.symlink_to(bundle / 'dist', target_is_directory=True)
libc = ctypes.CDLL(None, use_errno=True)
# renameat2(AT_FDCWD, link, AT_FDCWD, dst, RENAME_EXCHANGE)
if libc.renameat2(-100, os.fsencode(link), -100, os.fsencode(dst), 2):
    raise OSError(ctypes.get_errno(), 'Atomic Web directory exchange failed')
link.rename(bundle / 'previous-dist')
print('Published Web', dst.resolve(), flush=True)
prune = Path(__file__).with_name('prune-hapi-releases.py')
subprocess.run([sys.executable, str(prune), '--web-only', '--apply'], check=True)
