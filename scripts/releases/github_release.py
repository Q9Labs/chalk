"""GitHub boundary uses gh; the cut and held-selection rules are pure."""

import base64
import hashlib
import json
import os
import random
import re
import signal
import subprocess
import sys
import tempfile
from time import monotonic, sleep as backoff_sleep
from datetime import datetime, timedelta, timezone
from pathlib import Path

import seal
from records import payload

CUT_GAP = timedelta(minutes=15)


def require(condition, message):
    if not condition:
        raise ValueError(message)


def digest(data):
    return hashlib.sha256(data).hexdigest()


def outputs(values):
    with open(os.environ['GITHUB_OUTPUT'], 'a') as output:
        for key, value in values.items():
            output.write(f'{key}={json.dumps(value) if isinstance(value, (dict, list, bool)) else value}\n')


def retain(info, name, data):
    """Keep `data` in a Deployment payload as ciphertext: the payload of a public repository is readable by anyone."""
    return dict(info, **{name + '_sealed': seal.seal_text(data)})


def retained(info, name):
    """The bytes a payload kept under `name`: sealed, or plain from a record written before sealing."""
    if info.get(name + '_sealed'):
        return seal.unseal_text(info[name + '_sealed'])
    return base64.b64decode(info[name + '_base64'], validate=True)


def held_candidates(deployments, held=True):
    return sorted((item for item in deployments if (not held or item.get('latest_status') == 'success')
                   and payload(item).get('channel') == 'nightly-cut'
                   and payload(item).get('proof_result') == 'passed'),
                  key=lambda item: (item['created_at'], int(item['id'])), reverse=True)


def cut_decision(target, deployments, now, manual=False):
    if manual:
        return True, 'explicit manual cut'
    cooldown_records = [item for item in deployments if payload(item).get('channel') == 'nightly-attempt'] or deployments
    if any(payload(item).get('channel') in ('nightly-attempt', 'nightly-cut')
           and now - datetime.fromisoformat(item['created_at'].replace('Z', '+00:00')) < CUT_GAP
           for item in cooldown_records):
        return False, 'cut attempted in the last 15 minutes'
    completed = held_candidates(deployments, held=False)
    if not completed:
        return True, 'first completed cut'
    last = completed[0]
    if payload(last)['target_sha'] == target:
        return False, 'master has no new commits'
    return True, 'new master commits'


def first_cut_of_day(deployments, now, manual=False):
    """A cut pays for a Transcript until a cut recorded today has passed its proof with one; a manual cut always does."""
    if manual:
        return True
    return not any(payload(item).get('transcribed') and datetime.fromisoformat(item['created_at'].replace('Z', '+00:00')).date() == now.astimezone(timezone.utc).date()
                   for item in held_candidates(deployments, held=False))


def gate_branch_is_master(run):
    if run['event'] == 'merge_group':
        return run['head_branch'].startswith('gh-readonly-queue/master/')
    return run['head_branch'] == 'master'


