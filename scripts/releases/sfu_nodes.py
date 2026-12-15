"""Chalk SFU nodes at a release: bring each node to the release's SFU source before the API deploys.

The managed release deploys the API, Sync and web, never the nodes, and the wire-protocol placement guard only
protects a field someone remembered to version. So the deploy-managed job runs `deploy` here first: a node is
replaced only when its build lacks the SFU source the release ships, and the job fails, before the API deploys,
when a node cannot be reached or is still behind afterwards. Nodes move forward only: a node already past the
release (a rollback, or an older held release) stays, because an older API places on a newer node.

  sfu_nodes.py check  --environment production --target-sha SHA   reads every node, changes nothing; fails if one cannot be read
  sfu_nodes.py deploy --environment production --target-sha SHA   deploys the nodes that are behind, then requires none is

The node list is `nodes` in $CHALK_SFU_PRIVATE_DIR/<environment>: one address per line, optionally followed by the
node's ID, `#` comments, in the order to upgrade (primary first). A node reports the commit it was built from on
/readyz as `revision`. A fleet whose standing nodes the window controller keeps (CHALK_SFU_STANDING_REGIONS) has no
static node to deploy: its list is the single line `none`, so an empty or truncated list still fails.

With capture.conf the worker beside each node is reconciled too: one that is missing, not running, started with another
identity than the bundle's, or built before the last change to its source (every package of this repository that
apps/api/cmd/recorder-capture builds from) is behind. A current SFU gets only its worker redeployed (deploy --worker-only),
so fixing a worker never rebuilds or restarts an SFU. One that opens no capture tap the bundle's worker reads keeps none."""
import hashlib
import argparse
import json
import os
import re
import subprocess
import sys
from dataclasses import dataclass
from pathlib import Path

SFU_DIRECTORY = Path(__file__).resolve().parents[2] / 'infrastructure' / 'sfu'
REPOSITORY = SFU_DIRECTORY.parents[1]
# What the API and the SDK talk to. Node templates in infrastructure/sfu change nothing the API sends, so they stay out:
# an edit there must not restart a node.
SFU_SOURCE = 'features/media/sfu'
# Gate scripts, tests and notes beside it are not in the node's binary either.
SFU_NOT_SOURCE = [f':(exclude){SFU_SOURCE}/scripts', ':(exclude,glob)**/*_test.go', ':(exclude,glob)**/*.md']
FLEET_SOURCE = 'apps/api/internal/adapters/chalksfu/fleet.go'
MIN_PROTOCOL = re.compile(r'^\s*minNodeProtocol\s*=\s*(\d+)\s*$', re.MULTILINE)
COMMIT = re.compile(r'[0-9a-f]{40}')
# The Go modules of this repository that the capture worker builds from, and where each lives.
MODULES = {'github.com/q9labs/chalk/apps/api': 'apps/api', 'github.com/q9labs/chalk/features/media/sfu/protocol': 'features/media/sfu/protocol'}
WORKER_MAIN = 'apps/api/cmd/recorder-capture'
WORKER_BUILD = ['apps/api/go.mod', 'apps/api/go.sum', 'features/media/sfu/protocol/go.mod', 'infrastructure/sfu/Dockerfile.capture']
GO_IMPORT = re.compile(r'^\s*(?:import\s+)?(?:[\w.]+\s+)?"(github\.com/q9labs/chalk/[^"]+)"\s*$')
# The deploy waits for the node to drain on its own; this bounds the run, not the drain.
READYZ_SECONDS = 90


# The whole node list of a fleet whose standing nodes the window controller keeps and replaces blue/green.
NO_STATIC_NODES = 'none'


class NodeError(Exception):
    """A node could not be read or brought to the release; the message names the node."""


class NodeRefused(NodeError):
    """A node deploy refused right before its drain because classes are live (SFU_BEFORE_DRAIN): that node drained
    nothing, and the run stops before the next node."""


# What infrastructure/sfu/deploy exits with when SFU_BEFORE_DRAIN refused (main returns it too) and when it took a worker off a tap-less SFU.
REFUSED_STATUS, TAPLESS_STATUS = 75, 3
REVOKED_STATUS = 78  # a worker the control plane revoked exits so (recorderworker.ExitWorkerRevoked) and stays down


def git(repository, *args, check=True):
    return subprocess.run(['git', '-C', str(repository), *args], capture_output=True, text=True, check=check)


