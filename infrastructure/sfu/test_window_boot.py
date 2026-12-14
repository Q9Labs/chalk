"""Window node startup checks without cloud services."""
import contextlib
import importlib.machinery
import importlib.util
import io
import itertools
import json
import subprocess
import tempfile
import unittest
from pathlib import Path
from unittest import mock

from deploy_harness import INFRA, TABLE

REVISION = '0123456789abcdef0123456789abcdef01234567'


def load_boot():
    loader = importlib.machinery.SourceFileLoader('window_boot', str(INFRA / 'window-boot'))
    spec = importlib.util.spec_from_loader('window_boot', loader)
    module = importlib.util.module_from_spec(spec)
    loader.exec_module(module)
    return module


class WindowBootTest(unittest.TestCase):
    def setUp(self):
        self.boot = load_boot()

    def address(self, *answers):
        """Asks with a clock that a quarter-second pause advances, and a budget that covers exactly the answers."""
        replies, now = iter(answers), [0.0]

        def fetch(timeout):
            self.assertLessEqual(timeout, 3.0)
            reply = next(replies)
            if isinstance(reply, Exception):
                raise reply
            return reply

        def sleep(seconds):
            self.assertEqual(seconds, 0.25)
            now[0] += seconds
        return self.boot.public_ipv4(fetch, budget=0.25 * len(answers), sleep=sleep, clock=lambda: now[0])

    def test_a_public_address_is_taken_and_trimmed(self):
        self.assertEqual(self.address('159.89.10.20\n'), '159.89.10.20')

    def test_an_address_that_cannot_be_announced_is_never_taken(self):
        for bad in ('10.1.2.3', '192.168.0.4', '127.0.0.1', '169.254.169.254', '100.64.0.1', '0.0.0.0', '224.0.0.1', '', 'not an address', '2001:db8::1', '<html>'):
            with self.subTest(bad=bad), self.assertRaises(SystemExit):
                self.address(bad)

    def test_a_slow_metadata_service_is_waited_for(self):
        self.assertEqual(self.address(OSError('refused'), '10.0.0.5', '159.89.10.20'), '159.89.10.20')

    def test_the_address_is_asked_for_every_quarter_second_for_two_minutes(self):
        now, asked = [0.0], []

        def fetch(timeout):
            asked.append(now[0])
            raise OSError('not yet')

        def sleep(seconds):
            now[0] += seconds
        with self.assertRaises(SystemExit):
            self.boot.public_ipv4(fetch, sleep=sleep, clock=lambda: now[0])
        self.assertEqual(asked[:3], [0.0, 0.25, 0.5])
        self.assertGreaterEqual(asked[-1], 119.5)
        self.assertLess(asked[-1], 120.0)

    def test_a_hanging_metadata_service_cannot_stretch_the_budget(self):
        now = [0.0]

        def fetch(timeout):
            now[0] += timeout
            raise OSError('timed out')
        with self.assertRaises(SystemExit):
            self.boot.public_ipv4(fetch, sleep=lambda seconds: now.__setitem__(0, now[0] + seconds), clock=lambda: now[0])
        self.assertLessEqual(now[0], 123.0)

    def test_the_node_size_follows_the_vcpu_count_in_the_node_table(self):
        name, size = self.boot.node_size(TABLE, 2)
        self.assertEqual((name, size['vcpus']), ('s-2vcpu-2gb', 2))
        with self.assertRaises(SystemExit):
            self.boot.node_size(TABLE, 3)

    def test_an_unfilled_placeholder_is_an_error(self):
        self.assertEqual(self.boot.render('a=__X__', {'X': '1'}), 'a=1')
        with self.assertRaises(SystemExit):
            self.boot.render('a=__X__ b=__Y__', {'X': '1'})

    def test_boot_writes_the_settings_and_starts_the_node_as_the_node_user(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            config, home = root / 'etc', root / 'home'
            config.mkdir()
            (home / '.config/chalk-sfu').mkdir(parents=True)
            (home / '.config/containers/systemd').mkdir(parents=True)
            (config / 'window-image.json').write_text(json.dumps({'revision': REVISION}))
            (config / 'node.json').write_text(json.dumps(TABLE))
            (config / 'sfu.env.template').write_text('SFU_ANNOUNCE_IPS=__ANNOUNCE_IP__\nSFU_NODE_SIZE=__NODE_SIZE__\nGOMEMLIMIT=__GOMEMLIMIT__\n')
            (config / 'chalk-sfu.container.template').write_text('PodmanArgs=--memory=__MEMORY_LIMIT__\n')
            account = mock.Mock(pw_dir=str(home), pw_uid=1001, pw_gid=1001)
            commands = []
            with mock.patch.object(self.boot, 'CONFIG', config), mock.patch.object(self.boot.pwd, 'getpwnam', return_value=account), \
                    mock.patch.object(self.boot.os, 'chown'), mock.patch.object(self.boot.os, 'sched_getaffinity', create=True, return_value={0, 1}), \
                    mock.patch.object(self.boot, 'fetch_metadata', return_value='159.89.10.20'), \
                    mock.patch.object(self.boot, 'local_addresses', return_value={'159.89.10.20'}), \
                    mock.patch.object(self.boot.subprocess, 'run', side_effect=lambda command, **_: commands.append(command) or mock.Mock(returncode=int('-C' in command))):
                with contextlib.redirect_stdout(io.StringIO()):
                    self.boot.main()
            size = TABLE['sizes']['s-2vcpu-2gb']
            self.assertEqual((home / '.config/chalk-sfu/sfu.env').read_text(),
                             f"SFU_ANNOUNCE_IPS=159.89.10.20\nSFU_NODE_SIZE=s-2vcpu-2gb\nGOMEMLIMIT={size['goMemLimit']}\n")
            self.assertEqual((home / '.config/containers/systemd/chalk-sfu.container').read_text(), f"PodmanArgs=--memory={size['containerMemory']}\n")
            self.assertEqual((home / '.config/chalk-sfu/sfu.env').stat().st_mode & 0o777, 0o600)
            block = ['OUTPUT', '-d', '169.254.169.254', '-m', 'owner', '!', '--uid-owner', '0', '-j', 'REJECT']
            self.assertEqual(commands, [
                ['systemctl', 'start', 'user@1001.service'],
                ['iptables', '-w', '-C', *block], ['iptables', '-w', '-I', *block],
                ['systemctl', '--user', '-M', 'chalk-sfu@', 'daemon-reload'],
                ['systemctl', '--user', '-M', 'chalk-sfu@', 'restart', 'chalk-sfu.service'],
            ])

    def boot_with_capture(self, node, identity=True, san=None, installed_before=False, existing=(), failing=()):
        """Boots a node from a capture image; returns its commands, installed files, stderr and the secrets created.
        The fake Podman behaves as 4.9 does: --replace of an absent secret and a second create without it both fail.
        existing names secrets already on the node; a command containing a word of failing fails."""
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        root = Path(directory.name)
        config, home, run = root / 'etc', root / 'home', root / 'run'
        for path in (config, home / '.config/chalk-sfu', home / '.config/containers/systemd', run):
            path.mkdir(parents=True)
        (config / 'window-image.json').write_text(json.dumps({'revision': REVISION, 'capture_environment': 'production'}))
        (config / 'node.json').write_text(json.dumps(TABLE))
        (config / 'sfu.env.template').write_text('SFU_ANNOUNCE_IPS=__ANNOUNCE_IP__\nSFU_NODE_SIZE=__NODE_SIZE__\nGOMEMLIMIT=__GOMEMLIMIT__\n')
        (config / 'chalk-sfu.container.template').write_text('PodmanArgs=--memory=__MEMORY_LIMIT__\n')
        (config / 'capture.env.template').write_text('GOMEMLIMIT=__GOMEMLIMIT__\n')
        (config / 'chalk-recorder-capture.container.template').write_text('PodmanArgs=--memory=__MEMORY_LIMIT__\nPodmanArgs=--cpus=__CPU_LIMIT__\nMemoryHigh=__MEMORY_HIGH__\n')
        if identity:
            (run / 'worker.crt').write_text('certificate')
            (run / 'worker.key').write_text('key')
        if installed_before:
            (home / '.config/containers/systemd/chalk-recorder-capture.container').write_text('installed by the first boot')
        if san is None:
            san = f"URI:spiffe://chalkmeet.com/environment/production/capture/{self.boot.capture_worker_id('production', node)}"
        account = mock.Mock(pw_dir=str(home), pw_uid=1001, pw_gid=1001)
        commands, secrets, present = [], {}, set(existing)

        def run_command(command, **options):
            commands.append(command)
            failed = mock.Mock(returncode=125)
            if any(word in ' '.join(command) for word in failing):
                if options.get('check'):
                    raise subprocess.CalledProcessError(1, command)
                return failed
            if command[:3] == ['iptables', '-w', '-C']:
                return failed
            if command[0] == 'openssl':
                return mock.Mock(returncode=0, stdout=f'X509v3 Subject Alternative Name: \n    {san}\n')
            if 'secret' in command and 'inspect' in command:
                return mock.Mock(returncode=0) if command[-1] in present else failed
            if 'secret' in command and 'create' in command:
                name = command[-2]
                if ('--replace' in command) != (name in present):
                    raise subprocess.CalledProcessError(125, command)
                present.add(name)
                secrets[name] = options['input']
            return mock.Mock(returncode=0)
        stderr = io.StringIO()
        with mock.patch.object(self.boot, 'CONFIG', config), mock.patch.object(self.boot, 'CAPTURE', run), mock.patch.object(self.boot.pwd, 'getpwnam', return_value=account), \
                mock.patch.object(self.boot.os, 'chown'), mock.patch.object(self.boot.os, 'sched_getaffinity', create=True, return_value={0, 1}), \
                mock.patch.object(self.boot, 'fetch_metadata', side_effect=lambda timeout, path='': node if path == 'hostname' else '159.89.10.20'), \
                mock.patch.object(self.boot, 'local_addresses', return_value={'159.89.10.20'}), \
                mock.patch.object(self.boot.subprocess, 'run', side_effect=run_command):
            with contextlib.redirect_stdout(io.StringIO()), contextlib.redirect_stderr(stderr):
                self.boot.main()
        files = {str(path.relative_to(home)): path.read_text() for path in home.rglob('*') if path.is_file()}
        return commands, files, stderr.getvalue(), secrets, run

    NODE = 'window-sfu-0193b2c4-7e8a-7b1c-9d2e-3f4a5b6c7d8e'

    def test_the_capture_worker_runs_with_the_identity_the_controller_issued_for_this_node(self):
        commands, files, stderr, secrets, run = self.boot_with_capture(self.NODE)
        capture = TABLE['sizes']['s-2vcpu-2gb']['capture']
        self.assertEqual(secrets, {'chalk-capture-worker-cert': b'certificate', 'chalk-capture-worker-key': b'key'})
        self.assertEqual(list(run.iterdir()), [], 'the identity leaves /run once it is a Podman secret')
        self.assertEqual(files['.config/chalk-sfu/capture.env'], f"GOMEMLIMIT={capture['goMemLimit']}\n")
        self.assertEqual(files['.config/containers/systemd/chalk-recorder-capture.container'],
                         f"PodmanArgs=--memory={capture['memory']}\nPodmanArgs=--cpus={capture['cpus']}\nMemoryHigh={int(capture['memory'][:-1]) * 9 // 10}M\n")
        secret = next(command for command in commands if 'secret' in command)
        self.assertEqual(secret[:4], ['runuser', '-u', 'chalk-sfu', '--'])
        self.assertEqual(commands[-3:], [
            ['systemctl', '--user', '-M', 'chalk-sfu@', 'daemon-reload'],
            ['systemctl', '--user', '-M', 'chalk-sfu@', 'restart', 'chalk-sfu.service'],
            ['systemctl', '--user', '-M', 'chalk-sfu@', 'restart', 'chalk-recorder-capture.service'],
        ])
        self.assertEqual(stderr, '')

    def test_a_missing_or_foreign_identity_leaves_the_worker_off_and_the_sfu_serving(self):
        other = 'window-sfu-0193b2c4-7e8a-7b1c-9d2e-000000000000'
        foreign = f"URI:spiffe://chalkmeet.com/environment/production/capture/{self.boot.capture_worker_id('production', other)}"
        for name, arguments in (('no identity', {'identity': False}), ('another node', {'san': foreign}),
                                ('another environment', {'san': foreign.replace('production', 'nightly')}),
                                ('not a window node', {'node': 'sgp1-a'})):
            with self.subTest(name):
                node = arguments.pop('node', self.NODE)
                commands, files, stderr, secrets, _ = self.boot_with_capture(node, **arguments)
                self.assertEqual(secrets, {})
                self.assertNotIn('.config/containers/systemd/chalk-recorder-capture.container', files)
                self.assertIn(['systemctl', '--user', '-M', 'chalk-sfu@', 'restart', 'chalk-sfu.service'], commands)
                self.assertNotIn(['systemctl', '--user', '-M', 'chalk-sfu@', 'restart', 'chalk-recorder-capture.service'], commands)
                self.assertIn('capture', stderr)

    def test_a_node_that_already_has_the_secrets_replaces_them(self):
        _, _, stderr, secrets, _ = self.boot_with_capture(self.NODE, existing={'chalk-capture-worker-cert', 'chalk-capture-worker-key'})
        self.assertEqual(secrets, {'chalk-capture-worker-cert': b'certificate', 'chalk-capture-worker-key': b'key'})
        self.assertEqual(stderr, '')

    def test_a_capture_install_or_start_that_fails_leaves_the_sfu_serving(self):
        for failing in ('secret create', 'chalk-recorder-capture.service', 'iptables -w -I'):
            with self.subTest(failing):
                commands, _, stderr, _, _ = self.boot_with_capture(self.NODE, failing=(failing,))
                self.assertIn(['systemctl', '--user', '-M', 'chalk-sfu@', 'restart', 'chalk-sfu.service'], commands)
                self.assertIn('warning: the metadata service' if 'iptables' in failing else 'warning: the capture worker', stderr)

    def test_a_reboot_restarts_the_worker_the_first_boot_installed(self):
        commands, files, stderr, secrets, _ = self.boot_with_capture(self.NODE, identity=False, installed_before=True)
        self.assertEqual(secrets, {})
        self.assertEqual(commands[-1], ['systemctl', '--user', '-M', 'chalk-sfu@', 'restart', 'chalk-recorder-capture.service'])

    def test_the_worker_id_is_the_one_the_api_derives(self):
        # apps/api/internal/workeridentity/colocated_test.go and test_deploy.py pin the same value.
        self.assertEqual(self.boot.capture_worker_id('bench', 'sfu-1'), '5bf8647d-4fac-8dd9-86a0-411de7850d79')

    def test_boot_starts_nothing_when_no_address_can_be_found(self):
        with tempfile.TemporaryDirectory() as directory:
            config = Path(directory)
            (config / 'window-image.json').write_text(json.dumps({'revision': REVISION}))
            (config / 'node.json').write_text(json.dumps(TABLE))
            with mock.patch.object(self.boot, 'CONFIG', config), mock.patch.object(self.boot.os, 'sched_getaffinity', create=True, return_value={0, 1}), \
                    mock.patch.object(self.boot, 'fetch_metadata', side_effect=OSError('unreachable')), mock.patch.object(self.boot.time, 'sleep'), \
                    mock.patch.object(self.boot.time, 'monotonic', side_effect=itertools.count(0, 1.0)), \
                    mock.patch.object(self.boot.subprocess, 'run') as run:
                with self.assertRaises(SystemExit):
                    self.boot.main()
            run.assert_not_called()


if __name__ == '__main__':
    unittest.main()
