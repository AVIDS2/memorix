"""Linux-only offline evaluator. Use a disposable evaluator VM without credentials.
No command comes from the task table or agent. Score controls before interpreting edits.
"""
import argparse
from base64 import b64decode
from concurrent.futures import ThreadPoolExecutor
import hashlib
import json
from pathlib import Path
import os
import re
import shutil
import subprocess
import tarfile
import tempfile
import time

from ai_repair import schedule
from vmb_inputs import TASKS, canonical

KEYS = list(TASKS)
JEST = {0, 3, 4, 5, 8, 11, 16, 18}
MOCHA = {
    1: ['test'],
    6: [],  # Invoked via node, as the pilot dependencies have no Linux .bin link.
    7: ['tests/lib/rules/**/*.js'],
    9: ['!(node_modules)/**/*.test.js', '--recursive'],
    10: ['-r', '@babel/register', '-r', '@babel/polyfill', 'test/parser.test.js'],
    13: ['tests/', '--invert', '--grep', 'should throw an error when including a file that .*undefined macro'],
    14: ['--timeout', '10000', '-r', 'ts-node/register', 'test/**/*.spec.ts'],
    15: ['--recursive'],
    17: ['test/cases/no-export/no-export.spec.js'],
    19: ['--recursive', '--ui', 'tdd', 'test/'],
}


def command(i):
    if i == 8:
        return ['jest', '--runInBand', '--no-colors', '--json', '--runTestsByPath',
                'test/export/StructureDefinitionExporter.test.ts', 'test/fhirtypes/ElementDefinition.assignValue.test.ts']
    if i in JEST:
        return ['jest', '--runInBand', '--no-colors', '--verbose', '--json']
    if i == 6:
        return ['node', './node_modules/mocha/bin/_mocha', '--no-config', '--no-package',
                '--reporter', 'json', 'test/*.js']
    if i in MOCHA:
        return ['_mocha', '--reporter', 'json', *MOCHA[i]]
    if i == 2:
        return ['tap', '-j2', '--no-coverage', '--reporter=classic', 'test/*.test.js']
    if i == 12:
        return ['vitest', 'run', '--no-color', '--reporter=json', '--threads=false']
    if i == 20:
        return ['ava', '--verbose', '--serial', 'test/get-config.test.js',
                '--match', '!Throw an Error if one of the shareable config cannot be found']
    raise ValueError(i)


def runtime(root, node):
    for name in ['bin', 'proc', 'tmp', 'dev', 'home', 'etc']:
        (root / name).mkdir()
    shutil.copyfile(node, root / 'bin/node')
    (root / 'bin/node').chmod(0o755)
    for binary in ['/usr/bin/setpriv', '/bin/sh', '/usr/bin/env', '/lib64/ld-linux-x86-64.so.2',
                   '/usr/bin/find', '/usr/bin/dirname', '/usr/bin/sed', '/usr/bin/uname',
                   '/usr/bin/git', '/lib/x86_64-linux-gnu/libacl.so.1', '/lib/x86_64-linux-gnu/libselinux.so.1',
                   '/lib/x86_64-linux-gnu/libpcre2-8.so.0', '/lib/x86_64-linux-gnu/libz.so.1'] + [
        '/lib/x86_64-linux-gnu/' + so for so in ('libdl.so.2', 'libstdc++.so.6', 'libm.so.6',
        'libgcc_s.so.1', 'libpthread.so.0', 'libc.so.6', 'libcap-ng.so.0')]:
        target = root / binary[1:]
        target.parent.mkdir(exist_ok=True, parents=True)
        shutil.copyfile(binary, target)
        target.chmod(0o755)
    for tool in ('git-upload-pack', 'git-receive-pack'):
        (root / 'usr/bin' / tool).symlink_to('git')
    (root/'etc/passwd').write_text('root:x:0:0:runner:/home:/bin/sh\n')
    (root/'etc/hosts').write_text('127.0.0.1 localhost\n::1 localhost\n')


# All mounts live in a private mount namespace, with a new PID namespace and no outside network.
LAUNCH = r'''
set -eu
mount --make-rprivate /
mount -t proc -o nosuid,nodev,noexec proc proc
for device in null zero random urandom; do
  touch "dev/$device"
  mount --bind "/dev/$device" "dev/$device"
done
ip link set lo up 2>/dev/null || true
exec chroot . /usr/bin/setpriv --bounding-set=-all --no-new-privs /bin/sh -c 'cd "/$1"; shift; exec "$@"' runner "$@"
'''


def execute(root, project, i, args):
    env = {'PATH': '/usr/sbin:/usr/bin:/bin', 'HOME': '/home', 'LANG': 'C.UTF-8',
           'TZ': 'UTC', 'NODE_ENV': 'test', 'CI': 'true', 'NO_COLOR': '1', 'TMPDIR': '/tmp',
           'NODE_OPTIONS': '--max-old-space-size=1536'}
    if i == 14:
        env['TS_NODE_PROJECT'] = 'test/tsconfig.json'
    if i == 20:
        env.update(GIT_AUTHOR_NAME='Test', GIT_AUTHOR_EMAIL='test@example.invalid',
                   GIT_COMMITTER_NAME='Test', GIT_COMMITTER_EMAIL='test@example.invalid',
                   GIT_CONFIG_COUNT='1', GIT_CONFIG_KEY_0='init.defaultBranch', GIT_CONFIG_VALUE_0='master')
    cmd = ['timeout', '-k', '5', '210', 'prlimit', '--nofile=2048', '--fsize=67108864',
           'unshare', '-Urnmpf', '--kill-child', 'sh', '-c', LAUNCH, 'launcher', project,
           '/bin/node' if args[0] == 'node' else './node_modules/.bin/' + args[0], *args[1:]]
    with tempfile.TemporaryFile() as out, tempfile.TemporaryFile() as err:
        p = subprocess.run(cmd, cwd=root, env=env, stdin=subprocess.DEVNULL, stdout=out, stderr=err, timeout=225)
        out.seek(0)
        err.seek(0)
        return p.returncode, out.read(48_000_000), err.read(10_000_000)


