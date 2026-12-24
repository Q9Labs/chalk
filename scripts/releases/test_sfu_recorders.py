"""On the way back no recorder newer than the API stays in front of it, and a normal release touches no recorder."""
import contextlib
import io
import json
import os
import re
import subprocess
import sys
import textwrap
import time
import unittest
from pathlib import Path
from unittest.mock import Mock, patch

import hotfix
import sfu_recorders
from sfu_nodes_harness import RunHarness


def last(github):
    """The value GitHub keeps for `left`: the last one written."""
    return [line.removeprefix('left=') for line in github.splitlines()][-1]


class RecorderHarness(RunHarness):
    def setUp(self):
        super().setUp()
        self.capture_on()
        self.live = self.repo.other()
        self.newer = self.repo.commit('apps/api/internal/recorderworker/track_ends.go')
        self.nodes('10.0.0.1 sfu-1\n10.0.0.2 sfu-2\n')
        # The fake recorder-off records the call and does what the node's `off` file says: a number of tries that still find
        # it running, `silent`, or stop at once.
        self.off = self.script('recorder-off', f'''#!/bin/bash
echo "$2" >> {self.calls}
f={self.state}/off-"$2"
says=$(cat "$f" 2>/dev/null || echo 0)
[ "$says" = silent ] && exec sleep 30
[ "$says" -gt 0 ] && {{ echo $((says - 1)) > "$f"; exit 4; }}
printf '{{"captureWorker":{{"installed":false}}}}' > {self.state}/"$2"
''')
        for name, value in (('NODE_SECONDS', 1.5), ('READ_SECONDS', 1), ('STOPPING_SECONDS', 2.5)):
            self.enterContext(patch.object(sfu_recorders, name, value))

    def back(self, target=None, api_back=False):
        output = io.StringIO()
        with contextlib.redirect_stdout(output):
            left = sfu_recorders.switch_off('production', target or self.live, self.repo.root, self.private, api_back, readyz=self.readyz, recorder_off=self.off)
        return left, output.getvalue()

    def main(self, command, *more):
        output, errors, github = io.StringIO(), io.StringIO(), self.root / 'github-output'
        environment = {'CHALK_SFU_PRIVATE_DIR': str(self.root / 'home'), 'GITHUB_OUTPUT': str(github)}
        (self.root / 'home').mkdir(exist_ok=True)
        (self.root / 'home/production').symlink_to(self.private)
        real = sfu_recorders.switch_off
        with patch.dict(os.environ, environment), contextlib.redirect_stdout(output), contextlib.redirect_stderr(errors), \
                patch.object(sfu_recorders, 'switch_off', lambda *args, **options: real(*args, **options, readyz=self.readyz, recorder_off=self.off)):
            status = sfu_recorders.main([command, '--environment', 'production', '--target-sha', self.live, '--repository', str(self.repo.root), *more])
        return status, output.getvalue() + errors.getvalue(), github.read_text() if github.exists() else ''


