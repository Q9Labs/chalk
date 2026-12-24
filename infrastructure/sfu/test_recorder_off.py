"""The part of recorder-off that runs on the node, against fake systemctl and Podman."""
import re
import subprocess
import tempfile
import unittest
from pathlib import Path

RECORDER_OFF = Path(__file__).resolve().with_name('recorder-off')
# The recorder is stopping for as many `podman ps` calls as the `running` file says. A plain `podman ps` leaves a stopping container out.
PODMAN = '''#!/bin/sh
echo "podman $*" >> "$FAKE/calls"
[ -f "$FAKE/podman-fails" ] && exit 125
n=$(cat "$FAKE/running")
[ "$n" -gt 0 ] && { echo $((n - 1)) > "$FAKE/running"; case "$*" in *--all*) echo stopping ;; esac; }
true
'''
SYSTEMCTL = '#!/bin/sh\necho "systemctl $*" >> "$FAKE/calls"\ncase "$*" in *stop*) exit 5 ;; *ActiveState*) cat "$FAKE/state" ;; esac\n'
RUNUSER = '#!/bin/sh\nwhile [ "$1" != podman ]; do shift; done\nshift\nexec "$FAKE/podman" "$@"\n'


class RecorderOffTest(unittest.TestCase):
    def switch_off(self, running, state='inactive', podman_fails=False):
        script = re.search(r"<<'RECORDER'\n(.*?)\nRECORDER\n", RECORDER_OFF.read_text(), re.S)[1]
        with tempfile.TemporaryDirectory() as name:
            home, fake = Path(name, 'home'), Path(name, 'bin')
            unit, settings = home / '.config/containers/systemd/chalk-recorder-capture.container', home / '.config/chalk-sfu/capture.env'
            for file in (unit, settings):
                file.parent.mkdir(parents=True)
                file.touch()
            fake.mkdir()
            for tool, body in (('podman', PODMAN), ('systemctl', SYSTEMCTL), ('runuser', RUNUSER), ('id', '#!/bin/sh\necho 1000\n'), ('sleep', '#!/bin/sh\n')):
                (fake / tool).write_text(body)
                (fake / tool).chmod(0o755)
            (fake / 'running').write_text(f'{running}\n')
            (fake / 'state').write_text(f'{state}\n')
            if podman_fails:
                (fake / 'podman-fails').touch()
            result = subprocess.run(['bash', '-c', script.replace('/home/chalk-sfu', str(home))], env={'PATH': f'{fake}:/usr/bin:/bin', 'FAKE': str(fake)},
                                    capture_output=True, text=True, timeout=30)
            self.assertFalse(unit.exists(), 'a reboot must not start it again')
            self.assertTrue(settings.exists(), 'a release run reads there that the SFU keeps its tap')
            return result.returncode, (fake / 'calls').read_text().splitlines()

    def test_it_is_off_once_no_recorder_runs_and_the_units_reload_only_then(self):
        status, calls = self.switch_off(running=2)
        self.assertEqual(status, 0)
        self.assertEqual(sum('podman ps' in call for call in calls), 3)
        self.assertIn('stop --no-block chalk-recorder-capture', calls[0])
        self.assertEqual([number for number, call in enumerate(calls) if 'daemon-reload' in call], [len(calls) - 1])

    def test_one_that_still_runs_exits_4_without_a_reload(self):
        status, calls = self.switch_off(running=99)
        self.assertEqual(status, 4)
        self.assertNotIn('daemon-reload', ' '.join(calls))

    def test_a_unit_that_still_stops_is_not_off_although_its_container_is_gone(self):
        self.assertEqual(self.switch_off(running=0, state='deactivating')[0], 4)
        self.assertEqual(self.switch_off(running=0, state='failed')[0], 0, 'one that had to be killed is off')

    def test_a_node_that_cannot_say_what_runs_is_not_off(self):
        self.assertEqual(self.switch_off(running=0, podman_fails=True)[0], 1)


if __name__ == '__main__':
    unittest.main()
