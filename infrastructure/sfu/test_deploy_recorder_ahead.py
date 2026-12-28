"""deploy production --worker-only refuses a recorder that is newer than the live API."""
import unittest

from deploy_harness import DeployHarness

REVISION = '0123456789abcdef0123456789abcdef01234567'


class RecorderAheadTest(DeployHarness):
    def worker_only(self, *arguments, environment='production', **extra):
        self.operator_files(environment, 'otlp-headers', 'otlp-log-headers', 'otlp-trace-headers', capture=True)
        for suffix in ('crt', 'key'):
            (self.private / environment / f'capture-worker-sfu-1.{suffix}').write_text('x')
        (self.root / 'bin' / 'sleep').symlink_to('/bin/true')
        return self.run_deploy(environment, '--worker-only', *arguments, MOCK_WORKER_EXIT='0', **extra)

    def test_a_recorder_newer_than_the_live_api_is_refused_and_the_node_stays_as_it_was(self):
        result = self.worker_only(MOCK_LIVE_API_OLDER='1')
        self.assertEqual(result.returncode, 1, result.stderr)
        self.assertIn('refused; the node is as it was', result.stderr)
        self.assertEqual((self.builds(), self.installed()), ([], {}))
        self.assertNotIn('restart', self.read('ssh-calls'))

    def test_a_recorder_the_live_api_supports_is_installed_after_asking_about_this_commit(self):
        result = self.worker_only()
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(self.read('recorder-ahead'), f'--recorder-sha {REVISION} --repository {self.root}/repo\n')
        self.assertIn('restart chalk-recorder-capture', self.read('ssh-calls'))

    def test_the_emergency_flag_installs_it_all_the_same_and_says_what_is_lost(self):
        result = self.worker_only('--ahead-of-api', MOCK_LIVE_API_OLDER='1')
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn('warning: --ahead-of-api', result.stderr)
        self.assertIn('restart chalk-recorder-capture', self.read('ssh-calls'))

    def test_the_emergency_flag_means_nothing_without_worker_only(self):
        self.operator_files('production')
        self.assertEqual(self.run_deploy('production', '--ahead-of-api').returncode, 2)

    def test_a_release_run_does_not_ask(self):
        self.assertEqual(self.worker_only(SFU_FROM_CI='1', MOCK_LIVE_API_OLDER='1').returncode, 0)
        self.assertEqual(self.read('recorder-ahead'), '')

    def test_staging_may_run_a_newer_recorder(self):
        self.assertEqual(self.worker_only(environment='staging', MOCK_LIVE_API_OLDER='1').returncode, 0)
        self.assertEqual(self.read('recorder-ahead'), '')


if __name__ == '__main__':
    unittest.main()
