"""The colocated capture worker in the SFU release: its source, its install on behind nodes and its identities."""
import os
import subprocess
import tempfile
import unittest
from pathlib import Path

import sfu_nodes
from sfu_nodes import NodeError
from sfu_nodes_harness import Repository, RunHarness, issue_certificate


class WorkerSourceTest(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.repo = Repository(directory.name)
        self.worker = self.repo.worker()

    def source(self, target='HEAD'):
        return sfu_nodes.worker_source_commit(self.repo.root, target)

    def test_the_worker_builds_from_its_main_package_and_every_package_it_imports(self):
        self.repo.commit('apps/api/internal/recorderworker/upload.go', 'package recorderworker\n\nimport (\n\t"context"\n\n\t"github.com/q9labs/chalk/apps/api/internal/recordingbundle"\n)\n')
        self.repo.commit('apps/api/internal/recordingbundle/doc.go', 'package recordingbundle\n\nconst name = "github.com/q9labs/chalk/apps/api/internal/never"\n')
        self.assertEqual(sfu_nodes.worker_packages(self.repo.root, 'HEAD'), [
            'apps/api/cmd/recorder-capture', 'apps/api/internal/recorderworker', 'apps/api/internal/recordingbundle', 'features/media/sfu/protocol'])

    def test_a_change_the_worker_builds_from_moves_its_source(self):
        for path in ('apps/api/internal/recorderworker/next.go', 'features/media/sfu/protocol/tap.go', 'apps/api/go.sum', 'infrastructure/sfu/Dockerfile.capture'):
            changed = self.repo.commit(path)
            self.assertEqual(self.source(), changed, path)

    def test_an_api_change_the_worker_does_not_build_from_leaves_its_source(self):
        for path in ('apps/api/internal/spaces/space.go', 'apps/api/internal/recorderworker/worker_test.go', 'apps/api/internal/recorderworker/README.md', 'apps/web/page.ts'):
            self.repo.commit(path)
        self.assertEqual(self.source(), self.worker)


class WorkerRunTest(RunHarness):
    def test_a_node_whose_capture_worker_is_missing_or_behind_is_deployed_when_the_bundle_installs_workers(self):
        self.capture_on()
        self.nodes('10.0.0.1 sfu-1\n10.0.0.2 sfu-2\n10.0.0.3 sfu-3\n10.0.0.4 sfu-4\n')
        self.node('10.0.0.1', self.head, worker={'installed': False})
        self.node('10.0.0.2', self.head, worker={'installed': True, 'revision': self.new, 'state': 'active'})
        self.node('10.0.0.3', self.head)
        self.node('10.0.0.4', self.head, worker={'installed': True, 'revision': self.worker, 'state': 'active'})
        lines = '\n'.join(self.run_command('deploy'))
        self.assertEqual(self.deployed(), ['production 10.0.0.1', 'production 10.0.0.2', 'production 10.0.0.3'])
        self.assertIn('no capture worker is installed', lines)
        self.assertIn(f'capture worker build {self.new[:12]} predates worker source {self.worker[:12]}', lines)
        self.assertIn('did not say which capture worker it runs', lines)

    def test_a_revoked_worker_is_down_on_purpose_and_an_unrelated_api_change_restarts_nothing(self):
        self.capture_on()
        self.nodes('10.0.0.1 sfu-1\n')
        self.node('10.0.0.1', self.head, worker={'installed': True, 'revision': self.head, 'state': 'failed'})
        self.repo.commit('apps/api/internal/spaces/space.go')
        self.head = self.repo.other()
        self.run_command('deploy')
        self.assertEqual(self.deployed(), [])

    def test_without_capture_conf_the_worker_is_not_the_release_s(self):
        self.nodes('10.0.0.1 sfu-1\n')
        self.node('10.0.0.1', self.head, worker={'installed': False})
        self.run_command('deploy')
        self.assertEqual(self.deployed(), [])


class WorkerCertificateTest(unittest.TestCase):
    issue = staticmethod(issue_certificate)

    def test_with_capture_conf_every_node_s_worker_identity_must_last_two_weeks(self):
        with tempfile.TemporaryDirectory() as name:
            directory = Path(name)
            self.issue(directory, 'operator.crt', 30)
            self.issue(directory, 'server.crt', 90)
            (directory / 'capture.conf').write_text('')
            (directory / 'nodes').write_text('10.0.0.1 sfu-1\n# retired\n10.0.0.2 sfu-2  # standby\n')
            self.issue(directory, 'capture-worker-sfu-1.crt', 90)
            with self.assertRaisesRegex(NodeError, r'missing .*capture-worker-sfu-2\.crt'):
                sfu_nodes.check_certificates(directory)
            self.issue(directory, 'capture-worker-sfu-2.crt', 10)
            with self.assertRaisesRegex(NodeError, r'capture-worker-sfu-2\.crt expires within 15 days'):
                sfu_nodes.check_certificates(directory)
            self.issue(directory, 'capture-worker-sfu-2.crt', 90)
            sfu_nodes.check_certificates(directory)
            (directory / 'nodes').write_text('10.0.0.1 sfu-1\n10.0.0.2\n')
            with self.assertRaisesRegex(NodeError, 'name its node ID'):
                sfu_nodes.check_certificates(directory)


class WorkerBundleTest(unittest.TestCase):
    CI_SECRET = Path(sfu_nodes.SFU_DIRECTORY) / 'ci-secret'

    def unpack(self, value, destination):
        return subprocess.run([str(self.CI_SECRET), 'unpack', 'production', str(destination)], env={**os.environ, 'CHALK_SFU_DEPLOY_BUNDLE': value}, capture_output=True, text=True)

    def test_publish_with_capture_conf_issues_each_node_a_90_day_worker_identity_from_the_capture_ca(self):
        with tempfile.TemporaryDirectory() as name:
            root = Path(name)
            operator = root / 'operator' / 'production'
            operator.mkdir(parents=True)
            for file in ('server.crt', 'server.key', 'known_hosts', 'capture.conf', 'bridge-ca.crt'):
                (operator / file).write_text(file)
            (operator / 'nodes').write_text('10.0.0.1 sgp1-a\n10.0.0.2 fra1-a  # second\n')
            keys = root / 'keys'
            keys.mkdir()
            for ca in ('ca', 'capture-ca'):
                subprocess.run(['openssl', 'req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:P-256', '-nodes', '-subj', f'/CN={ca}', '-days', '30',
                                '-addext', 'basicConstraints=critical,CA:TRUE', '-addext', 'keyUsage=critical,keyCertSign',
                                '-keyout', str(keys / f'{ca}.key'), '-out', str(operator / f'{ca}.crt')], check=True, capture_output=True)
            (root / 'ssh_key').write_text('ssh_key')
            fake = root / 'bin'
            fake.mkdir()
            # 2password hands certs the CA key the item names; gh keeps the secret it is given.
            (fake / '2password').write_text(f'#!/bin/sh\ncase "$2" in *Capture*) cat {keys}/capture-ca.key ;; *) cat {keys}/ca.key ;; esac\n')
            (fake / 'gh').write_text(f'#!/bin/sh\ncat > {root}/secret\n')
            for tool in ('2password', 'gh'):
                (fake / tool).chmod(0o755)
            env = {**os.environ, 'PATH': f'{fake}:{os.environ["PATH"]}', 'CHALK_SFU_PRIVATE_DIR': str(root / 'operator'), 'SFU_SSH_KEY': str(root / 'ssh_key')}
            published = subprocess.run([str(self.CI_SECRET), 'publish', 'production'], env=env, capture_output=True, text=True, timeout=120)
            self.assertEqual(published.returncode, 0, published.stderr)
            result = self.unpack((root / 'secret').read_text(), root / 'out')
            self.assertEqual(result.returncode, 0, result.stderr)
            bundle = root / 'out' / 'production'
            for file in ('capture.conf', 'capture-ca.crt', 'bridge-ca.crt'):
                self.assertEqual((bundle / file).read_text(), (operator / file).read_text())
            for node in ('sgp1-a', 'fra1-a'):
                certificate = str(bundle / f'capture-worker-{node}.crt')
                subprocess.run(['openssl', 'verify', '-CAfile', str(operator / 'capture-ca.crt'), certificate], check=True, capture_output=True)
                self.assertEqual(subprocess.run(['openssl', 'x509', '-in', certificate, '-noout', '-checkend', str(89 * 86400)], capture_output=True).returncode, 0)
                self.assertTrue((bundle / f'capture-worker-{node}.key').is_file())
            self.assertFalse(list(operator.glob('capture-worker-*')), 'the operator directory keeps its own identities')


if __name__ == '__main__':
    unittest.main()