def source_commit(repository, target_sha):
    """The last commit at or before the target that changed the SFU source."""
    commit = git(repository, 'log', '-1', '--format=%H', target_sha, '--', SFU_SOURCE, *SFU_NOT_SOURCE).stdout.strip()
    if not commit:
        raise NodeError(f'{target_sha} has no commit that touches {SFU_SOURCE}')
    return commit


def worker_packages(repository, target_sha):
    """The directories of the packages recorder-capture builds from at the target: its main package and every package of
    this repository it imports, directly or not, read from the import lines of the non-test Go files."""
    imports = {}
    found = git(repository, 'grep', '-I', '--no-color', '-E', '"github\\.com/q9labs/chalk/', target_sha, '--', '*.go', ':(exclude,glob)**/*_test.go', check=False)
    for line in found.stdout.splitlines():
        path, _, text = line.removeprefix(f'{target_sha}:').partition(':')
        found_import = GO_IMPORT.match(text)
        if found_import:
            imports.setdefault(os.path.dirname(path), set()).add(found_import[1])
    packages, pending = set(), [WORKER_MAIN]
    while pending:
        directory = pending.pop()
        if directory in packages:
            continue
        packages.add(directory)
        for imported in imports.get(directory, ()):
            for module, root in MODULES.items():
                if imported == module or imported.startswith(module + '/'):
                    pending.append(root + imported[len(module):])
    return sorted(packages)


def worker_source_commit(repository, target_sha):
    """The last commit at or before the target that changed what the capture worker image is built from."""
    paths = [f':(glob){directory}/*' for directory in worker_packages(repository, target_sha)] + WORKER_BUILD
    commit = git(repository, 'log', '-1', '--format=%H', target_sha, '--', *paths, ':(exclude,glob)**/*_test.go', ':(exclude,glob)**/*.md').stdout.strip()
    if not commit:
        raise NodeError(f'{target_sha} has no commit that touches the capture worker')
    return commit


def minimum_protocol(repository, target_sha):
    """The lowest wire protocol the API at the target sends to."""
    text = git(repository, 'show', f'{target_sha}:{FLEET_SOURCE}').stdout
    found = MIN_PROTOCOL.search(text)
    if not found:
        raise NodeError(f'{FLEET_SOURCE} at {target_sha} states no minNodeProtocol')
    return int(found[1])


@dataclass(frozen=True)
class Verdict:
    current: bool
    why: str


def assess(repository, source, minimum, ready):
    """Whether a node's /readyz shows a build that already has the release's SFU source and speaks its protocol.

    A build that is not in this checkout (a local build, a branch nobody merged, "dev") cannot be shown to have the
    source, so it counts as behind."""
    revision = ready.get('revision', '')
    protocol = ready.get('protocol', 0)
    if ready.get('drainState', {}).get('draining'):
        # The API places nothing on a draining node, so a current build is still not serving; the deploy reopens it.
        return Verdict(False, 'the node is draining and takes no new Episodes')
    if protocol < minimum:
        return Verdict(False, f'wire protocol {protocol} is below the release minimum {minimum}')
    return has_source(repository, source, revision)


def assess_worker(repository, source, ready, certificate, settled=False):
    """Whether the node runs a capture worker built with the release's worker source and started with the bundle's
    identity (certificate is its SHA-256). A stopped worker is behind, so a release starts one an operator restored; one
    the control plane refused (exit 78) once the deploy just started it is revoked and down on purpose (settled)."""
    worker = ready.get('captureWorker')
    if not isinstance(worker, dict):
        return Verdict(False, 'the node did not say which capture worker it runs')
    if not worker.get('installed'):
        return Verdict(False, 'no capture worker is installed')
    if worker.get('state') != 'active':
        if settled and worker.get('exitStatus') == REVOKED_STATUS:
            return Verdict(True, 'capture worker is revoked and stays down')
        return Verdict(False, f'capture worker is {worker.get("state") or "not running"} (exit {worker.get("exitStatus")})')
    if worker.get('certificate') != certificate:
        return Verdict(False, 'capture worker runs another identity than the bundle has')
    verdict = has_source(repository, source, worker.get('revision', ''), 'worker source')
    return Verdict(verdict.current, f'capture worker {verdict.why}')


