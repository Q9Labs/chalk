"""Keeps the recorder beside each Chalk SFU node from running in front of an API older than itself.

A new recorder needs what the API of its release tells it: an older API never says when a track ended. Nodes only move
forward (sfu_nodes.py), so when the API goes back their recorders stay ahead of it.

  sfu_recorders.py off     --environment production --target-sha SHA   on the way back, before the API moves to SHA:
      switches off every recorder that is not shown to be as old as SHA. It never keeps a working API away: a recorder
      seen still running holds it for a minute at most, and a node that does not answer not at all
  sfu_recorders.py confirm --environment production --target-sha SHA   the same once the API is back, but fails, and
      names the nodes, when a recorder is not confirmed off
  sfu_recorders.py check   --environment production --target-sha SHA --live-sha SHA   before a release: fails when the
      bundle would install a recorder newer than the API that is live, because the nodes move before the API

A normal release runs only `check`. Separate recorder machines are not covered: the API's own controller replaces them,
each after the class it records."""
import argparse
import json
import os
import subprocess
import sys
import tempfile
import time
from contextlib import contextmanager
from pathlib import Path

from sfu_nodes import COMMIT, REPOSITORY, REVOKED_STATUS, SFU_DIRECTORY, NodeError, Verdict, git, has_source, read_nodes, worker_source_commit

NODE_SECONDS, READ_SECONDS, STOPPING_SECONDS = 15, 8, 60  # per node, of which for reading it, and for all recorders that still stop
NOT_CHECKED = 'every node (not checked)'
STILL_RUNNING = 4  # what infrastructure/sfu/recorder-off exits with


@contextmanager
def private_directory():
    """The operator's private directory. A release run has only the bundle, unpacked here for as long as it is needed."""
    if not os.environ.get('CHALK_SFU_DEPLOY_BUNDLE') or os.environ.get('CHALK_SFU_PRIVATE_DIR'):
        yield Path(os.environ.get('CHALK_SFU_PRIVATE_DIR', Path.home() / '.config' / 'chalk-sfu'))
        return
    with tempfile.TemporaryDirectory(prefix='chalk-sfu-') as name:
        subprocess.run([str(SFU_DIRECTORY / 'ci-secret'), 'unpack', 'production', name], check=True)
        os.environ.update(CHALK_SFU_PRIVATE_DIR=name, SFU_SSH_KEY=f'{name}/production/ssh_key')
        yield Path(name)


def ask(command, seconds):
    """Runs a command on a node. `timeout` ends its SSH processes too, and exits 124."""
    return subprocess.run(['timeout', '--kill-after=1', f'{max(seconds, 0.5):.1f}', *command], capture_output=True, text=True)


def fits(repository, target_sha, answer):
    """Whether the recorder in a node's readyz answer may stay in front of the API at the target."""
    try:
        recorder = json.loads(answer.stdout)['captureWorker'] if answer.returncode == 0 else None
    except (ValueError, KeyError, TypeError):
        recorder = None
    if not isinstance(recorder, dict):
        return Verdict(False, 'the node did not say which recorder it runs')
    if not recorder.get('installed'):
        # One that lost its unit earlier may still be stopping, so the node is asked what runs.
        return Verdict(False, 'none is installed, so only what still runs counts')
    if recorder.get('state') != 'active' and recorder.get('exitStatus') == REVOKED_STATUS:
        return Verdict(True, 'it is revoked and stays down')
    # Judged whether or not it runs: while the API is away the recorder may be between two restarts, and it is back with the API.
    revision = recorder.get('revision', '')
    if not COMMIT.fullmatch(revision) or git(repository, 'cat-file', '-e', f'{revision}^{{commit}}', check=False).returncode != 0:
        return Verdict(False, f'recorder build {revision[:12] or "(none)"} is not in this repository')
    source = worker_source_commit(repository, revision)
    if has_source(repository, source, target_sha).current:
        return Verdict(True, f'recorder build {revision[:12]} is not newer than {target_sha[:12]}')
    return Verdict(False, f'recorder build {revision[:12]} has {source[:12]}, which {target_sha[:12]} does not')


