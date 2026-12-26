"""Renders the node templates and runs every branch of `deploy` with its external commands mocked, so a renamed variable, a missing
placeholder or an image build that cannot find a module fails here and not on a fresh node. The mocks (ssh, doctl, docker, git) record
what they are asked; the mocked ssh stops the deploy at `daemon-reload`, after every file, image and certificate step has run.
"""
import json
import os
import re
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path, PurePosixPath

from deploy_harness import BENCH, EIGHT_MIB, INFRA, REPO, SFU, TABLE, DeployHarness


class CloudInitParity(unittest.TestCase):
    def test_the_shell_render_of_cloud_init_is_byte_identical_to_the_alchemy_render(self):
        """bench and window-image render the template with awk; a node they boot must match the one Alchemy creates."""
        for control, ssh in [(['192.0.2.10/32'], ['0.0.0.0/0', '::/0']), (['192.0.2.1/32', '2001:db8::1/128'], [])]:
            with self.subTest(control=control, ssh=ssh), tempfile.TemporaryDirectory() as directory:
                path = Path(directory, 'config.json')
                path.write_text(json.dumps({'environment': 'staging', 'control_addresses': control, 'ssh_addresses': ssh}))
                alchemy = subprocess.check_output(['pnpm', '--silent', '--dir', str(REPO / 'infrastructure'), 'exec', 'tsx', 'sfu/render-cloud-init.ts'], env={**os.environ, 'CHALK_INFRA_INPUTS': str(path)})
                shell = subprocess.run(['bash', '-c', 'source "$1" && render_cloud_init "$2" "$3"', 'bench', str(BENCH), ','.join(control), ','.join(ssh)],
                                       env={**os.environ, 'CHALK_SFU_PRIVATE_DIR': directory}, stdin=subprocess.DEVNULL, capture_output=True, timeout=30, check=True).stdout
                self.assertEqual(shell, alchemy, 'Changed cloud-init replaces the Droplet')


def dockerfile_steps(path):
    """Yields (workdir, instruction, arguments) for each Dockerfile line, with continuations joined."""
    workdir = PurePosixPath('/')
    text = re.sub(r'\\\n', ' ', path.read_text())
    for line in text.splitlines():
        match = re.match(r'(\w+)\s+(.*)', line.strip())
        if not match:
            continue
        instruction, rest = match.group(1).upper(), match.group(2)
        if instruction == 'WORKDIR':
            workdir = workdir / rest
        yield workdir, instruction, rest


def go_replacements(go_mod):
    return re.findall(r'^replace\s+\S+\s+=>\s+(\.\S*)', go_mod.read_text(), re.M)


class TemplateTest(unittest.TestCase):
    def test_the_bench_render_of_cloud_init_fills_every_placeholder(self):
        with tempfile.TemporaryDirectory() as private:
            env = {**os.environ, 'CHALK_SFU_PRIVATE_DIR': private}
            rendered = subprocess.run(['bash', '-c', 'source "$1" && render_cloud_init 203.0.113.5/32 198.51.100.7/32', 'bench', str(BENCH)],
                                      env=env, stdin=subprocess.DEVNULL, capture_output=True, text=True, timeout=30, check=True).stdout
        self.assertNotRegex(rendered, r'\$\{|%\{')
        self.assertEqual(rendered.count(str(EIGHT_MIB)), 4, 'the receive and send buffers, each with a max and a default')
        self.assertEqual(TABLE['udpBufferBytes'], EIGHT_MIB)
        self.assertIn(f"ufw allow {TABLE['ports']['media']}/udp", rendered)
        self.assertIn(f"ufw allow {TABLE['ports']['mediaTcp']}/tcp", rendered)
        self.assertIn(f"ufw allow proto tcp from 203.0.113.5/32 to any port {TABLE['ports']['control']}", rendered)
        self.assertIn('ufw allow proto tcp from 198.51.100.7/32 to any port 22', rendered)

    @unittest.skipUnless(sys.platform == 'linux', 'systemd-analyze exists only on Linux')
    def test_systemd_knows_every_key_of_every_unit(self):
        """systemd ignores a key it does not know in that section, so a start limit under [Service] looks set and is not."""
        units = subprocess.check_output(['git', '-C', str(REPO), 'ls-files', 'infrastructure/*.container', 'infrastructure/*.container.in', 'infrastructure/*.service', 'infrastructure/*.service.in'], text=True).split()
        self.assertIn('infrastructure/sfu/chalk-sfu.container.in', units)
        for unit in units:
            with self.subTest(unit), tempfile.TemporaryDirectory() as directory:
                # Quadlet copies the sections systemd reads and turns [Container] into the command.
                sections = re.split(r'^(?=\[)', re.sub(r'__[A-Z_]+__', '1', (REPO / unit).read_text()), flags=re.M)
                path = Path(directory, 'unit.service')
                path.write_text(''.join(section for section in sections if section.startswith(('[Unit]', '[Service]', '[Install]'))))
                said = subprocess.run(['systemd-analyze', 'verify', str(path)], capture_output=True, text=True, timeout=60)
                self.assertNotIn('Unknown', said.stdout + said.stderr)



