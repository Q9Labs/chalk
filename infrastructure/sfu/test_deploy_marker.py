import os
import subprocess
import tempfile
import unittest
from pathlib import Path

DEPLOY = Path(__file__).with_name('deploy')


class DeployMarkerTest(unittest.TestCase):
    """The deploy's own mark_deploy, run with a fake `node`, because the harness stops before the restart it marks."""

    def mark(self, environment, node_exit=0):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            (root / 'otlp-log-headers').write_text('Authorization=Bearer%20node-token,X-Axiom-Dataset=staging-logs\n')
            (root / 'node').write_text(f'#!/bin/sh\necho "$@|$AXIOM_TOKEN|$AXIOM_LOG_DATASET$CHALK_LOG_DATASET|$OTEL_EXPORTER_OTLP_LOGS_HEADERS"\nexit {node_exit}\n')
            (root / 'node').chmod(0o755)
            source = DEPLOY.read_text()
            function = source[source.index('mark_deploy() {'):].split('\n}\n')[0] + '\n}\n'
            script = f'set -euo pipefail\nenvironment={environment} dir={root} revision=abcdef12 restarted_at=1798106400\n{function}mark_deploy succeeded\necho went on\n'
            env = {'PATH': f'{root}:{os.environ["PATH"]}', 'AXIOM_TOKEN': 'shell-token', 'CHALK_LOG_DATASET': 'chalk-api-prod'}
            return subprocess.run(['bash', '-c', script, str(DEPLOY)], env=env, capture_output=True, text=True, timeout=30)

    def test_the_marker_uses_the_nodes_log_token_and_not_the_shells(self):
        result = self.mark('staging')
        self.assertIn('--service sfu --environment staging --commit abcdef12 --status succeeded --started 1798106400|||Authorization=Bearer%20node-token,X-Axiom-Dataset=staging-logs\n', result.stdout)

    def test_a_failed_marker_never_stops_the_deploy(self):
        result = self.mark('staging', node_exit=3)
        self.assertEqual((result.returncode, result.stdout.splitlines()[-1]), (0, 'went on'))
        self.assertIn('was not marked', result.stderr)

    def test_a_bench_node_is_not_marked(self):
        self.assertEqual(self.mark('bench').stdout, 'went on\n')


if __name__ == '__main__':
    unittest.main()