class OffTest(RecorderHarness):
    def test_only_a_recorder_newer_than_the_api_is_switched_off(self):
        self.node('10.0.0.1', self.head, worker=self.running('sfu-1', self.newer))
        self.node('10.0.0.2', self.head, worker=self.running('sfu-2', self.worker))
        left, output = self.back()
        self.assertEqual((left, self.deployed()), ([], ['10.0.0.1']))
        self.assertIn(f'node 1: making sure that no recorder runs: recorder build {self.newer[:12]} has {self.newer[:12]}, which {self.live[:12]} does not', output)
        self.assertIn('node 2: its recorder stays', output)
        said = [line for line in output.splitlines() if not line.startswith('::add-mask::')]
        self.assertNotIn('10.0.0.', '\n'.join(said), 'the log is public and names a node by its place in the list')

    def test_a_recorder_built_later_from_the_same_source_stays(self):
        later = self.repo.other()
        for node in (1, 2):
            self.node(f'10.0.0.{node}', self.head, worker=self.running(f'sfu-{node}', later))
        self.assertEqual(self.back(target=self.newer)[0], [])
        self.assertEqual(self.deployed(), [])

    def test_a_recorder_nobody_can_place_is_switched_off_and_a_revoked_one_is_down_already(self):
        self.node('10.0.0.1', self.head, worker=self.running('sfu-1', 'f' * 40))
        self.node('10.0.0.2', self.head, worker={'installed': True, 'state': 'failed', 'exitStatus': 78, 'revision': ''})
        self.assertEqual(self.back()[0], [])
        self.assertEqual(self.deployed(), ['10.0.0.1'])

    def test_a_recorder_that_does_not_run_right_now_is_judged_by_its_build_like_any_other(self):
        for state, status in (('activating', 1), ('failed', 1), ('inactive', 0)):  # activating: between two restarts, while the API is away
            with self.subTest(state):
                self.calls.unlink(missing_ok=True)
                self.node('10.0.0.1', self.head, worker={'installed': True, 'state': state, 'exitStatus': status, 'revision': self.worker, 'certificate': ''})
                self.node('10.0.0.2', self.head, worker={'installed': True, 'state': state, 'exitStatus': status, 'revision': self.newer, 'certificate': ''})
                left, output = self.back()
                self.assertEqual((left, self.deployed()), ([], ['10.0.0.2']))
                self.assertIn('node 1: its recorder stays', output)

    def test_a_stopped_recorder_whose_build_cannot_be_read_is_switched_off(self):
        self.node('10.0.0.1', self.head, worker={'installed': True, 'state': 'activating', 'exitStatus': 1, 'revision': ''})
        self.node('10.0.0.2', self.head, worker={'installed': True, 'state': 'activating', 'exitStatus': 1})
        self.assertEqual(self.back()[0], [])
        self.assertEqual(self.deployed(), ['10.0.0.1', '10.0.0.2'])

    def test_a_node_whose_sfu_is_down_still_loses_its_recorder(self):
        self.node('10.0.0.2', self.head, worker=self.running('sfu-2', self.worker))
        self.assertEqual(self.back()[0], [])
        self.assertEqual(self.deployed(), ['10.0.0.1'])

    def test_a_recorder_that_still_stops_is_waited_for(self):
        self.node('10.0.0.1', self.head, worker=self.running('sfu-1', self.newer))
        self.node('10.0.0.2', self.head, worker=self.running('sfu-2', self.newer))
        (self.state / 'off-10.0.0.1').write_text('2')
        self.assertEqual(self.back()[0], [])
        self.assertEqual(self.deployed(), ['10.0.0.1', '10.0.0.2', '10.0.0.1', '10.0.0.1'])


class ApiFirstTest(RecorderHarness):
    """Bringing a working API back always wins, and what is left is said once the API is back."""

    def setUp(self):
        super().setUp()
        self.node('10.0.0.1', self.head, worker=self.running('sfu-1', self.newer))
        self.node('10.0.0.2', self.head, worker=self.running('sfu-2', self.newer))

    def test_a_node_that_does_not_answer_never_holds_the_api(self):
        (self.state / 'off-10.0.0.1').write_text('silent')
        started = time.monotonic()
        status, output, _ = self.main('off')
        self.assertLess(time.monotonic() - started, 4, 'the node costs its own limit and none of the wait for a stopping recorder')
        self.assertEqual((status, self.deployed()), (0, ['10.0.0.1', '10.0.0.2']))
        self.assertIn('::warning::the API goes back although the recorder on node 1 is not confirmed off yet', output)

    def test_a_recorder_that_keeps_running_holds_the_api_only_for_the_limit(self):
        (self.state / 'off-10.0.0.2').write_text('99')
        started = time.monotonic()
        status, output, _ = self.main('off')
        self.assertTrue(2.5 <= time.monotonic() - started < 6)
        self.assertEqual(status, 0)
        self.assertIn('the recorder on node 2 is not confirmed off yet', output)

    def test_once_the_api_is_back_an_unconfirmed_recorder_fails_the_run_and_is_named(self):
        (self.state / 'off-10.0.0.1').write_text('silent')
        (self.state / 'off-10.0.0.2').write_text('99')
        status, output, github = self.main('confirm')
        self.assertEqual((status, last(github)), (1, 'node 1, node 2'))
        self.assertIn('API is back, recorder on node 1, node 2 not confirmed off', output)

    def test_once_the_api_is_back_a_recorder_without_a_unit_that_still_runs_is_found(self):
        self.node('10.0.0.1', self.head, worker={'installed': False})
        (self.state / 'off-10.0.0.1').write_text('99')
        self.assertEqual(self.main('confirm')[0], 1)

    def test_once_every_recorder_is_off_the_run_passes(self):
        self.assertEqual(self.main('off')[0], 0)
        (self.root / 'home/production').unlink()
        status, _, github = self.main('confirm')
        self.assertEqual((status, last(github)), (0, ''))


