"""Checks the window node snapshot tooling without a cloud: the templates against what
`deploy` writes for the same node, and `window-image build` end to end with its external commands mocked. The mocks
(doctl, docker, git, ssh, curl, openssl) record what they are asked; the build runs every step from the pinned-key
builder to the snapshot record. What no mock can show (a real boot, a real snapshot) is listed in the README.
"""
import json
import os
import re
import socket
import subprocess
import tempfile
import unittest
from pathlib import Path

from deploy_harness import INFRA, TABLE, DeployHarness
from test_window_boot import load_boot
from window_image_mocks import MOCK, OPENSSL

WINDOW_IMAGE = INFRA / 'window-image'
REVISION = '0123456789abcdef0123456789abcdef01234567'  # what the mocked git reports as HEAD
OPERATOR = '203.0.113.9'
BUILDER = '198.51.100.7'


class TemplateParityTest(DeployHarness):
    """The snapshot's settings are the ones `deploy` would write for the same node, so a change to either template reaches both."""

    def test_window_templates_render_to_what_deploy_installs(self):
        boot = load_boot()
        self.operator_files('staging')
        self.assert_reached_restart(self.run_deploy('staging'))
        deployed = self.installed()
        vcpus = int(next(iter(TABLE['sizes'].values()))['vcpus'])
        name, size = boot.node_size(TABLE, vcpus)
        out = self.root / 'templates'
        out.mkdir()
        subprocess.run([str(WINDOW_IMAGE), 'templates', str(out), 'staging', REVISION, 'sha256:mock'], check=True, env={**os.environ, 'HOME': str(self.root)})
        env_template = (out / 'sfu.env.template').read_text()
        self.assertEqual(sorted(set(re.findall(r'__[A-Z_]+__', env_template))), ['__ANNOUNCE_IP__', '__GOMEMLIMIT__', '__NODE_SIZE__'])
        self.assertEqual(boot.render(env_template, {'ANNOUNCE_IP': '192.0.2.1', 'NODE_SIZE': name, 'GOMEMLIMIT': size['goMemLimit']}),
                         deployed['.config/chalk-sfu/sfu.env'])
        unit_template = (out / 'chalk-sfu.container.template').read_text()
        self.assertEqual(sorted(set(re.findall(r'__[A-Z_]+__', unit_template))), ['__MEMORY_LIMIT__'])
        unit = boot.render(unit_template, {'MEMORY_LIMIT': size['containerMemory']})
        self.assertNotIn('[Install]', unit, 'only the boot unit may start the node')
        self.assertNotIn('Secret=chalk-sfu-otlp', unit, 'a window image carries no ingest token')

        def body(text):
            return [line for line in text.splitlines() if not line.startswith('#') and not line.startswith('[Install]') and line != 'WantedBy=default.target']
        self.assertEqual(body(unit), body(deployed['.config/containers/systemd/chalk-sfu.container']))

    def test_window_capture_templates_render_to_what_deploy_installs(self):
        """A window node's capture worker, tap and limits are the ones a deploy gives a standing node of its size."""
        boot = load_boot()
        self.operator_files('staging', capture=True, tap=True)
        self.assert_reached_restart(self.run_deploy('staging'))
        deployed = self.installed()
        name, size = boot.node_size(TABLE, int(next(iter(TABLE['sizes'].values()))['vcpus']))
        out = self.root / 'templates'
        out.mkdir()
        subprocess.run([str(WINDOW_IMAGE), 'templates', str(out), 'staging', REVISION, 'sha256:mock', 'sha256:capture'], check=True,
                       env={**os.environ, 'HOME': str(self.root), 'CHALK_SFU_PRIVATE_DIR': str(self.private)})

        def body(text):
            return [line for line in text.splitlines() if not line.startswith('#') and not line.startswith('[Install]') and line != 'WantedBy=default.target']
        env_template = (out / 'capture.env.template').read_text()
        self.assertEqual(sorted(set(re.findall(r'__[A-Z_]+__', env_template))), ['__GOMEMLIMIT__'])
        self.assertEqual(boot.render(env_template, {'GOMEMLIMIT': size['capture']['goMemLimit']}), deployed['.config/chalk-sfu/capture.env'])
        unit_template = (out / 'chalk-recorder-capture.container.template').read_text()
        self.assertEqual(sorted(set(re.findall(r'__[A-Z_]+__', unit_template))), ['__CPU_LIMIT__', '__MEMORY_HIGH__', '__MEMORY_LIMIT__'])
        unit = boot.render(unit_template, {'MEMORY_LIMIT': size['capture']['memory'], 'MEMORY_HIGH': f"{int(size['capture']['memory'][:-1]) * 9 // 10}M", 'CPU_LIMIT': size['capture']['cpus']})
        self.assertNotIn('[Install]', unit, 'only the boot unit may start the worker')
        self.assertNotIn('Secret=chalk-sfu-otlp', unit, 'a window image carries no ingest token')
        self.assertEqual(body(unit.replace('sha256:capture', 'IMAGE')), body(deployed['.config/containers/systemd/chalk-recorder-capture.container'].replace('sha256:mock', 'IMAGE')))
        sfu_env = boot.render((out / 'sfu.env.template').read_text(), {'ANNOUNCE_IP': '192.0.2.1', 'NODE_SIZE': name, 'GOMEMLIMIT': size['goMemLimit']})
        self.assertEqual(sfu_env, deployed['.config/chalk-sfu/sfu.env'])
        sfu_unit = boot.render((out / 'chalk-sfu.container.template').read_text(), {'MEMORY_LIMIT': size['containerMemory']})
        self.assertEqual(body(sfu_unit), body(deployed['.config/containers/systemd/chalk-sfu.container']))