def switch_off(environment, target_sha, repository, directory, api_back, readyz=None, recorder_off=None):
    """Returns the nodes whose recorder is not confirmed off."""
    readyz, recorder_off = readyz or str(SFU_DIRECTORY / 'readyz'), recorder_off or str(SFU_DIRECTORY / 'recorder-off')
    nodes, left = read_nodes(directory / 'nodes'), {}
    if os.environ.get('GITHUB_ACTIONS'):
        for address, _ in nodes:
            print(f'::add-mask::{address}', flush=True)

    def stopped(label, address, seconds):
        """Asks the node to stop its recorder. Keeps it in `left` until it answers that none runs."""
        result = ask([recorder_off, environment, address], seconds)
        left[label] = (address, result.returncode)
        if result.returncode == 0:
            del left[label]
            print(f'{label}: the recorder is off; separate machines record its classes until a deploy installs one again', flush=True)

    for position, (address, _) in enumerate(nodes, 1):
        label, end = f'node {position}', time.monotonic() + NODE_SECONDS
        verdict = fits(repository, target_sha, ask([readyz, environment, address], READ_SECONDS))
        print(f'{label}: {"its recorder stays" if verdict.current else "making sure that no recorder runs"}: {verdict.why}', flush=True)
        if not verdict.current:
            stopped(label, address, end - time.monotonic())
    end = time.monotonic() + STOPPING_SECONDS
    # Before the API is back only a recorder seen running is worth a wait. Afterwards a node that did not answer is asked again too.
    while time.monotonic() < end and (waiting := [label for label, (_, status) in left.items() if api_back or status == STILL_RUNNING]):
        for label in waiting:
            stopped(label, left[label][0], min(NODE_SECONDS, end - time.monotonic()))
        time.sleep(1)
    return list(left)


def check(target_sha, live_sha, repository, directory):
    if not (directory / 'capture.conf').is_file():
        return print('the bundle installs no recorder')
    verdict = has_source(repository, worker_source_commit(repository, target_sha), live_sha, 'recorder source')
    if not verdict.current:
        raise NodeError(f'the bundle has capture.conf and would install a recorder newer than the live API ({verdict.why}); publish it without '
                        'capture.conf, promote, and install the recorder afterwards (docs/managed-release.md)')
    print(f'the bundle\'s recorder is not newer than the live API: {verdict.why}')


def write_left(names):
    """What Promote and Hotfix read after a rollback. GitHub keeps the last value written, also of a step that fails or runs out of time."""
    if os.environ.get('GITHUB_OUTPUT'):
        with open(os.environ['GITHUB_OUTPUT'], 'a') as output:
            output.write(f'left={names}\n')


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__.split('\n')[0])
    parser.add_argument('command', choices=['off', 'confirm', 'check'])
    parser.add_argument('--environment', required=True, choices=['staging', 'production'])
    parser.add_argument('--target-sha', required=True)
    parser.add_argument('--live-sha', help='the release the live API runs, for check')
    parser.add_argument('--repository', type=Path, default=REPOSITORY, help='a checkout with full history')
    args = parser.parse_args(argv)
    if args.command == 'confirm':
        # First, so that however this ends the verdict says that the API is back, and nobody rolls back a second time.
        write_left(NOT_CHECKED)
    try:
        with private_directory() as private:
            if args.command == 'check':
                check(args.target_sha, args.live_sha or parser.error('check needs --live-sha'), args.repository, private / args.environment)
                return 0
            left = switch_off(args.environment, args.target_sha, args.repository, private / args.environment, api_back=args.command == 'confirm')
    except (NodeError, subprocess.CalledProcessError) as error:
        print(f'::error::{error}' if os.environ.get('GITHUB_ACTIONS') else f'error: {error}', file=sys.stderr)
        if args.command != 'confirm':
            return 1
        left = [NOT_CHECKED]
    names = ', '.join(left)
    if args.command == 'confirm':
        write_left(names)
    if not left:
        return 0
    if args.command == 'off':
        print(f'::warning::the API goes back although the recorder on {names} is not confirmed off yet', flush=True)
        return 0
    print(f'::error::API is back, recorder on {names} not confirmed off. Run infrastructure/sfu/recorder-off production <address> until it exits 0.', file=sys.stderr)
    return 1


if __name__ == '__main__':
    sys.exit(main())