class UnfinishedConfirmTest(RecorderHarness):
    """However the confirm ends, both verdicts say that the API is back, so that nobody rolls back a second time."""

    def left_by(self, ending):
        github = self.root / 'github-output'
        with patch.dict(os.environ, {'GITHUB_OUTPUT': str(github)}), patch.object(sfu_recorders, 'switch_off', Mock(side_effect=ending)), \
                contextlib.redirect_stderr(io.StringIO()):
            try:
                status = sfu_recorders.main(['confirm', '--environment', 'production', '--target-sha', self.live])
            except type(ending):
                status = 1
        self.assertEqual(status, 1)
        return last(github.read_text())

    def verdicts(self, left):
        """What the summaries of Promote and Hotfix say after a rollback whose confirm step failed and left this."""
        rollback = dict(restored_source_release_id='old', release_id='r', applied_release_id='r', pages_deployment_id='pages-1', recorders_left=left)
        previous = dict(release_id='old', target_sha=self.live, run_id='1', manifest_artifact_id='2', manifest_sha256='3', media_sha256='4')
        summaries = {}
        for name in ('promote', 'hotfix'):
            summary = self.root / f'{name}-summary'
            environment = {**os.environ, 'GITHUB_STEP_SUMMARY': str(summary), 'ROLLBACK': json.dumps(rollback), 'ROLLBACK_RESULT': 'failure', 'PAGES_ID': 'pages-1',
                           'NPM_ROLLBACK_RESULT': 'success', 'DEPLOY_RESULT': 'success', 'PROOF_RESULT': 'failed', 'SELECTION': json.dumps(dict(selection=dict(release_id='new'), previous=previous)),
                           'BASELINE': json.dumps(previous), 'HOTFIX_ENVIRONMENT': 'production', 'RELEASE_RESULT': 'success', 'SMOKE_RESULT': 'failure', 'APPLIED_RELEASE': 'new'}
            if name == 'promote':
                workflow = (Path(__file__).resolve().parents[2] / '.github/workflows/promote.yml').read_text()
                program = textwrap.dedent(re.search(r"<<'PYRESULT'\n(.*?)\n *PYRESULT\n", workflow, re.S)[1])
                self.assertNotEqual(subprocess.run([sys.executable, '-c', program], env=environment, capture_output=True).returncode, 0, 'the run stays red')
            else:
                with patch.dict(os.environ, environment), self.assertRaises(SystemExit):
                    hotfix.verdict(Mock(), None)
            summaries[name] = summary.read_text()
        return summaries

    def test_every_ending_leaves_a_verdict_that_the_api_is_back(self):
        for ending in (sfu_recorders.NodeError('no node list'), subprocess.CalledProcessError(1, 'ci-secret'), RuntimeError('anything'), KeyboardInterrupt()):
            with self.subTest(type(ending).__name__):
                left = self.left_by(ending)
                self.assertEqual(left, 'every node (not checked)')
                for name, summary in self.verdicts(left).items():
                    self.assertIn('API is back, recorder on every node (not checked) not confirmed off', summary, name)
                    self.assertNotRegex(summary, 'NOT RUN|NOT VERIFIED|manifest_run_id', name)

    def test_a_rollback_that_failed_before_the_confirm_is_still_not_verified(self):
        summaries = self.verdicts('')
        self.assertIn('RECOVERY NOT RUN', summaries['promote'])
        self.assertIn('ROLLBACK NOT VERIFIED', summaries['hotfix'])

    def test_a_confirm_killed_by_its_time_limit_has_already_said_so(self):
        github = self.root / 'github-output'
        self.script('readyz', '#!/bin/sh\nexec sleep 30\n')
        program = f"import sys, sfu_recorders; sfu_recorders.SFU_DIRECTORY = __import__('pathlib').Path({str(self.root)!r}); sfu_recorders.main(sys.argv[1:])"
        (self.root / 'home').mkdir()
        (self.root / 'home/production').symlink_to(self.private)
        process = subprocess.Popen([sys.executable, '-c', program, 'confirm', '--environment', 'production', '--target-sha', self.live], cwd=Path(__file__).parent,
                                   env={**os.environ, 'GITHUB_OUTPUT': str(github), 'CHALK_SFU_PRIVATE_DIR': str(self.root / 'home')}, stdout=subprocess.DEVNULL, start_new_session=True)
        for _ in range(100):
            if github.exists() and github.read_text():
                break
            time.sleep(0.1)
        os.killpg(process.pid, 9)
        process.wait()
        self.assertEqual(last(github.read_text()), 'every node (not checked)')


class CheckTest(RecorderHarness):
    def test_a_bundle_whose_recorder_is_newer_than_the_live_api_is_refused(self):
        with self.assertRaisesRegex(sfu_recorders.NodeError, 'would install a recorder newer than the live API'):
            sfu_recorders.check(self.newer, self.live, self.repo.root, self.private)

    def test_a_bundle_whose_recorder_the_live_api_knows_and_one_without_a_recorder_pass(self):
        with contextlib.redirect_stdout(io.StringIO()):
            sfu_recorders.check(self.repo.other(), self.newer, self.repo.root, self.private)
            (self.private / 'capture.conf').unlink()
            sfu_recorders.check(self.newer, self.live, self.repo.root, self.private)


if __name__ == '__main__':
    unittest.main()
