"""The part of readyz that runs on the node and reports its capture worker, run against fake systemctl and Podman."""
import json
import re
import subprocess
import tempfile
import unittest
from pathlib import Path

READYZ = Path(__file__).resolve().with_name('readyz')
RUNNING, STAGED = 'a' * 40, 'b' * 40

# The fake Podman knows two images: the one the running container was created from and a newer one a deploy wrote into
# the unit. The fake runuser drops the user switch and runs the fake Podman.
PODMAN = f'''#!/bin/sh
case "$*" in
  "container inspect --format {{{{.Image}}}} chalk-recorder-capture") [ -f "$FAKE/running" ] && echo sha256:running || exit 125 ;;
  *"container inspect"*chalk-sfu) echo PATH=/usr/bin; [ -f "$FAKE/sfu-tap" ] && echo SFU_CAPTURE_TAP_PATH=/run/chalk-tap/capture.sock; true ;;
  *"image inspect"*sha256:running) echo {RUNNING} ;;
  *"image inspect"*sha256:staged) echo {STAGED} ;;
  *) exit 125 ;;
esac
'''
SYSTEMCTL = '''#!/bin/sh
case "$*" in
  *is-active*) cat "$FAKE/state"; [ "$(cat "$FAKE/state")" = active ] || exit 3 ;;
  *ExecMainStatus*) cat "$FAKE/exit-status" ;;
esac
'''
RUNUSER = '#!/bin/sh\nwhile [ "$1" != podman ]; do shift; done\nshift\nexec "$FAKE/podman" "$@"\n'


class ReadyzWorkerTest(unittest.TestCase):
    def report(self, running, exit_status=0, tap=False, state=None, image='sha256:staged'):
        script = re.search(r"<<'WORKER'.*?\n(.*?)\nWORKER\n", READYZ.read_text(), re.S)[1]
        with tempfile.TemporaryDirectory() as name:
            root = Path(name)
            home = root / 'home'
            (home / '.config/containers/systemd').mkdir(parents=True)
            (home / '.config/chalk-sfu').mkdir(parents=True)
            (home / '.config/containers/systemd/chalk-recorder-capture.container').write_text(f'[Container]\nImage={image}\n')
            (home / '.config/chalk-sfu/capture-worker.sha256').write_text('c' * 64 + '\n')
            fake = root / 'bin'
            fake.mkdir()
            for tool, body in (('podman', PODMAN), ('systemctl', SYSTEMCTL), ('runuser', RUNUSER), ('id', '#!/bin/sh\necho 1000\n')):
                (fake / tool).write_text(body)
                (fake / tool).chmod(0o755)
            if running:
                (fake / 'running').touch()
            if tap:
                (fake / 'sfu-tap').touch()
            (fake / 'state').write_text(state or ('active' if running else 'failed'))
            (fake / 'exit-status').write_text(f'{exit_status}\n')
            result = subprocess.run(['bash', '-c', script.replace('/home/chalk-sfu', str(home))], env={'PATH': f'{fake}:/usr/bin:/bin', 'FAKE': str(fake)},
                                    capture_output=True, text=True, timeout=30)
            self.assertEqual(result.returncode, 0, result.stderr)
            return json.loads(result.stdout)

    def test_a_running_worker_reports_the_image_it_runs_and_the_identity_it_started_with(self):
        self.assertEqual(self.report(running=True), {'installed': True, 'revision': RUNNING, 'state': 'active', 'exitStatus': 0, 'certificate': 'c' * 64, 'sfuCaptureTap': False})
        self.assertTrue(self.report(running=True, tap=True)['sfuCaptureTap'], 'the running SFU opens the tap')

    def test_a_stopped_worker_reports_its_exit_status_and_the_build_its_unit_would_start(self):
        self.assertEqual(self.report(running=False, exit_status=78), {'installed': True, 'revision': STAGED, 'state': 'failed', 'exitStatus': 78, 'certificate': '', 'sfuCaptureTap': False})

    def test_between_two_restarts_the_build_is_still_known(self):
        for container in (False, True):  # the last container may not be removed yet; the next start uses the unit
            worker = self.report(running=container, exit_status=1, state='activating')
            self.assertEqual((worker['state'], worker['revision']), ('activating', STAGED))
        self.assertEqual(self.report(running=False, exit_status=1, state='active')['revision'], STAGED, 'its container exited after systemd was asked')

    def test_a_worker_whose_image_cannot_be_read_reports_no_build(self):
        self.assertEqual(self.report(running=False, exit_status=1, image='sha256:gone')['revision'], '')


if __name__ == '__main__':
    unittest.main()