def has_source(repository, source, revision, what='SFU source'):
    if not COMMIT.fullmatch(revision):
        return Verdict(False, f'build {revision or "(none)"} is not a commit')
    known = git(repository, 'cat-file', '-e', f'{revision}^{{commit}}', check=False)
    if known.returncode != 0:
        return Verdict(False, f'build {revision[:12]} is not in this repository')
    ancestor = git(repository, 'merge-base', '--is-ancestor', source, revision, check=False)
    if ancestor.returncode == 0:
        return Verdict(True, f'build {revision[:12]} has {source[:12]}')
    return Verdict(False, f'build {revision[:12]} predates {what} {source[:12]}')


def read_nodes(path):
    """The node addresses in upgrade order, each with the node's ID when its line names one after the address."""
    if not path.is_file():
        raise NodeError(f'no node list at {path}; it holds one SFU node address per line')
    nodes = [(fields[0], ''.join(fields[1:2])) for fields in (line.split('#')[0].split() for line in path.read_text().splitlines()) if fields]
    if nodes == [(NO_STATIC_NODES, '')]:
        return []
    if not nodes or any(address == NO_STATIC_NODES for address, _ in nodes):
        raise NodeError(f'{path} lists no node; a fleet without static nodes lists the single line {NO_STATIC_NODES}')
    return nodes


def read_ready(readyz, environment, address, label):
    """Messages name the node by its position in the list: the run's log is public and the address is not."""
    try:
        result = subprocess.run([readyz, environment, address], capture_output=True, text=True, timeout=READYZ_SECONDS)
    except subprocess.TimeoutExpired:
        raise NodeError(f'{label}: /readyz did not answer in {READYZ_SECONDS}s') from None
    if result.returncode != 0:
        detail = result.stderr.replace(address, label).strip()[-300:] or f'exit {result.returncode}'
        raise NodeError(f'{label}: cannot read /readyz ({detail})')
    try:
        ready = json.loads(result.stdout)
    except json.JSONDecodeError:
        raise NodeError(f'{label}: /readyz is not JSON') from None
    if not isinstance(ready, dict):
        raise NodeError(f'{label}: /readyz is not an object')
    return ready


def public_key(openssl, kind, path):
    arguments = ['x509', '-pubkey', '-noout', '-in', str(path)] if kind == 'certificate' else ['pkey', '-pubout', '-in', str(path)]
    result = subprocess.run([openssl, *arguments], capture_output=True, text=True)
    return result.stdout if result.returncode == 0 else None


def check_certificates(directory, openssl='openssl'):
    """Fails while the node deploy would still work, so an expiring certificate is a Promote refusal and not an outage.
    A certificate that does not match its key fails too: the deploy installs the pair and the node would not start.
    With capture.conf every node's worker identity counts too, a day before the deploy itself would refuse it."""
    expiring = [('operator.crt', 3), ('server.crt', 14)]
    if (directory / 'capture.conf').is_file():
        nodes = directory / 'nodes'
        for fields in (line.split('#')[0].split() for line in (nodes.read_text().splitlines() if nodes.is_file() else [])):
            if fields == [NO_STATIC_NODES]:
                continue
            if len(fields) == 1:
                raise NodeError('capture.conf needs every line of nodes to name its node ID after its address; fix nodes and run infrastructure/sfu/ci-secret publish production')
            if fields:
                expiring.append((f'capture-worker-{fields[1]}.crt', 15))
    for name, days in expiring:
        certificate = directory / name
        if not certificate.is_file():
            raise NodeError(f'missing {certificate}; run infrastructure/sfu/ci-secret publish production')
        if subprocess.run([openssl, 'x509', '-checkend', str(days * 86400), '-noout', '-in', str(certificate)], capture_output=True).returncode != 0:
            raise NodeError(f'{name} expires within {days} days or is unreadable; run infrastructure/sfu/ci-secret publish production')
        key = directory / name.replace('.crt', '.key')
        certified = public_key(openssl, 'certificate', certificate)
        if not key.is_file() or certified is None or certified != public_key(openssl, 'key', key):
            raise NodeError(f'{name} does not match {key.name}; run infrastructure/sfu/ci-secret publish production')


