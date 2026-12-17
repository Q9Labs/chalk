import tempfile
import unittest
from pathlib import Path

import sfu_window
from sfu_window import WindowError
from sfu_nodes_harness import Repository

PARAMETER = '/chalk/production/managed-episode/sfu-window-controller/controller.env'
OLD = 'fc816824dfd69ad953c4200d1731041645b9a138'
NEW = '7293cd4b4ea9ab9fd662d493edef4821b24584f6'
SETTINGS = (
    'CHALK_SFU_WINDOW_ENVIRONMENT=production\n'
    'CHALK_SFU_WINDOW_PROVIDER_TOKEN=dop_v1_secret\n'
    'CHALK_SFU_WINDOW_SNAPSHOT_ID=256459469\n'
    f'CHALK_SFU_WINDOW_REVISION={OLD}\n'
    'CHALK_SFU_WINDOW_REGION=sgp1\n'
)


class FakeSSM:
    """The two SSM calls the release makes, against one SecureString with its version history."""

    def __init__(self, text, kind='SecureString', race=False):
        self.versions = [text]
        self.kind = kind
        self.race = race
        self.calls = []

    def __call__(self, *command):
        self.calls.append(command)
        if command[2] == 'get-parameter':
            return {'Parameter': {'Name': PARAMETER, 'Type': self.kind, 'Value': self.versions[-1], 'Version': len(self.versions)}}
        assert command[2] == 'put-parameter' and '--overwrite' in command and 'SecureString' in command
        value = command[command.index('--value') + 1]
        assert value.startswith('file://')
        self.versions.append(Path(value.removeprefix('file://')).read_text())
        if self.race:
            self.versions.append('someone else')
        return {'Version': len(self.versions)}


class FakeSnapshots:
    def __init__(self, *snapshots):
        self.snapshots = [{'id': str(i), 'name': name, 'created_at': f'2026-11-{i % 28 + 1:02d}T00:00:00Z'} for i, name in snapshots]
        self.deleted = []

    def __call__(self, *command):
        if command[3] == 'list':
            return self.snapshots
        assert command[3:5] == ('delete', '--force')
        self.deleted.append(command[5])
        return None


