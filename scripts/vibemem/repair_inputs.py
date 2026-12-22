"""Private evaluator inputs. Never mount these in a solver workspace."""
from __future__ import annotations

from hashlib import sha256
from io import BytesIO
import argparse
import json
from pathlib import Path
import re
import tarfile

from ai_repair import schedule
from vmb_inputs import LOCK, TASKS, bounded_read, canonical
from workspace import snapshot, workspace_manifest


def pack(data, dest, indices=None):
    import pyarrow.parquet as pq
    content = bounded_read(data / 'test.parquet', 50_000_000)
    if sha256(content).hexdigest() != LOCK['parquet']:
        raise ValueError('Wrong test table')
    table = pq.read_table(BytesIO(content), columns=['instance_id', 'patch', 'test_patch', 'image_name',
                                                     'FAIL_TO_PASS', 'PASS_TO_PASS'])
    rows = {r['instance_id']: r for r in table.to_pylist()}
    dest.mkdir(exist_ok=True)
    for i, (key, task) in enumerate(TASKS.items()):
        if indices is not None and i not in indices:
            continue
        row = rows[key]
        omitted = []
        files = snapshot(data/'sources'/(key+'.git')/'objects', task['base'], omitted_gitlinks=omitted)
        with tarfile.open(dest/f'{i}.tar', 'x') as tar:
            for name, mode, body in files:
                entry = tarfile.TarInfo(name)
                entry.size, entry.mode = len(body), mode
                tar.addfile(entry, BytesIO(body))
        (dest/f'{i}.json').write_bytes(canonical({**row, 'workspace': workspace_manifest(task['base'], files),
                                                 'omitted': omitted,
                                                 'files': {name: sha256(body).hexdigest() for name, _, body in files}}))
        print(i, flush=True)


def proposals(solvers, dest, batch, indices=None):
    from base64 import b64encode
    if not re.fullmatch('g(?:0[0-9]|1[0-4])', batch):
        raise ValueError('Unknown solver')
    name = 'follow-up.json' if int(batch[1:]) >= 12 else 'ledger.json'
    ledger = json.loads(bounded_read(solvers/name, 1_000_000))
    for row in ledger:
        if row['batch'] != batch:
            continue
        i = row['index']
        if indices is not None and i not in indices:
            continue
        if (batch, row['arm']) != schedule(i, int(batch[1:]) // 3):
            raise ValueError('Assignment changed')
        folder = solvers/batch/str(i)
        if sha256(bounded_read(folder/'task.json', 150_000)).hexdigest() != row['input']:
            raise ValueError('Task changed')
        meta = json.loads((dest/f'{i}.json').read_bytes())
        if meta['workspace']['digest'] != row['source'] or row['id'] != meta['instance_id']:
            raise ValueError('Base changed')
        root = folder/'src'
        previous = meta['files'].copy()
        changes = {}
        if root.is_symlink() or root.resolve() != root.absolute():
            raise ValueError('Unexpected solver root')
        for path in sorted(root.rglob('*')):
            if path.is_symlink() or getattr(path, 'is_junction', lambda: False)():
                raise ValueError('Linked candidate')
            if not path.is_file():
                continue
            name = path.relative_to(root).as_posix()
            body = bounded_read(path, 33_554_432)
            if sha256(body).hexdigest() != previous.pop(name, None):
                changes[name] = b64encode(body).decode()
        if previous:
            raise ValueError('Unexpected deletion')
        out = {**row, 'changes': changes}
        if not changes:
            print(i, 'missing', flush=True)
            continue
        output = dest/f'{i}-{batch}.json'
        if output.exists():
            if output.read_bytes() != canonical(out):
                raise ValueError('Changed proposal')
        else:
            with output.open('xb') as f:
                f.write(canonical(out))
        print(i, list(changes), flush=True)


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('data', type=Path)
    parser.add_argument('dest', type=Path)
    parser.add_argument('--batch')
    parser.add_argument('--indices', nargs='+', type=int)
    args = parser.parse_args()
    if args.batch:
        proposals(args.data.resolve()/'solvers', args.dest, args.batch, args.indices)
    else:
        pack(args.data, args.dest, args.indices)
