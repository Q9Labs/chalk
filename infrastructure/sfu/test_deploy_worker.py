"""deploy --worker-only, and how every deploy starts the capture worker beside the SFU."""
import hashlib
import os
import re
import unittest

from deploy_harness import DeployHarness


class WorkerOnlyDeployTest(DeployHarness):
    def release(self, worker_exit, *arguments):
        """A release run with capture.conf whose node's worker exits worker_exit once restarted."""
        self.operator_files('production', 'otlp-headers', 'otlp-log-headers', 'otlp-trace-headers', capture=True)
        for suffix in ('crt', 'key'):
            (self.private / 'production' / f'capture-worker-sfu-1.{suffix}').write_text(f'release identity {suffix}\n')
        # The worker waits two seconds between checks; the test need not.
        (self.root / 'bin' / 'sleep').symlink_to('/bin/true')
        return self.run_deploy('production', *arguments, SFU_FROM_CI='1', MOCK_WORKER_EXIT=str(worker_exit))

    def test_worker_only_installs_and_starts_the_worker_and_leaves_the_sfu_as_it_is(self):
        result = self.release(0, '--worker-only')
        self.assertEqual(result.returncode, 0, result.stderr)
        calls, installed = self.read('ssh-calls'), self.installed()
        self.assertEqual([build[build.index('--tag') + 1].split(':')[0] for build in self.builds()], ['chalk-recorder-capture'])
        self.assertIn('.config/containers/systemd/chalk-recorder-capture.container', installed)
        self.assertNotIn('.config/containers/systemd/chalk-sfu.container', installed)
        self.assertNotIn('.config/chalk-sfu/sfu.env', installed)
        self.assertNotIn('restart chalk-sfu', calls)
        self.assertIn('restart chalk-recorder-capture', calls)
        identity = hashlib.sha256(b'release identity crt\n').hexdigest()
        self.assertEqual(installed['.config/chalk-sfu/capture-worker.sha256'].strip(), identity)

    def test_a_node_with_its_own_number_of_recording_places_keeps_it_in_a_release(self):
        places = lambda: re.search('CAPTURE_SLOTS=(.*)', self.installed()['.config/chalk-sfu/capture.env'])[1]
        self.release(0, '--worker-only')
        self.assertEqual(places(), '3', 'a line without a number takes SLOTS')
        (self.private / 'production/nodes').write_text('192.0.2.9 sfu-9 5\n192.0.2.1 sfu-1 12  # Singapore\n')
        result = self.run_deploy('production', '--worker-only', SFU_FROM_CI='1', MOCK_WORKER_EXIT='0')
        self.assertEqual((result.returncode, places()), (0, '12'), result.stderr)

    def test_a_wrong_number_of_recording_places_stops_every_deploy_before_it_reaches_the_node(self):
        self.operator_files('production', capture=True)
        for places in ('0', '13', '-1', '08', '1.5', 'twelve', '1 2'):
            for mode in ([], ['--force'], ['--worker-only']):
                with self.subTest(places=places, mode=mode):
                    (self.private / 'production/nodes').write_text(f'192.0.2.1 sfu-1 {places}\n')
                    result = self.run_deploy('production', *mode)
                    self.assertEqual(result.returncode, 1)
                    self.assertIn(f'"{places}" recording places', result.stderr)
                    self.assertEqual((self.builds(), (self.root / 'ssh-calls').exists()), ([], False))

    def test_worker_only_leaves_the_host_firewall_and_network_settings_to_the_running_sfu(self):
        result = self.release(0, '--worker-only')
        self.assertEqual(result.returncode, 0, result.stderr)
        calls = self.read('ssh-calls')
        self.assertNotIn('ufw', calls)
        self.assertNotIn('sysctl', calls)

    def test_worker_only_takes_the_worker_off_an_sfu_that_opens_no_tap_and_leaves_the_sfu_alone(self):
        self.operator_files('production', 'otlp-headers', 'otlp-log-headers', 'otlp-trace-headers', capture=True, tap=True)
        for suffix in ('crt', 'key'):
            (self.private / 'production' / f'capture-worker-sfu-1.{suffix}').write_text('x')
        result = self.run_deploy('production', '--worker-only', SFU_FROM_CI='1', MOCK_WORKER_EXIT='0')
        self.assertEqual(result.returncode, 3, result.stderr)
        self.assertIn('the running SFU has no capture tap', result.stderr)
        calls = self.read('ssh-calls')
        self.assertIn('stop chalk-recorder-capture', calls)
        self.assertIn('rm -f .config/containers/systemd/chalk-recorder-capture.container', calls)
        self.assertNotIn('restart', calls)
        self.assertEqual(self.builds(), [])

    def tapped_worker_only(self, **node):
        self.operator_files('production', 'otlp-headers', 'otlp-log-headers', 'otlp-trace-headers', capture=True, tap=True)
        for suffix in ('crt', 'key'):
            (self.private / 'production' / f'capture-worker-sfu-1.{suffix}').write_text('x')
        (self.root / 'bin' / 'sleep').symlink_to('/bin/true')
        return self.run_deploy('production', '--worker-only', SFU_FROM_CI='1', MOCK_WORKER_EXIT='0', **node)

    def test_worker_only_aborts_and_leaves_the_worker_alone_when_the_running_sfu_cannot_be_inspected(self):
        result = self.tapped_worker_only(MOCK_SFU_INSPECT_EXIT='125')
        self.assertEqual(result.returncode, 1, result.stderr)
        self.assertIn('could not inspect the running SFU', result.stderr)
        calls = self.read('ssh-calls')
        for touched in ('stop chalk-recorder-capture', 'restart chalk-recorder-capture', 'rm -f .config'):
            self.assertNotIn(touched, calls)
        self.assertNotIn('.config/containers/systemd/chalk-recorder-capture.container', self.installed())

    def test_worker_only_starts_the_worker_on_an_sfu_that_opens_the_tap(self):
        result = self.tapped_worker_only(MOCK_SFU_ENV='SFU_CAPTURE_TAP_PATH=/run/chalk-tap/capture.sock')
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn('restart chalk-recorder-capture', self.read('ssh-calls'))

    def test_a_revoked_worker_that_exits_78_after_a_new_image_is_installed_does_not_fail_the_release(self):
        result = self.release(78, '--worker-only')
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn('restart chalk-recorder-capture', self.read('ssh-calls'))
        self.assertIn('revoked', result.stdout)

    def test_a_worker_that_fails_for_any_other_reason_fails_the_deploy(self):
        result = self.release(1, '--worker-only')
        self.assertEqual(result.returncode, 1)
        self.assertIn('the capture worker did not start', result.stderr)

    def test_worker_only_refuses_while_classes_are_live_and_the_worker_runs(self):
        self.operator_files('production', 'otlp-headers', 'otlp-log-headers', 'otlp-trace-headers', capture=True)
        for suffix in ('crt', 'key'):
            (self.private / 'production' / f'capture-worker-sfu-1.{suffix}').write_text('x')
        result = self.run_deploy('production', '--worker-only', SFU_FROM_CI='1', MOCK_WORKER_EXIT='0', SFU_BEFORE_DRAIN='false')
        self.assertEqual(result.returncode, 75, result.stderr)
        self.assertNotIn('restart chalk-recorder-capture', self.read('ssh-calls'))

    def test_worker_only_needs_capture_conf(self):
        self.operator_files('production')
        result = self.run_deploy('production', '--worker-only', SFU_FROM_CI='1')
        self.assertEqual(result.returncode, 2)
        self.assertIn('--worker-only needs capture.conf', result.stderr)


if __name__ == '__main__':
    unittest.main()