class WindowImageBuildTest(DeployHarness):
    """Runs the checkout's copy of `window-image`, so `certs` is the harness's stub and no 1Password is needed."""

    def setUp(self):
        super().setUp()
        self.window = self.deploy.with_name('window-image')
        (self.root / 'bin/mock').write_text(MOCK)
        (self.root / 'bin/nc').symlink_to('mock')
        (self.root / 'bin/openssl').write_text(OPENSSL)
        (self.root / 'bin/openssl').chmod(0o755)
        (self.private / 'staging').mkdir(parents=True)
        for name in ('ca.crt', 'window-server.crt', 'window-server.key'):
            (self.private / 'staging' / name).write_text('x')
        self.env = {
            'PATH': f"{self.root / 'bin'}:{os.environ['PATH']}", 'HOME': str(self.root), 'MOCK_ROOT': str(self.root), 'MOCK_BUILDER': BUILDER,
            'MOCK_OPERATOR': OPERATOR, 'MOCK_HEAD': REVISION, 'MOCK_READY': json.dumps(self.ready()),
            'CHALK_SFU_PRIVATE_DIR': str(self.private), 'SFU_SSH_KEY': str(self.key), 'OPENSSL': str(self.root / 'bin/openssl'),
        }

    def ready(self):
        size = TABLE['sizes']['s-2vcpu-2gb']
        return {'revision': REVISION, 'draining': False, 'allocations': 0, 'packetBudget': size['packetBudget'],
                'host': {'udpReceiveBufferBytes': TABLE['udpBufferBytes'], 'udpSendBufferBytes': TABLE['udpBufferBytes']}}

    def run_window(self, *arguments, **extra):
        return subprocess.run([str(self.window), *arguments], env={**self.env, **extra}, stdin=subprocess.DEVNULL, capture_output=True, text=True, timeout=120)

    def build(self, *arguments, **extra):
        return self.run_window('build', 'staging', '--revision', REVISION, '--control-addresses', '192.0.2.10/32', *arguments, **extra)

    def test_the_build_needs_a_pinned_revision_and_the_control_sources(self):
        for arguments in (['--control-addresses', '192.0.2.10/32'], ['--revision', 'main', '--control-addresses', '192.0.2.10/32'],
                          ['--revision', REVISION], ['--revision', REVISION, '--control-addresses', 'api.example.test'],
                          ['--revision', REVISION, '--control-addresses', '192.0.2.10/32', '--size', 's-9vcpu']):
            with self.subTest(arguments=arguments):
                result = self.run_window('build', 'staging', *arguments)
                self.assertNotEqual(result.returncode, 0)
                self.assertEqual(self.read('doctl-calls').count('droplet create'), 0)

    def test_the_build_refuses_a_checkout_that_is_not_the_pinned_clean_revision(self):
        other = self.build(MOCK_HEAD='f' * 40)
        self.assertIn('the checkout is not at', other.stderr)
        dirty = self.build(MOCK_DIRTY=' M internal/x.go')
        self.assertIn('uncommitted changes', dirty.stderr)
        self.assertNotIn('droplet create', self.read('doctl-calls'))

    def test_the_build_pins_the_builder_host_key_and_deletes_a_builder_it_cannot_reach(self):
        result = self.build(MOCK_SSH='denied')
        self.assertNotEqual(result.returncode, 0)
        self.assertIn('cannot authenticate', result.stderr)
        user_data = self.read('user-data.yaml')
        self.assertIn(f'ufw allow proto tcp from {OPERATOR}/32 to any port 22', user_data)
        self.assertIn('ufw allow proto tcp from 192.0.2.10/32 to any port ' + str(TABLE['ports']['control']), user_data)
        self.assertIn('ufw allow ' + str(TABLE['ports']['mediaTcp']) + '/tcp', user_data)
        self.assertNotIn('${media_tcp_port}', user_data)
        self.assertRegex(user_data, r'ssh_keys:\n  ed25519_private: \|\n    -----BEGIN OPENSSH PRIVATE KEY-----')
        calls = self.read('ssh-calls')
        self.assertIn('StrictHostKeyChecking=yes', calls)
        self.assertNotIn('accept-new', calls)
        self.assertIn('compute droplet delete -f 777', self.read('doctl-calls'))

    def test_a_kept_builder_is_not_deleted_and_is_named(self):
        result = self.build('--keep-builder', MOCK_SSH='denied')
        self.assertNotIn('droplet delete', self.read('doctl-calls'))
        self.assertIn('doctl compute droplet delete -f 777', result.stderr)

    def test_a_full_build_seals_snapshots_records_and_deletes_the_builder(self):
        result = self.build()
        self.assertEqual(result.returncode, 0, result.stderr + result.stdout)
        installed = {str(path.relative_to(self.root / 'node')): path.read_text() for path in (self.root / 'node').rglob('*') if path.is_file()}
        for path in ('etc/chalk-sfu/sfu.env.template', 'etc/chalk-sfu/chalk-sfu.container.template', 'etc/chalk-sfu/window-image.json', 'etc/chalk-sfu/node.json',
                     'usr/local/sbin/chalk-sfu-window-boot', 'etc/systemd/system/chalk-sfu-window.service', 'run/window-seal'):
            self.assertIn(path, installed)
        manifest = json.loads(installed['etc/chalk-sfu/window-image.json'])
        self.assertEqual((manifest['environment'], manifest['revision'], manifest['image_id']), ('staging', REVISION, 'sha256:feedface'))
        self.assertIn('sha256:feedface', installed['etc/chalk-sfu/chalk-sfu.container.template'])
        self.assertNotIn(BUILDER, ''.join(installed.values()), 'the builder address must not be baked into the image')
        commands = self.read('ssh-commands')
        # The node is started by the same unit a clone uses, and proved announcing the builder's own address, before sealing.
        self.assertLess(commands.index('systemctl start chalk-sfu-window.service'), commands.index('bash /run/window-seal'))
        self.assertIn(f"grep -qx 'SFU_ANNOUNCE_IPS={BUILDER}'", commands)
        self.assertIn(f"bash /run/window-seal '{REVISION}' '{BUILDER}' '{OPERATOR}/32'", commands)
        for secret in ('server-cert', 'server-key', 'client-ca'):
            self.assertIn(f'podman secret create chalk-sfu-{secret} -', commands)
        self.assertNotIn('otlp', commands)
        doctl = self.read('doctl-calls')
        self.assertLess(doctl.index('droplet-action power-off 777'), doctl.index('droplet-action snapshot 777'))
        self.assertLess(doctl.index('droplet-action snapshot 777'), doctl.index('droplet delete -f 777'))
        docker = self.read('docker-calls')
        self.assertIn(f'SOURCE_REVISION={REVISION}', docker)
        record = json.loads((self.private / 'staging/window-image-99001.json').read_text())
        self.assertEqual((record['snapshot_id'], record['revision'], record['region']), ('99001', REVISION, 'sgp1'))
        self.assertIn('window-image verify staging 99001', result.stdout)

    def test_a_build_with_capture_conf_bakes_in_the_worker_but_never_an_identity(self):
        (self.private / 'staging/capture.conf').write_text('CONTROL_PLANE_URL=https://api.example.test\nSERVER_NAME=api.example.test\nCAPTURE_TAP=on\n')
        result = self.build()
        self.assertIn('bridge-ca.crt is missing', result.stderr)
        (self.private / 'staging/bridge-ca.crt').write_text('x')
        result = self.build()
        self.assertEqual(result.returncode, 0, result.stderr + result.stdout)
        installed = {str(path.relative_to(self.root / 'node')): path.read_text() for path in (self.root / 'node').rglob('*') if path.is_file()}
        for path in ('etc/chalk-sfu/capture.env.template', 'etc/chalk-sfu/chalk-recorder-capture.container.template'):
            self.assertIn(path, installed)
        manifest = json.loads(installed['etc/chalk-sfu/window-image.json'])
        self.assertEqual((manifest['capture_environment'], manifest['capture_image_id']), ('nightly', 'sha256:feedface'))
        self.assertIn('SFU_CAPTURE_TAP_PATH=/run/chalk-tap/capture.sock', installed['etc/chalk-sfu/sfu.env.template'])
        commands = self.read('ssh-commands')
        self.assertIn('podman secret create chalk-capture-server-ca -', commands)
        self.assertIn('chown 65532:65532 .local/state/chalk-tap', commands)
        self.assertNotIn('chalk-capture-worker', commands, 'a worker identity is issued per node, never baked into the image')
        self.assertIn('Dockerfile.capture', self.read('docker-calls'))

    def test_a_node_that_is_not_ready_or_on_another_revision_is_not_snapshotted(self):
        for change in ({'revision': 'f' * 40}, {'draining': True}, {'allocations': 3}, {'packetBudget': 1}):
            with self.subTest(change=change):
                (self.root / 'doctl-calls').unlink(missing_ok=True)
                result = self.build(MOCK_READY=json.dumps({**self.ready(), **change}))
                self.assertNotEqual(result.returncode, 0)
                self.assertNotIn('droplet-action snapshot', self.read('doctl-calls'))
                self.assertIn('droplet delete -f 777', self.read('doctl-calls'))

    def test_verify_refuses_a_snapshot_that_is_not_this_environments_window_image(self):
        # The mocked doctl answers `snapshot get` with nothing a window image has; the clone and its firewall are never made.
        result = self.run_window('verify', 'staging', '99001', '--revision', REVISION)
        self.assertNotEqual(result.returncode, 0)
        self.assertNotIn('droplet create', self.read('doctl-calls'))

    def test_transfer_copies_the_snapshot_only_to_regions_that_lack_it(self):
        result = self.run_window('transfer', 'staging', '99001', 'sgp1', 'fra1', MOCK_VERIFY='1', MOCK_REGIONS='sgp1')
        self.assertEqual(result.returncode, 0, result.stderr)
        doctl = self.read('doctl-calls')
        self.assertIn('compute image-action transfer 99001 --region fra1 --wait', doctl)
        self.assertNotIn('--region sgp1', doctl)
        again = self.run_window('transfer', 'staging', '99001', 'sgp1', 'fra1', MOCK_VERIFY='1', MOCK_REGIONS='sgp1,fra1')
        self.assertEqual(again.returncode, 0, again.stderr)
        self.assertEqual(self.read('doctl-calls').count('image-action transfer'), 1, 'a region that has the snapshot gets no second copy')

    def test_transfer_refuses_another_environments_snapshot_or_a_bad_region(self):
        other = self.run_window('transfer', 'production', '99001', 'fra1', MOCK_VERIFY='1')
        self.assertNotEqual(other.returncode, 0)
        self.assertIn('not a production window image', other.stderr)
        bad = self.run_window('transfer', 'staging', '99001', 'fra1;id', MOCK_VERIFY='1', MOCK_REGIONS='sgp1')
        self.assertNotEqual(bad.returncode, 0)
        self.assertNotIn('image-action', self.read('doctl-calls'))

    def test_verify_cleans_up_by_id_and_surfaces_a_failed_delete(self):
        command = ('verify', 'staging', '99001', '--revision', REVISION)
        good = self.run_window(*command, MOCK_VERIFY='1')
        self.assertEqual(good.returncode, 0, good.stderr)
        self.assertIn('firewall delete -f test-firewall', self.read('doctl-calls'))
        (self.root / 'doctl-calls').unlink()
        leak = self.run_window(*command, MOCK_VERIFY='1', MOCK_DELETE_FAIL='1')
        self.assertNotEqual(leak.returncode, 0)
        self.assertIn('droplet delete -f 777', leak.stderr)
        self.assertNotIn('firewall delete', self.read('doctl-calls'))

    def test_builder_id_is_known_if_address_lookup_fails(self):
        result = self.build(MOCK_NO_ADDRESS='1')
        self.assertNotEqual(result.returncode, 0)
        self.assertIn('droplet get 777', self.read('doctl-calls'))
        self.assertIn('droplet delete -f 777', self.read('doctl-calls'))


