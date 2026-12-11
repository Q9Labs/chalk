"""GitHub.request replays only what is safe to repeat."""
import os
import subprocess
import unittest
from unittest.mock import patch

from github_release import GitHub


class GitHubReplayTests(unittest.TestCase):
    """A transient failure replays reads and deployment statuses; a POST that may have created a deployment never replays."""

    def run_calls(self, route, data, *results):
        calls = []

        class Process:
            pid = 0

            def __init__(self, command, **_):
                calls.append(command)
                self.returncode, self.stdout_bytes, self.stderr_bytes = results[len(calls) - 1]

            def communicate(self, input=None, timeout=None):
                return self.stdout_bytes, self.stderr_bytes

        with patch.dict(os.environ, {'GITHUB_REPOSITORY': 'Q9Labs/chalk'}):
            github = GitHub()
        with patch('github_release.subprocess.Popen', Process), patch('github_release.backoff_sleep'), \
             patch('sys.stderr'), patch('builtins.print'):
            try:
                return github.request(route, data), len(calls)
            except subprocess.CalledProcessError:
                return None, len(calls)

    EMPTY_BODY = (1, b'', b'unexpected end of JSON input\n')

    def test_a_status_post_replays_after_an_empty_response(self):
        # Cut nightly run 48660116432 lost a fully proved cut to one empty response here.
        result, calls = self.run_calls('deployments/1/statuses', {'state': 'success'}, self.EMPTY_BODY, (0, b'{"id": 7}', b''))
        self.assertEqual((result, calls), ({'id': 7}, 2))

    def test_a_deployment_post_never_replays(self):
        result, calls = self.run_calls('deployments', {'ref': 'abc'}, self.EMPTY_BODY, (0, b'{"id": 7}', b''))
        self.assertEqual((result, calls), (None, 1))

    def test_a_status_post_does_not_replay_a_client_error(self):
        result, calls = self.run_calls('deployments/1/statuses', {'state': 'success'}, (1, b'', b'HTTP 422: Validation Failed\n'), (0, b'{}', b''))
        self.assertEqual((result, calls), (None, 1))


if __name__ == '__main__':
    unittest.main()
