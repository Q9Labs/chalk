import os
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

import daily_check
from test_live_calls import BUSY, QUIET, readiness


class DailyCheckTests(unittest.TestCase):
    def run_check(self, answer):
        with tempfile.TemporaryDirectory() as folder:
            output, summary = Path(folder, 'output'), Path(folder, 'summary')
            env = {'LIVE_CALLS_API_URL': 'https://api.example', 'LIVE_CALLS_API_TOKEN': 'token', 'GITHUB_OUTPUT': str(output), 'GITHUB_STEP_SUMMARY': str(summary)}
            with patch.dict(os.environ, env, clear=True), readiness(answer):
                daily_check.main()
            return output.read_text(), summary.read_text()

    def test_the_check_runs_only_while_nobody_is_in_a_call(self):
        self.assertEqual(self.run_check(QUIET)[0], 'running=false\n')
        output, summary = self.run_check(BUSY)
        self.assertEqual(output, 'running=true\n')
        self.assertIn('Skipped: people are in calls', summary)
        self.assertNotRegex(summary, r'\d')  # The count is usage data and this log is public.

    def test_an_api_that_does_not_answer_fails_the_run_instead_of_skipping_it(self):
        for answer in (OSError('down'), b'{}'):
            with self.subTest(answer=answer), self.assertRaises(SystemExit) as stopped:
                self.run_check(answer)
            self.assertIn('live calls unknown', str(stopped.exception.code))


if __name__ == '__main__':
    unittest.main()
