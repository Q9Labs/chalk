"""On the way back no recorder newer than the API stays in front of it, and a normal release touches no recorder."""
import contextlib
import io
import os
import time
import unittest
from unittest.mock import patch

import sfu_recorders
from sfu_nodes_harness import RunHarness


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
        self.assertEqual((status, github), (1, 'left=node 1, node 2\n'))
        self.assertIn('API is back, recorder on node 1, node 2 not confirmed off', output)

    def test_once_the_api_is_back_a_recorder_without_a_unit_that_still_runs_is_found(self):
        self.node('10.0.0.1', self.head, worker={'installed': False})
        (self.state / 'off-10.0.0.1').write_text('99')
        self.assertEqual(self.main('confirm')[0], 1)

    def test_once_every_recorder_is_off_the_run_passes(self):
        self.assertEqual(self.main('off')[0], 0)
        (self.root / 'home/production').unlink()
        self.assertEqual(self.main('confirm')[::2], (0, ''))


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