class WindowServerCertificateTest(unittest.TestCase):
    def test_the_window_certificate_has_its_own_key_and_passes_the_builds_check(self):
        help_text = subprocess.run(['openssl', 'verify', '-help'], capture_output=True, text=True)
        if 'verify_hostname' not in help_text.stdout + help_text.stderr:
            self.skipTest('this openssl cannot verify a host name')
        with tempfile.TemporaryDirectory() as directory:
            env = {**os.environ, 'CHALK_SFU_PRIVATE_DIR': directory}
            certs = str(INFRA / 'certs')
            for command in (['ca'], ['server'], ['window-server']):
                subprocess.run([certs, 'bench', *command], env=env, check=True, capture_output=True, timeout=60)
            bench = Path(directory) / 'bench'
            for name in ('server', 'window-server'):
                subprocess.run(['openssl', 'verify', '-CAfile', str(bench / 'ca.crt'), '-purpose', 'sslserver', '-verify_hostname', 'chalk-sfu', str(bench / f'{name}.crt')],
                               check=True, capture_output=True)
            self.assertNotEqual((bench / 'server.key').read_text(), (bench / 'window-server.key').read_text(), 'a leaked snapshot must not expose the static nodes key')
            pubkey = lambda name: subprocess.run(['openssl', 'x509', '-in', str(bench / f'{name}.crt'), '-noout', '-pubkey'], check=True, capture_output=True, text=True).stdout
            self.assertEqual(pubkey('window-server'), subprocess.run(['openssl', 'pkey', '-in', str(bench / 'window-server.key'), '-pubout'], check=True, capture_output=True, text=True).stdout)