def apply(root, patch):
    subprocess.run(['git', 'apply', '--whitespace=nowarn', '-'], input=patch.encode(), cwd=root,
                   env={'PATH': '/usr/bin:/bin', 'GIT_CONFIG_NOSYSTEM': '1', 'HOME': '/nonexistent'},
                   check=True, capture_output=True, timeout=20)


def restore(data, env, root, i, run):
    meta = json.loads((data / f'{i}.json').read_bytes())
    if meta['instance_id'] != KEYS[i] or meta['workspace']['base'] != TASKS[KEYS[i]]['base']:
        raise ValueError('Task or revision differs')
    src = env / str(i)
    project = (src / 'ready').read_text().strip()
    if not re.fullmatch(r'[\w.-]+', project) or project.startswith('.'):
        raise ValueError('Invalid workspace')
    work = root / project
    work.mkdir()
    with tarfile.open(data / f'{i}.tar') as tar:
        seen = set()
        for entry in tar:
            if not entry.isfile() or entry.name in seen or entry.name not in meta['files']:
                raise ValueError('Unexpected source entry')
            tar.extract(entry, work, filter='data')
            if hashlib.sha256((work / entry.name).read_bytes()).hexdigest() != meta['files'][entry.name]:
                raise ValueError('Changed source file')
            seen.add(entry.name)
        if seen != meta['files'].keys():
            raise ValueError('Missing files')
    if run not in ('base', 'reference'):
        proposal = json.loads((data / f'{i}-{run}.json').read_bytes())
        if (proposal['id'] != KEYS[i] or proposal['source'] != meta['workspace']['digest']
                or (run, proposal['arm']) != schedule(i, int(run[1:]) // 3)):
            raise ValueError('Wrong proposal')
        if not proposal['changes']:
            raise ValueError('No proposal')
        for name, encoded in proposal['changes'].items():
            path = work / name
            if (Path(name).is_absolute() or '..' in Path(name).parts
                    or not path.resolve().is_relative_to(work) or path.suffix.lower() not in ('.ts','.js','.tsx','.jsx','.mjs','.cjs')
                    or re.search(r'(^|/)(\.git|node_modules|tests?|__tests__|fixtures?|specs?)(/|$)|\.(?:spec|test)\.', name, re.I)):
                raise ValueError('Change outside implementation: ' + name)
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_bytes(b64decode(encoded, validate=True))
    apply(work, meta['test_patch'])
    if run == 'reference':
        apply(work, meta['patch'])
    runtime(root, env / ('node20' if i in {1, 10, 16, 17} else 'node16'))
    deps = src / ('pilot' if i == 6 else 'deps')
    subprocess.run(['cp', '-a', '--reflink=auto', str(deps)+'/.', str(work)], check=True)
    return project


def run_one(data, env, logs, i, run):
    started = time.monotonic()
    prefix = logs / f'{i}-{run}'
    try:
        with tempfile.TemporaryDirectory(dir=env) as tmp:
            root = Path(tmp)
            project = restore(data, env, root, i, run)
            if i == 0:
                code, out, err = execute(root, project, i, ['gulp', 'build'])
            if i != 0 or code == 0:
                code, out, err = execute(root, project, i, command(i))
            prefix.with_suffix('.out').write_bytes(out)
            prefix.with_suffix('.err').write_bytes(err)
        state = dict(code=code, stdout=len(out), stderr=len(err))
    except Exception as exc:
        state = dict(error=type(exc).__name__, detail=str(exc)[:180])
    state['seconds'] = round(time.monotonic() - started, 2)
    prefix.with_suffix('.json').write_bytes(canonical(state))
    print(i, run, state, flush=True)
    return 'code' in state and 0 <= state['code'] < 124


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    for key in ('data','env','logs'):
        parser.add_argument(key, type=Path)
    parser.add_argument('--indices', nargs='+', type=int, default=list(range(21)))
    parser.add_argument('--runs', nargs='+', default=['base','reference'])
    parser.add_argument('--workers', type=int, default=2)
    args = parser.parse_args()
    if (len(set(args.indices)) != len(args.indices) or len(set(args.runs)) != len(args.runs)
            or any(i not in range(len(KEYS)) for i in args.indices)
            or any(r not in ('base', 'reference') and not re.fullmatch(r'g(?:0[0-9]|1[0-4])', r)
                   for r in args.runs)):
        parser.error('Expected unique valid indices and runs')
    jobs = [(i, r) for i in args.indices for r in args.runs if r in ('base', 'reference')
            or r in [schedule(i, g)[0] for g in range(5)]]
    if not jobs:
        parser.error('No matching assignments')
    args.logs.mkdir(parents=True, exist_ok=False, mode=0o700)
    with ThreadPoolExecutor(args.workers) as pool:
        valid = list(pool.map(lambda job: run_one(args.data, args.env.resolve(), args.logs, *job), jobs))
    raise SystemExit(int(not all(valid)))
