"""Chalk SFU window snapshot at a release: rebuild the image window nodes boot from when the release ships SFU source it lacks,
or, once the controller issues capture identities, capture worker source it lacks.

A window node runs the build its snapshot was made at, and the controller launches from the snapshot its settings pin. So a
release that moves the standing nodes leaves the window nodes behind until someone rebuilds the snapshot. Promote plans and
pins before the release deploys, because the deploy is what hands the controller its settings, and prunes once it has:

  sfu_window.py plan  --parameter NAME --target-sha SHA   reads the pinned snapshot and says whether the release needs a new one
  sfu_window.py pin   --parameter NAME --snapshot ID --revision SHA
                                                          pins a verified snapshot: rewrites those two settings and nothing else
  sfu_window.py prune --environment production --keep ID --keep ID
                                                          deletes every other window snapshot of the environment

The settings are the controller's SecureString (sfu-window-controller/controller.env under the managed parameter prefix). SSM
keeps every version, so the previous pin stays one `put-parameter` away, and prune keeps the snapshot it named."""
import argparse
import json
import os
import re
import subprocess
import sys
import tempfile
from pathlib import Path

from sfu_nodes import COMMIT, REPOSITORY, NodeError, git, source_commit, worker_source_commit

SNAPSHOT_KEY = 'CHALK_SFU_WINDOW_SNAPSHOT_ID'
REVISION_KEY = 'CHALK_SFU_WINDOW_REVISION'
# Set when window nodes run the capture worker, whose image the snapshot carries.
CAPTURE_KEY = 'CHALK_SFU_WINDOW_CAPTURE_CA_CERT'
# The regions the controller keeps a standing node in, and those it opens demand nodes in beyond its own, region=<VPC UUID>
# each; the snapshot must be in every one.
STANDING_KEY = 'CHALK_SFU_STANDING_REGIONS'
EXTRA_REGIONS_KEY = 'CHALK_SFU_WINDOW_EXTRA_REGIONS'
REGION_KEY = 'CHALK_SFU_WINDOW_REGION'
REGION = re.compile(r'[a-z]{3}[0-9]{1,2}')
SNAPSHOT_ID = re.compile(r'[1-9][0-9]*')
# window-image names every snapshot chalk-sfu-window-<environment>-<revision>-<stamp>; verify clones use another prefix.
SNAPSHOT_PREFIX = 'chalk-sfu-window-{}-'
COMMAND_SECONDS = 60


class WindowError(Exception):
    """The plan, the pin or the prune could not be done; the message says what to check."""


def run(*command):
    """Runs a provider CLI and returns its JSON. Its stderr goes to the job log; a value never goes there."""
    result = subprocess.run(command, capture_output=True, text=True, timeout=COMMAND_SECONDS)
    if result.returncode != 0:
        raise WindowError(f'{command[0]} {command[1]} {command[2]} failed: {result.stderr.strip()[:500]}')
    return json.loads(result.stdout) if result.stdout.strip() else None


def read_settings(parameter, aws=run):
    """The controller's settings and their SSM version."""
    reply = aws('aws', 'ssm', 'get-parameter', '--name', parameter, '--with-decryption', '--output', 'json')
    found = reply['Parameter']
    if found['Type'] != 'SecureString':
        raise WindowError(f'{parameter} is a {found["Type"]}, want a SecureString')
    return found['Value'], found['Version']


def setting(text, key):
    """The one value of a key, or an error: a key set twice or only in an include would make the rewrite ambiguous."""
    values = [line.split('=', 1)[1] for line in text.split('\n') if line.startswith(f'{key}=')]
    if len(values) != 1:
        raise WindowError(f'the controller settings set {key} {len(values)} times, want once')
    return values[0].strip()


def with_pin(text, snapshot, revision):
    """The settings with the two pinned values replaced and every other byte as it was."""
    if not SNAPSHOT_ID.fullmatch(snapshot) or not COMMIT.fullmatch(revision):
        raise WindowError(f'refusing to pin snapshot {snapshot!r} at revision {revision!r}')
    for key in (SNAPSHOT_KEY, REVISION_KEY):
        setting(text, key)
    values = {SNAPSHOT_KEY: snapshot, REVISION_KEY: revision}
    lines = text.split('\n')
    for index, line in enumerate(lines):
        key = line.split('=', 1)[0]
        if key in values and '=' in line:
            lines[index] = f'{key}={values[key]}'
    return '\n'.join(lines)


def needs_build(repository, target_sha, pinned, capture=False):
    """Whether the pinned build lacks the SFU source the release ships, or with capture the worker source, and why.

    Like a standing node, the pinned build only moves forward: one already past the release (a rollback, an older held
    release) stays. A pinned revision this checkout does not hold cannot be shown to have the source, so it is rebuilt."""
    sources = [('SFU source', source_commit(repository, target_sha))]
    if capture:
        sources.append(('capture worker source', worker_source_commit(repository, target_sha)))
    if not (COMMIT.fullmatch(pinned) and git(repository, 'cat-file', '-e', f'{pinned}^{{commit}}', check=False).returncode == 0):
        return True, f'the pinned revision {pinned or "(none)"} is not a commit in this repository'
    for what, source in sources:
        if git(repository, 'merge-base', '--is-ancestor', source, pinned, check=False).returncode != 0:
            return True, f'the pinned snapshot is build {pinned[:12]}, which predates {what} {source[:12]}'
    return False, f'the pinned snapshot is build {pinned[:12]}, which has ' + ' and '.join(f'{what} {source[:12]}' for what, source in sources)


