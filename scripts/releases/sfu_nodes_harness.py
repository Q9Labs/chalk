"""The git history, fake nodes and certificates the sfu_nodes tests run against."""
import hashlib
import json
import subprocess
import tempfile
import unittest
from pathlib import Path

import sfu_nodes


def git(root, *args):
    return subprocess.run(['git', '-C', str(root), *args], capture_output=True, text=True, check=True).stdout.strip()


class Repository:
    """A history shaped like master: commits that touch the SFU source between commits that do not."""

    def __init__(self, root):
        self.root = Path(root)
        self.root.mkdir(parents=True, exist_ok=True)
        git(self.root, 'init', '-q', '-b', 'master')
        git(self.root, 'config', 'user.email', 'test@example.com')
        git(self.root, 'config', 'user.name', 'test')
        (self.root / 'apps/api/internal/adapters/chalksfu').mkdir(parents=True)
        (self.root / 'features/media/sfu').mkdir(parents=True)
        self.n = 0

    def commit(self, path, text=None):
        self.n += 1
        target = self.root / path
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_text(text if text is not None else f'change {self.n}\n')
        git(self.root, 'add', '-A')
        git(self.root, 'commit', '-q', '-m', f'change {self.n}')
        return git(self.root, 'rev-parse', 'HEAD')

    def sfu(self):
        return self.commit('features/media/sfu/internal/offer.go')

    def other(self):
        return self.commit('apps/web/page.ts')

    def fleet(self, minimum):
        return self.commit(sfu_nodes.FLEET_SOURCE, f'const (\n\tminNodeProtocol = {minimum}\n)\n')

    def worker(self, name='worker.go'):
        """A change to a package the capture worker builds from."""
        self.commit('apps/api/cmd/recorder-capture/main.go', 'package main\n\nimport (\n\tworker "github.com/q9labs/chalk/apps/api/internal/recorderworker"\n)\n')
        self.commit('apps/api/internal/recorderworker/protocol.go', 'package recorderworker\n\nimport "github.com/q9labs/chalk/features/media/sfu/protocol"\n')
        return self.commit(f'apps/api/internal/recorderworker/{name}')


class RunHarness(unittest.TestCase):
    """A repository with SFU history, nodes whose readyz reads a state file and a deploy that moves them."""

    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.root = Path(directory.name)
        self.repo = Repository(self.root / 'repo')
        self.repo.fleet(2)
        self.old = self.repo.sfu()
        self.new = self.repo.sfu()
        self.head = self.repo.other()
        self.private = self.root / 'private'
        self.private.mkdir()
        self.state = self.root / 'state'
        self.state.mkdir()
        self.calls = self.root / 'calls'
        # The fake readyz reads the node's state from a file; the fake deploy records the call and, unless told to fail, moves the node to the release.
        self.readyz = self.script('readyz', f'#!/bin/sh\nf={self.state}/"$2"\n[ -f "$f" ] || {{ echo "tunnel closed" >&2; exit 1; }}\ncat "$f"\n')
        self.deploy = self.script(
            'deploy',
            f'#!/bin/sh\necho "$@" >> {self.calls}\n[ -f {self.state}/refuse-deploy ] && exit 75\n[ -f {self.state}/fail-deploy ] && exit 7\n[ -f {self.state}/stuck ] && exit 0\n'
            f'printf \'{{"revision":"{self.head}","protocol":2}}\' > {self.state}/"$2"\n',
        )

    def script(self, name, body):
        path = self.root / name
        path.write_text(body)
        path.chmod(0o755)
        return str(path)

    def node(self, address, revision, protocol=2, worker=None):
        ready = {'revision': revision, 'protocol': protocol}
        if worker is not None:
            ready['captureWorker'] = worker
        (self.state / address).write_text(json.dumps(ready))

    def capture_on(self):
        """The bundle installs the worker and holds each node's identity. The fake deploy brings the worker to the head
        with the bundle's identity, and the SFU too unless --worker-only; a worker-exit file makes the started worker exit.
        Like the real one, --worker-only takes the worker off an SFU that opens no tap the bundle's worker reads and exits 3."""
        (self.private / 'capture.conf').write_text('CONTROL_PLANE_URL=https://control.invalid\n')
        for node in range(1, 5):
            (self.private / f'capture-worker-sfu-{node}.crt').write_text(f'identity of sfu-{node}\n')
        self.worker = self.repo.worker()
        self.head = self.repo.other()
        self.script('deploy', f'''#!/usr/bin/env python3
import json, sys
from pathlib import Path
sys.path.insert(0, {str(Path(__file__).parent)!r})
from sfu_nodes_harness import worker_running
environment, address, *flags = sys.argv[1:]
with open({str(self.calls)!r}, 'a') as calls:
    calls.write(' '.join(sys.argv[1:]) + '\\n')
state, private = Path({str(self.state)!r}), Path({str(self.private)!r})
ready = json.loads((state / address).read_text())
if '--worker-only' in flags and 'CAPTURE_TAP=on' in (private / 'capture.conf').read_text().splitlines() and not ready.get('captureWorker', {{}}).get('sfuCaptureTap'):
    (state / address).write_text(json.dumps({{**ready, 'captureWorker': {{'installed': False, 'sfuCaptureTap': False}}}}))
    sys.exit(3)
if '--worker-only' not in flags:
    ready.update(revision={self.head!r}, protocol=2)
node = next(line.split()[1] for line in (private / 'nodes').read_text().splitlines() if line.split()[:1] == [address])
exit_status = int((state / 'worker-exit').read_text()) if (state / 'worker-exit').exists() else 0
ready['captureWorker'] = worker_running(private, node, {self.head!r}) if exit_status == 0 else {{'installed': True, 'revision': '', 'state': 'failed', 'exitStatus': exit_status, 'certificate': ''}}
(state / address).write_text(json.dumps(ready))
''')

    def running(self, node, revision):
        return worker_running(self.private, node, revision)

    def nodes(self, text):
        (self.private / 'nodes').write_text(text)

    def run_command(self, command, **options):
        return sfu_nodes.run(command, 'production', self.head, repository=self.repo.root, directory=self.private, readyz=self.readyz, deploy=self.deploy, **options)

    def deployed(self):
        return self.calls.read_text().splitlines() if self.calls.exists() else []


def worker_running(private, node, revision):
    """What readyz reports for a worker that runs revision with the bundle's identity for node."""
    certificate = hashlib.sha256((private / f'capture-worker-{node}.crt').read_bytes()).hexdigest()
    return {'installed': True, 'revision': revision, 'state': 'active', 'exitStatus': 0, 'certificate': certificate, 'sfuCaptureTap': True}


def issue_certificate(directory, name, days):
    """A self-signed P-256 certificate and key valid for days."""
    subprocess.run(
        ['openssl', 'req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:P-256', '-nodes', '-subj', '/CN=test', '-days', str(days), '-keyout', str(directory / name.replace('.crt', '.key')), '-out', str(directory / name)],
        check=True,
        capture_output=True,
    )

