"""The cross-platform proof a promotion needs when a cut changes what the browser engines exercise."""

import os
import unittest
from unittest.mock import Mock, patch

import cross_platform
import release
from github_release import GitHub
from test_release import SHA, ChalkSfuPromotionTests as Promotion, held


class CrossPlatformTests(unittest.TestCase):
    # The promotion fixtures, without running the promotion tests twice.
    setUp = Promotion.setUp
    github = Promotion.github
    promoted_sha = Promotion.promoted_sha

    def blocked(self, action, result):
        with self.assertRaisesRegex(ValueError, f'cross_platform_result={result};.*Nightly cross-engine.*scorecard override'):
            action()

    def test_promote_needs_a_passing_cross_platform_proof_when_production_differs_in_its_paths(self):
        self.blocked(lambda: release.select(self.github(held(), cross=None), None), 'cross-platform-missing')
        self.blocked(lambda: release.select(self.github(held(), cross='failed'), None), 'failed')
        release.select(self.github(held()), None)

    def test_promote_needs_no_cross_platform_proof_when_production_differs_in_none_of_its_paths(self):
        paths = cross_platform.cross_platform_paths()
        self.changed.side_effect = lambda previous, target, prefixes: previous != target and tuple(prefixes) != paths
        release.select(self.github(held(), cross=None), None)

    def test_the_gate_sees_the_sdk_client_api_sync_the_workflow_and_the_lockfile(self):
        paths = cross_platform.cross_platform_paths()
        for changed in ('sdks/typescript/client/src/call.ts', 'apps/api/internal/adapters/chalksfu/adapter.go', 'apps/sync/main.go',
                        '.github/workflows/nightly-cross-engine.yml', 'pnpm-lock.yaml'):
            self.assertTrue(any(changed == prefix or changed.startswith(prefix + '/') for prefix in paths), changed)

    def test_an_override_names_the_cross_platform_result_it_accepts_and_the_automatic_path_never_takes_it(self):
        with patch.dict(os.environ, SCORECARD_OVERRIDE='accepted by a person'):
            audit = release.select(self.github(held(), cross='failed'), None) or release.choose(self.github(held(), cross='failed')).get('scorecard_override')
        self.assertEqual(audit['proof_results'], dict(cross_platform_result='failed'))
        self.assertEqual(self.promoted_sha(self.github(held(), cross=None)), '')

    def test_target_is_the_newest_held_cut_no_pass_covers_or_any_when_forced(self):
        for cross, force, expected in ((None, '', SHA), ('failed', '', SHA), ('passed', '', ''), ('passed', 'true', SHA)):
            with self.subTest(cross=cross, force=force), patch.dict(os.environ, CROSS_PLATFORM_FORCE=force):
                self.output.write_text('')
                cross_platform.target(self.github(held(), cross=cross))
                lines = dict(line.split('=', 1) for line in self.output.read_text().splitlines())
                self.assertEqual(lines['sha'], expected)

    def test_record_binds_the_verdict_to_the_sha_and_run_and_anything_but_passed_is_failed(self):
        api = Mock(spec=GitHub)
        api.record_proof.return_value = 6
        with patch.dict(os.environ, dict(TARGET_SHA=SHA, GITHUB_RUN_ID='77', CROSS_PLATFORM_RESULT='passed')):
            cross_platform.record(api)
        sha, task, info = api.record_proof.call_args.args
        self.assertEqual((sha, task, info['result'], info['run_id']), (SHA, 'nightly-cross-platform', 'passed', '77'))
        with patch.dict(os.environ, dict(TARGET_SHA=SHA, GITHUB_RUN_ID='77', CROSS_PLATFORM_RESULT='cancelled')):
            cross_platform.record(api)
        self.assertEqual(api.record_proof.call_args.args[2]['result'], 'failed')
        with patch.dict(os.environ, dict(TARGET_SHA='main', GITHUB_RUN_ID='77')), self.assertRaises(ValueError):
            cross_platform.record(api)


if __name__ == '__main__':
    unittest.main()