class GitHub:
    def __init__(self, timeout=60):
        self.repository = os.environ['GITHUB_REPOSITORY']
        self.timeout = timeout

    def _call(self, command, route, data=None):
        # Reads and deployment statuses replay safely (a repeated status appends the same state; readers take the newest), but another POST may already have created a deployment.
        # Four 60-second attempts plus at most 21 seconds of backoff: 261 seconds,
        # plus bounded process-group cleanup on each timeout.
        for attempt in range(1, 5):
            try:
                process = subprocess.Popen(command, stdin=subprocess.PIPE if data is not None else None,
                                           stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                                           start_new_session=True)
                try:
                    output, stderr = process.communicate(input=data, timeout=self.timeout)
                except BaseException:
                    # Cancellation must clean up the isolated session too.
                    # Descendants may hold the pipes open even after gh exits.
                    try:
                        os.killpg(process.pid, signal.SIGTERM)
                    except ProcessLookupError:
                        pass
                    try:
                        process.communicate(timeout=0.2)
                    except subprocess.TimeoutExpired:
                        pass
                    finally:
                        # Always escalate: a descendant may have closed its pipes but stayed alive.
                        try:
                            os.killpg(process.pid, signal.SIGKILL)
                        except ProcessLookupError:
                            pass
                        try:
                            process.wait(timeout=1)
                        except subprocess.TimeoutExpired:
                            pass  # Do not let an uninterruptible child remove the call's bound.
                        process.stdout.close()
                        process.stderr.close()
                        if process.stdin is not None:
                            process.stdin.close()
                    raise
                if process.returncode:
                    raise subprocess.CalledProcessError(process.returncode, command, output=output, stderr=stderr)
                return output
            except (subprocess.CalledProcessError, subprocess.TimeoutExpired) as error:
                timed_out = isinstance(error, subprocess.TimeoutExpired)
                if timed_out:
                    error = subprocess.CalledProcessError(
                        124, command, output=error.output,
                        stderr=(error.stderr or b'') + f'\ngh api timed out after {self.timeout} seconds\n'.encode())
                message = error.stderr.decode(errors='replace')
                sys.stderr.write(message)
                status = re.search(r'HTTP (\d{3})\b', message)
                transient = timed_out or (500 <= int(status[1]) < 600 if status else
                             any(text in message.lower() for text in
                                 ('error connecting', 'dial tcp', 'connection reset', 'connection refused',
                                  'timeout', 'timed out', 'deadline exceeded', 'unexpected eof', 'unexpected end of json input')))
                if (data is not None and not route.endswith('/statuses')) or not transient or attempt == 4:
                    raise error
                print(f'GitHub retry {route}: attempt {attempt + 1}/4', file=sys.stderr)
                backoff_sleep(random.uniform(0, 3 * 2 ** (attempt - 1)))

    def request(self, route, data=None):
        command = ['gh', 'api', f'repos/{self.repository}/{route}']
        if data is not None:
            command += ['--method', 'POST', '--input', '-']
        return json.loads(self._call(command, route, None if data is None else json.dumps(data).encode()))

    def pages(self, route, key=None):
        separator = '&' if '?' in route else '?'
        data = self._call(['gh', 'api', '--paginate', '--slurp',
                           f'repos/{self.repository}/{route}{separator}per_page=100'], route)
        return [item for page in json.loads(data) for item in (page[key] if key else page)]

    def deployments(self, environment, task='nightly-cut', sha=None, manifest_sha256=None, passed_only=True, limit=1):
        # GitHub returns newest IDs first. Page only this environment/task; inspect statuses only after the payload identifies a usable candidate.
        route = f'deployments?environment={environment}&task={task}&per_page=100' + (f'&sha={sha}' if sha else '')
        page, found = 1, []
        while True:
            items = self.request(f'{route}&page={page}')
            for item in items:
                info = payload(item)
                if info.get('channel') != task:
                    continue
                if passed_only and {'nightly-cut': info.get('proof_result'), 'nightly-latency': info.get('result'), 'nightly-host-proof': info.get('result'), 'nightly-cross-platform': info.get('result')}.get(task, 'passed') != 'passed':
                    continue
                if manifest_sha256 and info.get('manifest_sha256') != manifest_sha256:
                    continue
                if task in ('nightly-cut', 'production-release'):
                    statuses = self.request(f"deployments/{item['id']}/statuses?per_page=10")
                    item['latest_status'] = statuses[0]['state'] if statuses else 'pending'
                    if task == 'nightly-cut' and item['latest_status'] in ('pending', 'queued', 'in_progress'):
                        continue
                    # Any later deployment to production marks this record inactive, also while its release still runs.
                    if task == 'production-release' and not any(status['state'] == 'success' for status in statuses):
                        continue
                found.append(item)
                if len(found) == limit:
                    return found
            if len(items) < 100:
                break
            page += 1
        return found

    def cuts_on(self, day):
        """Every finished, passed nightly cut recorded on the UTC date `day`, newest first: `deployments` stops at the newest one."""
        cuts = []
        page = 1
        while True:
            items = self.request(f'deployments?environment=nightly&task=nightly-cut&per_page=100&page={page}')
            for item in items:
                created = datetime.fromisoformat(item['created_at'].replace('Z', '+00:00')).date()
                if created < day:
                    return cuts
                if created != day or payload(item).get('channel') != 'nightly-cut' or payload(item).get('proof_result') != 'passed':
                    continue
                status = self.request(f"deployments/{item['id']}/statuses?per_page=1")
                item['latest_status'] = status[0]['state'] if status else 'pending'
                # A cut whose final status was never posted did not finish, so it does not count (as in `deployments`).
                if item['latest_status'] not in ('pending', 'queued', 'in_progress'):
                    cuts.append(item)
            if len(items) < 100:
                return cuts
            page += 1

    def dispatch_nightly(self):
        route = f'repos/{self.repository}/actions/workflows/nightly.yml/dispatches'
        self._call(['gh', 'api', route, '--method', 'POST', '--input', '-'],
                   route, json.dumps(dict(ref='master')).encode())

    def reserve_cut(self, sha):
        self.request('deployments', {'ref': sha, 'environment': 'nightly', 'task': 'nightly-attempt', 'auto_merge': False,
                     'required_contexts': [], 'payload': {'channel': 'nightly-attempt', 'run_id': os.environ.get('GITHUB_RUN_ID', '')}})

    def latest_gate(self, sha, *, push_only=False):
        # A merge queue group runs the Gate on a temporary gh-readonly-queue branch and then fast-forwards master to that
        # exact commit, so its run counts as the Gate of the commit that landed. A group that passed but never landed
        # (a later group failed, or the entry was removed) is not on master and counts for nothing. Pull request runs
        # never count.
        runs = self.pages(f'actions/workflows/gate.yml/runs?head_sha={sha}', 'workflow_runs')
        events = ('push', 'merge_group') if push_only else ('push', 'merge_group', 'schedule', 'workflow_dispatch')
        runs = [run for run in runs if run['head_sha'] == sha and run['event'] in events and gate_branch_is_master(run)]
        if any(run['event'] == 'merge_group' for run in runs) and not self.is_on_master(sha):
            runs = [run for run in runs if run['event'] != 'merge_group']
        return max(runs, key=lambda run: (int(run['run_number']), int(run['run_attempt'])), default=None)

    def newest_green_push_gate(self, at_or_before=None):
        # Merge queue groups and, before the queue, pushes to master supersede each other, so the newest commit may never
        # get a Gate. The newest commit that did is the nightly candidate; waiting for the tip's Gate would hold the plan
        # behind the queue. Each stream of successful runs is read newest first, a page at a time, until one run is a
        # Gate that landed on master, so unlanded groups and long stretches of ungated commits cannot hide it.
        # at_or_before limits the search to that commit and its ancestors: a run cuts the revision it started on.
        found = [run for run in (self.newest_landed_gate('branch=master&event=push', at_or_before),
                                 self.newest_landed_gate('event=merge_group', at_or_before)) if run]
        return max(found, key=lambda run: run.get('created_at', ''))['head_sha'] if found else None

    def newest_landed_gate(self, filters, at_or_before=None):
        page = 1
        while True:
            runs = self.request(f'actions/workflows/gate.yml/runs?status=success&per_page=100&{filters}&page={page}')['workflow_runs']
            for run in runs:
                # A push run of history that master later dropped stays in the run list, so a push run needs the check too.
                if (not at_or_before or self.is_ancestor(run['head_sha'], at_or_before)) and self.is_on_master(run['head_sha']) \
                        and self.has_green_gate(run['head_sha'], push_only=True):
                    return run
            if len(runs) < 100:
                return None
            page += 1

    def is_ancestor(self, sha, descendant):
        return self.request(f'compare/{sha}...{descendant}')['status'] in ('ahead', 'identical')

    def is_on_master(self, sha):
        return self.is_ancestor(sha, 'master')

    def has_green_gate(self, sha, *, push_only=False):
        latest = self.latest_gate(sha, push_only=push_only)
        return bool(latest and latest['conclusion'] == 'success')

    def wait_for_gate(self, sha, *, push_only=False):
        # 13 minutes to run plus up to 5 queued, with 2 minutes of margin.
        deadline = monotonic() + 20 * 60
        while True:
            latest = self.latest_gate(sha, push_only=push_only)
            if not latest or latest.get('status') not in ('queued', 'in_progress', 'waiting', 'pending', 'requested'):
                return
            remaining = deadline - monotonic()
            require(remaining > 0, f'timed out after 20 minutes waiting for master Gate for {sha}; release refused')
            print(f'Release: waiting for master Gate for {sha} ({latest["status"]})', flush=True)
            backoff_sleep(min(30, remaining))

    def artifact(self, run_id, artifact_id, filename, expected=None):
        require(str(run_id).isdigit() and str(artifact_id).isdigit(), 'invalid artifact reference')
        try:
            item = self.request(f'actions/artifacts/{artifact_id}')
        except subprocess.CalledProcessError as error:
            raise ValueError('artifact unavailable; cut a new nightly') from error
        require(not item['expired'], 'artifact expired; cut a new nightly')
        require(str(item['workflow_run']['id']) == str(run_id), 'wrong-run artifact')
        # gh handles authentication, redirects and the Actions archive format.
        with tempfile.TemporaryDirectory() as directory:
            try:
                subprocess.run(['gh', 'run', 'download', str(run_id), '--repo', self.repository,
                                '--name', item['name'], '--dir', directory], check=True)
            except subprocess.CalledProcessError as error:
                raise ValueError('artifact download unavailable; cut a new nightly') from error
            files = list(Path(directory).rglob('*'))
            files = [path for path in files if path.is_file()]
            allowed = {filename}
            release = filename.removesuffix('.media.json') if filename.endswith('.media.json') else filename.removesuffix('.json')
            if item['name'] == 'release-manifest-' + release:
                allowed = {release + '.json', release + '.media.json'}
            seal.unseal_tree(Path(directory))
            files = [path for path in Path(directory).rglob('*') if path.is_file()]
            actual = {str(path.relative_to(directory)) for path in files}
            require(filename in actual and actual <= allowed, 'artifact contains unexpected or missing release files')
            data = Path(directory, filename).read_bytes()
        require(expected is None or digest(data) == expected, f'{filename} checksum mismatch')
        return data

    def record_proof(self, sha, task, info):
        item = self.request('deployments', {'ref': sha, 'environment': 'nightly', 'task': task, 'auto_merge': False,
                            'required_contexts': [], 'payload': info})
        return item['id']

    def record(self, sha, info, passed):
        item = self.request('deployments', {'ref': sha, 'environment': 'nightly', 'task': 'nightly-cut', 'auto_merge': False,
                            'required_contexts': [], 'payload': info})
        self.request(f"deployments/{item['id']}/statuses", {'state': 'success' if passed else 'failure',
                     'auto_inactive': False, 'log_url': f"https://github.com/{self.repository}/actions/runs/{os.environ['GITHUB_RUN_ID']}"})
        return item['id']