def plan(parameter, target_sha, repository=REPOSITORY, aws=run):
    """The outputs for the release job: build, and the pinned snapshot and revision it would replace."""
    text, _ = read_settings(parameter, aws)
    snapshot, revision = setting(text, SNAPSHOT_KEY), setting(text, REVISION_KEY)
    capture = any(line.startswith(f'{CAPTURE_KEY}=') and line.split('=', 1)[1].strip() for line in text.split('\n'))
    build, why = needs_build(repository, target_sha, revision, capture)
    return {'build': 'true' if build else 'false', 'pinned_snapshot': snapshot, 'pinned_revision': revision, 'reason': why,
            'snapshot_regions': ','.join(snapshot_regions(text))}


def snapshot_regions(text):
    """Every region a window node boots in, so the pinned snapshot must be there: the controller's own demand region
    first, then each extra demand region and each standing region, without repeats. The controller refuses to start while
    one lacks the snapshot."""
    return list(dict.fromkeys([setting(text, REGION_KEY), *listed_regions(text, EXTRA_REGIONS_KEY), *listed_regions(text, STANDING_KEY)]))


def listed_regions(text, key):
    """The regions a region=<VPC UUID> list setting names, in order, or none when it is unset or empty."""
    values = [line.split('=', 1)[1] for line in text.split('\n') if line.startswith(f'{key}=')]
    if len(values) > 1:
        raise WindowError(f'the controller settings set {key} {len(values)} times, want once at most')
    regions = [entry.split('=', 1)[0].strip() for entry in (values[0] if values else '').split(',') if entry.strip()]
    if not all(REGION.fullmatch(region) for region in regions):
        raise WindowError(f'{key} names a region that is not a slug')
    return regions


def pin(parameter, snapshot, revision, aws=run):
    """Writes the new pin. SSM has no compare-and-set, so a version other than the next one means another writer raced
    this one; that fails loudly and the version history shows both."""
    text, version = read_settings(parameter, aws)
    updated = with_pin(text, snapshot, revision)
    if updated == text:
        return f'{parameter} already pins snapshot {snapshot} at {revision[:12]}'
    with tempfile.TemporaryDirectory() as directory:
        path = Path(directory) / 'controller.env'
        descriptor = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
        with os.fdopen(descriptor, 'w') as handle:
            handle.write(updated)
        reply = aws('aws', 'ssm', 'put-parameter', '--name', parameter, '--type', 'SecureString', '--overwrite',
                    '--value', f'file://{path}', '--output', 'json')
    if reply['Version'] != version + 1:
        raise WindowError(f'{parameter} went from version {version} to {reply["Version"]}: another writer changed it; check its history')
    return f'{parameter} version {reply["Version"]} pins snapshot {snapshot} at {revision[:12]} (version {version} had the previous pin)'


def prune(environment, keep, doctl=run):
    """Deletes the environment's window snapshots other than the kept ones and returns a line for each."""
    keep = {str(snapshot) for snapshot in keep if snapshot}
    snapshots = doctl('doctl', 'compute', 'snapshot', 'list', '--resource', 'droplet', '--output', 'json') or []
    mine = [s for s in snapshots if s['name'].startswith(SNAPSHOT_PREFIX.format(environment))]
    present = keep & {str(s['id']) for s in mine}
    if not present:
        # Nothing kept is there, so a wrong ID or environment would delete every snapshot the controller could boot.
        raise WindowError(f'no kept snapshot ({", ".join(sorted(keep))}) is a {environment} window snapshot; deleting nothing')
    lines = [f'kept {snapshot} is already gone' for snapshot in sorted(keep - present)]
    for snapshot in sorted(mine, key=lambda s: s['created_at']):
        if str(snapshot['id']) in keep:
            lines.append(f'kept {snapshot["id"]} {snapshot["name"]}')
            continue
        doctl('doctl', 'compute', 'snapshot', 'delete', '--force', str(snapshot['id']))
        lines.append(f'deleted {snapshot["id"]} {snapshot["name"]}')
    return lines


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__.split('\n')[0])
    commands = parser.add_subparsers(dest='command', required=True)
    planned = commands.add_parser('plan')
    planned.add_argument('--parameter', required=True)
    planned.add_argument('--target-sha', required=True)
    planned.add_argument('--repository', type=Path, default=REPOSITORY)
    pinned = commands.add_parser('pin')
    pinned.add_argument('--parameter', required=True)
    pinned.add_argument('--snapshot', required=True)
    pinned.add_argument('--revision', required=True)
    pruned = commands.add_parser('prune')
    pruned.add_argument('--environment', required=True, choices=['staging', 'production'])
    pruned.add_argument('--keep', action='append', required=True)
    args = parser.parse_args(argv)
    try:
        if args.command == 'plan':
            outputs = plan(args.parameter, args.target_sha, repository=args.repository)
            print(outputs.pop('reason'), flush=True)
            for name, value in outputs.items():
                print(f'{name}={value}')
        elif args.command == 'pin':
            print(pin(args.parameter, args.snapshot, args.revision))
        else:
            print('\n'.join(prune(args.environment, args.keep)))
    except (WindowError, NodeError, subprocess.TimeoutExpired) as error:
        print(f'::error::{error}' if os.environ.get('GITHUB_ACTIONS') else f'error: {error}', file=sys.stderr)
        return 1
    return 0


if __name__ == '__main__':
    sys.exit(main())