def run(command, environment, target_sha, repository=REPOSITORY, directory=None, readyz=None, deploy=None, force=False):
    """Returns the lines to print. Raises NodeError at the first node that cannot be read or left behind."""
    directory = directory or Path(os.environ.get('CHALK_SFU_PRIVATE_DIR', Path.home() / '.config' / 'chalk-sfu')) / environment
    readyz = readyz or str(SFU_DIRECTORY / 'readyz')
    deploy = deploy or str(SFU_DIRECTORY / 'deploy')
    nodes = read_nodes(directory / 'nodes')
    if not nodes:
        return ['no static standing node: the window controller keeps the standing nodes and replaces them blue/green from the release snapshot']
    source = source_commit(repository, target_sha)
    minimum = minimum_protocol(repository, target_sha)
    lines = [f'release {target_sha[:12]} ships SFU source {source[:12]}, wire protocol at least {minimum}']
    worker_source, tap = None, False
    if (directory / 'capture.conf').is_file():
        worker_source = worker_source_commit(repository, target_sha)
        tap = 'CAPTURE_TAP=on' in (directory / 'capture.conf').read_text().splitlines()
        lines.append(f'release {target_sha[:12]} ships capture worker source {worker_source[:12]}')

    def verdicts_of(address, node_id, label, settled=False):
        """The SFU's verdict, the worker's (current when the bundle installs no worker) and both together."""
        ready = read_ready(readyz, environment, address, label)
        sfu, worker = assess(repository, source, minimum, ready), Verdict(True, '')
        if worker_source is not None:
            certificate = directory / f'capture-worker-{node_id}.crt'
            if not certificate.is_file():
                raise NodeError(f'{label}: the bundle has no capture worker identity for it; run infrastructure/sfu/ci-secret publish {environment}')
            worker = assess_worker(repository, worker_source, ready, hashlib.sha256(certificate.read_bytes()).hexdigest(), settled)
            running = ready.get('captureWorker')
            if tap and sfu.current and isinstance(running, dict) and running.get('sfuCaptureTap') is not True:
                worker = Verdict(running.get('installed') is False, 'it opens no capture tap for the bundle\'s worker, so it keeps no capture worker and the fleet records its Episodes; the tap needs a separate deploy of an SFU build that opens one')
        return sfu, Verdict(sfu.current and worker.current, '; '.join(filter(None, (sfu.why, worker.why))))

    if os.environ.get('GITHUB_ACTIONS'):
        for address, _ in nodes:
            print(f'::add-mask::{address}', flush=True)
    for position, (address, node_id) in enumerate(nodes, 1):
        label = f'node {position}'
        sfu, verdict = verdicts_of(address, node_id, label)
        lines.append(f'{label}: {"current" if verdict.current else "behind"}: {verdict.why}')
        if verdict.current or command == 'check':
            continue
        # A current SFU stays as it is, even one past the release whose build cannot open the tap; only its worker moves.
        mode = [] if not sfu.current else ['--worker-only']
        lines.append(f'{label}: deploying ' + ('the capture worker only' if mode else source[:12]))
        result = subprocess.run([deploy, environment, address, *(['--force'] if force else []), *mode])
        if result.returncode == REFUSED_STATUS:
            raise NodeRefused(f'{label}: classes are live, so the node was not drained; the API was not deployed')
        if result.returncode not in (0, TAPLESS_STATUS):
            raise NodeError(f'{label}: deploy failed ({result.returncode}); the API was not deployed')
        _, verdict = verdicts_of(address, node_id, label, settled=True)
        if not verdict.current:
            raise NodeError(f'{label}: still behind after the deploy: {verdict.why}')
        lines.append(f'{label}: current: {verdict.why}')
    return lines


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__.split('\n')[0])
    parser.add_argument('command', choices=['check', 'deploy'])
    parser.add_argument('--environment', required=True, choices=['staging', 'production'])
    parser.add_argument('--target-sha', required=True)
    parser.add_argument('--repository', type=Path, default=REPOSITORY, help='a checkout with full history that holds the target; the release job passes its checkout of the target')
    parser.add_argument('--force', action='store_true', help='restart a node that is behind without waiting for its calls to end')
    parser.add_argument('--require-certificates', action='store_true', help='refuse when the operator, server or a capture worker certificate is close to expiry')
    args = parser.parse_args(argv)
    try:
        if args.require_certificates:
            check_certificates(Path(os.environ.get('CHALK_SFU_PRIVATE_DIR', Path.home() / '.config' / 'chalk-sfu')) / args.environment)
        for line in run(args.command, args.environment, args.target_sha, repository=args.repository, force=args.force):
            print(line, flush=True)
    except NodeError as error:
        print(f'::error::{error}' if os.environ.get('GITHUB_ACTIONS') else f'error: {error}', file=sys.stderr)
        return REFUSED_STATUS if isinstance(error, NodeRefused) else 1
    return 0


if __name__ == '__main__':
    sys.exit(main())