class StaticChecks(unittest.TestCase):
    def test_boot_unit_and_scripts_are_consistent(self):
        unit = (INFRA / 'window-boot.service').read_text()
        self.assertIn('ExecStart=/usr/local/sbin/chalk-sfu-window-boot', unit)
        self.assertIn('Restart=on-failure', unit)
        seal = (INFRA / 'window-seal').read_text()
        # Everything the builder used to get in is on the seal's list.
        for word in ('authorized_keys', 'ssh_host_', 'mask ssh.service ssh.socket', 'cloud-init clean', 'operator.*', 'otlp-*', '50-cloud-init.yaml', 'vendor_data: {enabled: false}', 'systemd-networkd-wait-online.service'):
            self.assertIn(word, seal)
        for script in ('window-image', 'window-seal'):
            subprocess.run(['bash', '-n', str(INFRA / script)], check=True)

    def test_the_node_never_opens_ssh_or_takes_a_key_from_user_data(self):
        for name in ('window-boot', 'window-boot.service'):
            text = (INFRA / name).read_text()
            self.assertNotRegex(text, r'user.data|userdata|authorized_keys|ssh', f'{name} must not read or open anything over SSH')
        # The one thing the controller sends a node at launch is its capture worker identity, in a tmpfs directory.
        boot = (INFRA / 'window-boot').read_text()
        self.assertEqual(re.findall(r"Path\('(/run/[^']+)'\)", boot), ['/run/chalk-window-capture'])


if __name__ == '__main__':
    unittest.main()