class DeployBranchesTest(DeployHarness):
    def assert_images_build(self, build):
        """Every context a build names exists, and each module its Go code replaces is copied in before the download."""
        arguments = dict(zip(build[:-1], build[1:]))
        contexts = dict(item.split('=', 1) for item, flag in zip(build[1:], build) if flag == '--build-context')
        for name, path in contexts.items():
            self.assertTrue(Path(path).is_dir(), f'build context {name}={path} does not exist')
        dockerfile, context = Path(arguments['--file']), Path(build[-1])
        self.assertTrue(dockerfile.is_file() and context.is_dir())
        module = {'Dockerfile': SFU, 'Dockerfile.capture': REPO / 'apps/api'}[dockerfile.name]
        copied, downloaded, stages = [], False, set()
        for workdir, instruction, rest in dockerfile_steps(dockerfile):
            if instruction == 'FROM' and ' AS ' in rest.upper():
                stages.add(rest.split()[-1])
            elif instruction == 'COPY':
                words = rest.split()
                source = next(word for word in words if not word.startswith('--'))
                destination = workdir / words[-1]
                origin = re.search(r'--from=(\w+)', rest)
                if origin:
                    self.assertIn(origin.group(1), contexts.keys() | stages, f'{dockerfile.name} copies from a context the deploy does not pass')
                else:
                    self.assertTrue((context / source).exists(), f'{dockerfile.name} copies {source}, which is not in its context')
                copied.append(destination)
            elif instruction == 'RUN' and 'go mod download' in rest:
                downloaded = True
                for replaced in go_replacements(module / 'go.mod'):
                    target = PurePosixPath(os.path.normpath(workdir / replaced))
                    self.assertTrue(any(target == dest or target in dest.parents for dest in copied), f'{dockerfile.name} downloads before copying {target}')
        self.assertTrue(downloaded)

    def deploy_with_everything_on(self, environment):
        self.operator_files(environment, 'otlp-headers', 'otlp-log-headers', 'otlp-trace-headers', capture=True)
        extra = {'SFU_PACKET_BUDGET': '1000', 'SFU_MAX_EPISODE_PARTICIPANTS': '8'} if environment == 'bench' else {}
        result = self.run_deploy(environment, **extra)
        self.assert_reached_restart(result)
        images, installed = self.builds(), self.installed()
        self.assertEqual(len(images), 2)
        for build in images:
            self.assert_images_build(build)
        env_file = installed['.config/chalk-sfu/sfu.env']
        self.assertEqual(env_file.count(f'={EIGHT_MIB}'), 2, env_file)
        self.assertIn(f'net.core.wmem_max = {EIGHT_MIB}', self.read('ssh-calls'))
        self.assertIn(f"SFU_TCP_ADDR=:{TABLE['ports']['media']}", env_file)
        self.assertIn(f"SFU_TCP_ADDRS=:{TABLE['ports']['media']},:{TABLE['ports']['mediaTcp']}", env_file)
        self.assertNotIn('__', env_file)
        self.assertIn(f"ufw allow {TABLE['ports']['media']}/tcp", self.read('ssh-calls'))
        self.assertIn(f"ufw allow {TABLE['ports']['mediaTcp']}/tcp", self.read('ssh-calls'))
        self.assertEqual('SFU_PACKET_BUDGET=1000' in env_file, environment == 'bench')
        capture_env = installed['.config/chalk-sfu/capture.env']
        self.assertIn('CHALK_RECORDER_CAPTURE_SLOTS=3', capture_env)
        self.assertIn('CHALK_RECORDER_CONTROL_PLANE_URL=https://api.example.test', capture_env)
        self.assertIn('CHALK_RECORDER_OTLP_ENDPOINT=https://api.axiom.co', capture_env)
        unit = installed['.config/containers/systemd/chalk-recorder-capture.container']
        for secret, variable in (('otlp-headers', 'METRICS'), ('otlp-log-headers', 'LOGS'), ('otlp-trace-headers', 'TRACES')):
            self.assertIn(f'Secret=chalk-sfu-{secret},type=env,target=OTEL_EXPORTER_OTLP_{variable}_HEADERS', unit)
        self.assertIn('Image=sha256:mock', installed['.config/containers/systemd/chalk-recorder-capture.container'])
        self.assertIn('RestartPreventExitStatus=78', unit)
        capture_memory = int(TABLE['sizes'][next(iter(TABLE['sizes']))]['capture']['memory'].removesuffix('m'))
        self.assertIn(f'MemoryHigh={capture_memory * 9 // 10}M', unit)
        self.assertIn('OOMScoreAdjust=1000', unit)
        self.assertIn('\nCPUWeight=', unit.split('[Service]')[1], 'the call server comes first only by the weight of its unit')
        self.assertIn('PodmanArgs=--oom-score-adj=1000', unit)
        certs = self.read('certs-calls')
        self.assertIn(f'{environment} capture-worker sfu-1', certs)
        self.assertIn(f'{environment} capture-worker-check sfu-1', certs)
        self.assert_capture_tap(sfu_on=False, worker_on=False)
        self.assertIn('# The local capture tap is off', unit)
        self.assertNotIn('chalk-tap', self.read('ssh-calls'))

    def test_staging_with_the_capture_worker_and_metrics_on(self):
        self.deploy_with_everything_on('staging')

    def test_production_with_the_capture_worker_and_metrics_on(self):
        self.deploy_with_everything_on('production')

    def test_bench_with_the_capture_worker_metrics_and_a_packet_budget(self):
        self.deploy_with_everything_on('bench')

    def test_capture_tap_on_shares_a_private_socket_directory_between_the_sfu_and_the_worker(self):
        self.operator_files('production', 'otlp-headers', 'otlp-log-headers', 'otlp-trace-headers', capture=True, tap=True)
        result = self.run_deploy('production')
        self.assert_reached_restart(result)
        self.assert_capture_tap(sfu_on=True, worker_on=True)
        calls = self.read('ssh-calls')
        directory = '.local/state/chalk-tap'
        self.assertIn(f"podman unshare sh -c 'mkdir -p {directory} && chmod 0700 {directory} && chown 65532:65532 {directory}'", calls)
        self.assertLess(calls.index('podman unshare'), calls.index('cat > .config/containers/systemd/chalk-sfu.container'), 'the directory exists before the SFU unit mounts it')

    def test_capture_tap_redeploys_after_the_first_deploy_gave_the_directory_to_the_containers(self):
        # The first deploy chowns the directory to the mapped 65532, so the host user cannot chmod it again.
        self.operator_files('production', 'otlp-headers', 'otlp-log-headers', 'otlp-trace-headers', capture=True, tap=True)
        for _ in range(2):
            self.assert_reached_restart(self.run_deploy('production'))
            self.assert_capture_tap(sfu_on=True, worker_on=True)

    def test_capture_tap_needs_the_colocated_worker(self):
        self.operator_files('staging')
        result = self.run_deploy('staging')
        self.assert_reached_restart(result)
        self.assert_capture_tap(sfu_on=False, worker_on=False)

    def test_without_capture_or_metrics_the_worker_is_removed_and_one_image_builds(self):
        self.operator_files('staging')
        result = self.run_deploy('staging')
        self.assert_reached_restart(result)
        self.assertIn('the capture worker is off', result.stdout)
        self.assertIn('stop chalk-recorder-capture', self.read('ssh-calls'))
        self.assertIn('rm -f .config/containers/systemd/chalk-recorder-capture.container', self.read('ssh-calls'))
        builds = self.builds()
        self.assertEqual(len(builds), 1)
        self.assert_images_build(builds[0])
        self.assertIn('exports no metrics', result.stderr)
        self.assertEqual(self.read('certs-calls'), '')

    def test_a_release_run_leaves_the_capture_worker_as_it_is(self):
        self.operator_files('staging')
        result = self.run_deploy('staging', SFU_FROM_CI='1')
        self.assert_reached_restart(result)
        self.assertIn('the capture worker stays as the last run left it', result.stdout)
        self.assertNotIn('chalk-recorder-capture', self.read('ssh-calls') + ' '.join(self.installed()))

    def test_the_capture_worker_exports_telemetry_only_with_all_three_header_files(self):
        self.operator_files('staging', 'otlp-headers', 'otlp-log-headers', capture=True)
        result = self.run_deploy('staging')
        self.assert_reached_restart(result)
        installed = self.installed()
        self.assertIn('CHALK_RECORDER_OTLP_ENDPOINT=\n', installed['.config/chalk-sfu/capture.env'])
        self.assertIn('# Trace export is off', installed['.config/containers/systemd/chalk-recorder-capture.container'])
        self.assertIn('the capture worker exports no telemetry', result.stderr)

    def test_a_live_call_refusal_leaves_the_running_node_on_its_old_image_settings_and_secrets(self):
        self.operator_files('staging', 'otlp-headers', 'otlp-log-headers')
        result = self.run_deploy('staging', SFU_FROM_CI='1', SFU_BEFORE_DRAIN='exit 1')
        self.assertEqual(result.returncode, 75, result.stderr)
        self.assertEqual(len(self.builds()), 1, 'the image is built and loaded before the read')
        calls = self.read('ssh-calls')
        self.assertIn('podman load', calls)
        for change in ('secret create', 'cat > .config', 'daemon-reload', 'restart', 'drain'):
            self.assertNotIn(change, calls, 'a refused node keeps what it runs')
        self.assertEqual(self.installed(), {})

    def test_firewall_only_stops_before_any_build(self):
        self.operator_files('staging')
        result = self.run_deploy('staging', '--firewall-only')
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(self.builds(), [])

    def test_capture_conf_without_its_certificates_is_refused(self):
        self.operator_files('staging', capture=True)
        (self.private / 'staging/bridge-ca.crt').unlink()
        result = self.run_deploy('staging')
        self.assertEqual(result.returncode, 1)
        self.assertIn('bridge-ca.crt is missing', result.stderr)

    def test_capture_conf_for_a_node_the_node_list_does_not_name_is_refused(self):
        self.operator_files('staging', capture=True)
        (self.private / 'staging/nodes').write_text('192.0.2.1\n')
        result = self.run_deploy('staging')
        self.assertEqual(result.returncode, 1)
        self.assertIn('has no line "192.0.2.1 <node ID>"', result.stderr)
        self.assertEqual(self.builds(), [])

    def test_a_release_run_with_capture_conf_installs_the_bundles_worker_identity_without_issuing_one(self):
        self.operator_files('production', 'otlp-headers', 'otlp-log-headers', 'otlp-trace-headers', capture=True, tap=True)
        for suffix in ('crt', 'key'):
            (self.private / f'production/capture-worker-sfu-1.{suffix}').write_text(suffix)
        result = self.run_deploy('production', SFU_FROM_CI='1')
        self.assert_reached_restart(result)
        self.assertEqual(self.read('certs-calls').splitlines(), ['production capture-worker-check sfu-1'])
        self.assertEqual(len(self.builds()), 2)
        installed = self.installed()
        self.assertIn('CHALK_RECORDER_CONTROL_PLANE_URL=https://api.example.test', installed['.config/chalk-sfu/capture.env'])
        self.assertIn('Secret=chalk-sfu-otlp-trace-headers', installed['.config/containers/systemd/chalk-recorder-capture.container'])
        for unit in ('chalk-sfu', 'chalk-recorder-capture'):
            self.assertIn('\nStartLimitIntervalSec=0\n', installed[f'.config/containers/systemd/{unit}.container'].split('[Container]')[0], f'systemd must never give up on {unit}')
        self.assert_capture_tap(sfu_on=True, worker_on=True)


if __name__ == '__main__':
    unittest.main()