class PlanTest(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.repo = Repository(directory.name)
        self.old_sfu = self.repo.sfu()
        self.pinned = self.repo.other()
        self.unrelated = self.repo.other()

    def plan(self, pinned, target, settings=SETTINGS):
        settings = settings.replace(OLD, pinned)
        return sfu_window.plan(PARAMETER, target, repository=self.repo.root, aws=FakeSSM(settings))

    def test_a_release_without_sfu_changes_keeps_the_pinned_snapshot(self):
        outputs = self.plan(self.pinned, self.unrelated)
        self.assertEqual(outputs['build'], 'false')
        self.assertEqual((outputs['pinned_snapshot'], outputs['pinned_revision']), ('256459469', self.pinned))
        self.assertIn(f'has SFU source {self.old_sfu[:12]}', outputs['reason'])

    def test_a_release_that_moves_the_sfu_rebuilds(self):
        target = self.repo.sfu()
        outputs = self.plan(self.pinned, target)
        self.assertEqual(outputs['build'], 'true')
        self.assertIn('predates SFU source', outputs['reason'])

    def test_with_window_capture_on_a_release_that_moves_only_the_worker_rebuilds(self):
        self.repo.worker()
        pinned = self.repo.other()
        target = self.repo.commit('apps/api/internal/recorderworker/next.go')
        self.assertEqual(self.plan(pinned, target)['build'], 'false', 'without window capture the worker is not in the snapshot')
        outputs = self.plan(pinned, target, SETTINGS + 'CHALK_SFU_WINDOW_CAPTURE_CA_CERT=dGhyb3dhd2F5\n')
        self.assertEqual(outputs['build'], 'true')
        self.assertIn(f'predates capture worker source {target[:12]}', outputs['reason'])
        unrelated = self.repo.other()
        outputs = self.plan(target, unrelated, SETTINGS + 'CHALK_SFU_WINDOW_CAPTURE_CA_CERT=dGhyb3dhd2F5\n')
        self.assertEqual(outputs['build'], 'false', outputs['reason'])

    def test_a_release_older_than_the_pinned_build_keeps_it(self):
        newer = self.repo.sfu()
        self.assertEqual(self.plan(newer, self.unrelated)['build'], 'false')

    def test_a_pinned_revision_this_checkout_lacks_rebuilds(self):
        outputs = self.plan('0' * 40, self.unrelated)
        self.assertEqual(outputs['build'], 'true')
        self.assertIn('not a commit in this repository', outputs['reason'])

    def test_settings_that_set_the_revision_twice_stop_the_plan(self):
        settings = SETTINGS + f'CHALK_SFU_WINDOW_REVISION={OLD}\n'
        with self.assertRaisesRegex(WindowError, 'REVISION 2 times'):
            sfu_window.plan(PARAMETER, self.unrelated, repository=self.repo.root, aws=FakeSSM(settings))


class PinTest(unittest.TestCase):
    def test_the_pin_changes_only_the_two_settings(self):
        ssm = FakeSSM(SETTINGS)
        line = sfu_window.pin(PARAMETER, '260000001', NEW, aws=ssm)
        self.assertIn('version 2 pins snapshot 260000001', line)
        self.assertEqual(ssm.versions[-1], SETTINGS.replace('256459469', '260000001').replace(OLD, NEW))
        self.assertNotIn('dop_v1_secret', ' '.join(' '.join(call) for call in ssm.calls))

    def test_an_unchanged_pin_writes_nothing(self):
        ssm = FakeSSM(SETTINGS)
        sfu_window.pin(PARAMETER, '256459469', OLD, aws=ssm)
        self.assertEqual(len(ssm.versions), 1)

    def test_a_concurrent_writer_fails_the_pin(self):
        with self.assertRaisesRegex(WindowError, 'another writer'):
            sfu_window.pin(PARAMETER, '260000001', NEW, aws=FakeSSM(SETTINGS, race=True))

    def test_a_malformed_pin_or_parameter_is_refused_before_writing(self):
        for snapshot, revision in (('0', NEW), ('260000001', NEW[:12]), ('26 1', NEW)):
            ssm = FakeSSM(SETTINGS)
            with self.assertRaises(WindowError):
                sfu_window.pin(PARAMETER, snapshot, revision, aws=ssm)
            self.assertEqual(len(ssm.versions), 1)
        with self.assertRaisesRegex(WindowError, 'want a SecureString'):
            sfu_window.pin(PARAMETER, '260000001', NEW, aws=FakeSSM(SETTINGS, kind='String'))
        with self.assertRaisesRegex(WindowError, 'SNAPSHOT_ID 0 times'):
            sfu_window.pin(PARAMETER, '260000001', NEW, aws=FakeSSM('CHALK_SFU_WINDOW_REVISION=x\n'))


FRA1 = 'CHALK_SFU_WINDOW_EXTRA_REGIONS=fra1=123e4567-e89b-42d3-a456-426614174002\n'


class FakeImages:
    """doctl's image get and transfer against one snapshot held in some regions; a transfer that fails copies nothing."""

    def __init__(self, snapshot, *regions, transfer_fails=False):
        self.snapshot = snapshot
        self.regions = list(regions)
        self.transfer_fails = transfer_fails
        self.transfers = []

    def __call__(self, *command, timeout=None):
        if command[2:4] == ('image', 'get'):
            return [{'id': int(self.snapshot), 'regions': list(self.regions)}] if command[4] == self.snapshot else []
        assert command[2:5] == ('image-action', 'transfer', self.snapshot) and '--wait' in command and timeout
        region = command[command.index('--region') + 1]
        self.transfers.append(region)
        if not self.transfer_fails:
            self.regions.append(region)
        return [{'status': 'completed'}]


class RegionsTest(unittest.TestCase):
    def test_a_single_region_pin_asks_doctl_nothing(self):
        def no_doctl(*command, timeout=None):
            raise AssertionError(f'called {command}')
        ssm = FakeSSM(SETTINGS)
        sfu_window.pin(PARAMETER, '260000001', NEW, aws=ssm, doctl=no_doctl)
        self.assertEqual(ssm.versions[-1], SETTINGS.replace('256459469', '260000001').replace(OLD, NEW))

    def test_the_pin_transfers_the_snapshot_to_each_extra_region_first(self):
        images = FakeImages('260000001', 'sgp1')
        ssm = FakeSSM(SETTINGS + FRA1)
        sfu_window.pin(PARAMETER, '260000001', NEW, aws=ssm, doctl=images)
        self.assertEqual(images.transfers, ['fra1'])
        self.assertIn('CHALK_SFU_WINDOW_SNAPSHOT_ID=260000001', ssm.versions[-1])
        self.assertIn(FRA1, ssm.versions[-1])

    def test_a_snapshot_already_in_the_region_is_not_transferred_again(self):
        images = FakeImages('260000001', 'sgp1', 'fra1')
        sfu_window.pin(PARAMETER, '260000001', NEW, aws=FakeSSM(SETTINGS + FRA1), doctl=images)
        self.assertEqual(images.transfers, [])

    def test_settings_changed_during_the_transfer_are_kept(self):
        class EditedDuringTransfer(FakeImages):
            def __init__(self, ssm, *args):
                super().__init__(*args)
                self.ssm = ssm

            def __call__(self, *command, timeout=None):
                if command[2] == 'image-action':
                    self.ssm.versions.append(self.ssm.versions[-1] + 'CHALK_SFU_WINDOW_BUDGET_NODE_HOURS=100\n')
                return super().__call__(*command, timeout=timeout)

        ssm = FakeSSM(SETTINGS + FRA1)
        sfu_window.pin(PARAMETER, '260000001', NEW, aws=ssm, doctl=EditedDuringTransfer(ssm, '260000001', 'sgp1'))
        self.assertIn('CHALK_SFU_WINDOW_BUDGET_NODE_HOURS=100', ssm.versions[-1])
        self.assertIn('CHALK_SFU_WINDOW_SNAPSHOT_ID=260000001', ssm.versions[-1])

    def test_a_failed_transfer_leaves_the_previous_pin(self):
        ssm = FakeSSM(SETTINGS + FRA1)
        with self.assertRaisesRegex(WindowError, 'still not in fra1'):
            sfu_window.pin(PARAMETER, '260000001', NEW, aws=ssm, doctl=FakeImages('260000001', 'sgp1', transfer_fails=True))
        self.assertEqual(len(ssm.versions), 1)

    def test_replicate_copies_the_pinned_snapshot_to_a_newly_added_region(self):
        images = FakeImages('256459469', 'sgp1')
        lines = sfu_window.replicate_pinned(PARAMETER, aws=FakeSSM(SETTINGS + FRA1), doctl=images)
        self.assertEqual((images.transfers, lines), (['fra1'], ['transferred snapshot 256459469 to fra1']))
        self.assertIn('nothing to transfer', sfu_window.replicate_pinned(PARAMETER, aws=FakeSSM(SETTINGS), doctl=images)[0])

    def test_a_malformed_region_list_stops_the_pin(self):
        for extra in ('fra1\n', 'FRA1=x\n', 'fra1=a,fra1=b\n'):
            ssm = FakeSSM(SETTINGS + 'CHALK_SFU_WINDOW_EXTRA_REGIONS=' + extra)
            with self.assertRaisesRegex(WindowError, 'distinct region'):
                sfu_window.pin(PARAMETER, '260000001', NEW, aws=ssm, doctl=FakeImages('260000001', 'sgp1'))
            self.assertEqual(len(ssm.versions), 1)


class PruneTest(unittest.TestCase):
    def snapshots(self):
        return FakeSnapshots(
            (1, 'chalk-sfu-window-production-2b054e11cf93-202611251510'),
            (2, 'chalk-sfu-window-production-fc816824dfd6-202611260311'),
            (3, 'chalk-sfu-window-production-7293cd4b4ea9-202612091200'),
            (4, 'chalk-sfu-window-staging-7293cd4b4ea9-202612091100'),
            (5, 'recorder-capture-20261012t020536z'),
        )

    def test_prune_keeps_the_new_and_the_previous_snapshot_of_the_environment(self):
        doctl = self.snapshots()
        lines = sfu_window.prune('production', ['3', '2'], doctl=doctl)
        self.assertEqual(doctl.deleted, ['1'])
        self.assertEqual(sum(line.startswith('kept') for line in lines), 2)

    def test_prune_with_a_previous_snapshot_already_gone_keeps_the_new_one(self):
        doctl = self.snapshots()
        lines = sfu_window.prune('production', ['3', '9'], doctl=doctl)
        self.assertEqual(sorted(doctl.deleted), ['1', '2'])
        self.assertIn('kept 9 is already gone', lines)

    def test_prune_deletes_nothing_when_no_kept_snapshot_is_there(self):
        doctl = self.snapshots()
        for environment, keep in (('production', ['8', '9']), ('staging', ['3'])):
            with self.assertRaisesRegex(WindowError, 'deleting nothing'):
                sfu_window.prune(environment, keep, doctl=doctl)
        self.assertEqual(doctl.deleted, [])


if __name__ == '__main__':
    unittest.main()
