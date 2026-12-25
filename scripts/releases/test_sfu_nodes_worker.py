"""The colocated capture worker in the SFU release: its source, its install on behind nodes and its identities."""
import json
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
    def test_a_current_sfu_whose_worker_is_missing_behind_or_unknown_gets_only_its_worker(self):
        self.capture_on()
        self.nodes('10.0.0.1 sfu-1\n10.0.0.2 sfu-2\n10.0.0.3 sfu-3\n10.0.0.4 sfu-4\n')
        self.node('10.0.0.1', self.head, worker={'installed': False})
        self.node('10.0.0.2', self.head, worker=self.running('sfu-2', self.new))
        self.node('10.0.0.3', self.head)
        self.node('10.0.0.4', self.head, worker=self.running('sfu-4', self.worker))
        lines = '\n'.join(self.run_command('deploy'))
        self.assertEqual(self.deployed(), ['production 10.0.0.1 --worker-only', 'production 10.0.0.2 --worker-only', 'production 10.0.0.3 --worker-only'])
        self.assertIn('no capture worker is installed', lines)
        self.assertIn(f'capture worker build {self.new[:12]} predates worker source {self.worker[:12]}', lines)
        self.assertIn('did not say which capture worker it runs', lines)

    def test_a_node_whose_sfu_is_behind_gets_the_whole_deploy(self):
        self.capture_on()
        self.nodes('10.0.0.1 sfu-1\n')
        self.node('10.0.0.1', self.old, worker={'installed': False})
        self.run_command('deploy')
        self.assertEqual(self.deployed(), ['production 10.0.0.1'])

    def test_a_rollback_leaves_a_newer_sfu_running_and_installs_only_its_missing_worker(self):
        self.capture_on()
        newer = self.repo.sfu()
        self.nodes('10.0.0.1 sfu-1\n')
        self.node('10.0.0.1', newer, worker={'installed': False})
        lines = self.run_command('deploy')
        self.assertEqual(self.deployed(), ['production 10.0.0.1 --worker-only'])
        self.assertEqual(json.loads((self.state / '10.0.0.1').read_text())['revision'], newer)
        self.assertIn('node 1: deploying the capture worker only', lines)

    def test_an_sfu_without_the_capture_tap_the_bundle_s_worker_reads_gets_the_whole_deploy_only_when_its_source_is_behind(self):
        self.capture_on()
        (self.private / 'capture.conf').write_text('CONTROL_PLANE_URL=https://control.invalid\nCAPTURE_TAP=on\n')
        self.nodes('10.0.0.1 sfu-1\n10.0.0.2 sfu-2\n')
        self.node('10.0.0.1', self.old, worker={**self.running('sfu-1', self.new), 'sfuCaptureTap': False})
        self.node('10.0.0.2', self.head, worker={**self.running('sfu-2', self.new), 'sfuCaptureTap': True})
        self.run_command('deploy')
        self.assertEqual(self.deployed(), ['production 10.0.0.1', 'production 10.0.0.2 --worker-only'])

    def test_a_rollback_never_redeploys_a_newer_sfu_for_the_tap_and_takes_its_worker_off(self):
        # The target is older than both nodes' SFU and predates the tap; the bundle's worker reads one, neither SFU opens it.
        self.capture_on()
        (self.private / 'capture.conf').write_text('CONTROL_PLANE_URL=https://control.invalid\nCAPTURE_TAP=on\n')
        newer = self.repo.sfu()
        self.nodes('10.0.0.1 sfu-1\n10.0.0.2 sfu-2\n')
        self.node('10.0.0.1', newer, worker={'installed': False, 'sfuCaptureTap': False})
        self.node('10.0.0.2', newer, worker={**self.running('sfu-2', self.new), 'sfuCaptureTap': False})
        lines = self.run_command('deploy')
        self.assertEqual(self.deployed(), ['production 10.0.0.2 --worker-only'])
        for address in ('10.0.0.1', '10.0.0.2'):
            ready = json.loads((self.state / address).read_text())
            self.assertEqual((ready['revision'], ready['captureWorker']['installed']), (newer, False))
        for label in ('node 1', 'node 2'):
            self.assertIn('the tap needs a separate deploy of an SFU build that opens one', next(line for line in lines if line.startswith(f'{label}: current')))

    def test_a_worker_running_an_older_identity_than_the_bundle_s_gets_the_new_one_without_an_sfu_restart(self):
        self.capture_on()
        self.nodes('10.0.0.1 sfu-1\n')
        self.node('10.0.0.1', self.head, worker=self.running('sfu-1', self.head))
        (self.private / 'capture-worker-sfu-1.crt').write_text('renewed identity of sfu-1\n')
        lines = '\n'.join(self.run_command('deploy'))
        self.assertEqual(self.deployed(), ['production 10.0.0.1 --worker-only'])
        self.assertIn('another identity than the bundle has', lines)

    def test_a_stopped_worker_is_started_and_one_the_control_plane_still_revokes_may_stay_down(self):
        self.capture_on()
        self.nodes('10.0.0.1 sfu-1\n')
        revoked = {'installed': True, 'revision': '', 'state': 'failed', 'exitStatus': 78, 'certificate': ''}
        self.node('10.0.0.1', self.head, worker=revoked)
        (self.state / 'worker-exit').write_text('78')
        lines = self.run_command('deploy')
        self.assertEqual(self.deployed(), ['production 10.0.0.1 --worker-only'])
        self.assertIn('node 1: current: build', lines[-1])
        self.assertIn('capture worker is revoked and stays down', lines[-1])
        # Restored: the next release starts it and it runs.
        (self.state / 'worker-exit').unlink()
        self.node('10.0.0.1', self.head, worker=revoked)
        self.run_command('deploy')
        self.assertEqual(json.loads((self.state / '10.0.0.1').read_text())['captureWorker']['state'], 'active')

    def test_a_worker_that_will_not_start_for_another_reason_fails_the_release(self):
        self.capture_on()
        self.nodes('10.0.0.1 sfu-1\n')
        self.node('10.0.0.1', self.head, worker={'installed': True, 'revision': '', 'state': 'failed', 'exitStatus': 1, 'certificate': ''})
        (self.state / 'worker-exit').write_text('1')
        with self.assertRaisesRegex(NodeError, r'still behind after the deploy: .*capture worker is failed \(exit 1\)'):
            self.run_command('deploy')

    def test_a_running_current_worker_and_an_unrelated_api_change_restart_nothing(self):
        self.capture_on()
        self.nodes('10.0.0.1 sfu-1\n')
        self.node('10.0.0.1', self.head, worker=self.running('sfu-1', self.head))
        self.repo.commit('apps/api/internal/spaces/space.go')
        self.head = self.repo.other()
        self.run_command('deploy')
        self.assertEqual(self.deployed(), [])

    def test_a_bundle_without_the_node_s_identity_fails_before_any_deploy(self):
        self.capture_on()
        self.nodes('10.0.0.1 sfu-9\n')
        self.node('10.0.0.1', self.old, worker={'installed': False})
        with self.assertRaisesRegex(NodeError, 'no capture worker identity'):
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
            (directory / 'nodes').write_text('10.0.0.1 sfu-1 12\n# retired\n10.0.0.2 sfu-2  # standby\n')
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
            (operator / 'nodes').write_text('10.0.0.1 sgp1-a 12\n10.0.0.2 fra1-a  # second\n')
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
            (fake / '2password').write_text(f'''#!/bin/sh
case "$2" in
  'op://dev/chalk - prod - private key - sfu-service-ca/credential') cat {keys}/ca.key ;;
  'op://dev/chalk - prod - private key - sfu-capture-ca/credential') cat {keys}/capture-ca.key ;;
  *) echo "no such item: $2" >&2; exit 1 ;;
esac
''')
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
            self.assertEqual((bundle / 'nodes').read_text(), (operator / 'nodes').read_text())
            (root / 'secret').unlink()
            (operator / 'nodes').write_text('10.0.0.1 sgp1-a 12\n10.0.0.2 fra1-a 13\n')
            refused = subprocess.run([str(self.CI_SECRET), 'publish', 'production'], env=env, capture_output=True, text=True, timeout=120)
            self.assertIn('10.0.0.2 "13" recording places', refused.stderr)
            self.assertEqual((refused.returncode, (root / 'secret').exists()), (1, False), 'a wrong number of recording places never reaches a release')


if __name__ == '__main__':
    unittest.main()
