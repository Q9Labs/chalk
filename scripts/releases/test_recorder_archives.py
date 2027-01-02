"""An expired Nightly archive must stop neither a release nor the way back to an old one."""
import base64
import hashlib
import json
from pathlib import Path
import sys
import tempfile
from types import SimpleNamespace
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parent))
import media

BODY = b'archive'
SHA = hashlib.sha256(BODY).hexdigest()
KEYS = {role: f'recorder/{role}/{SHA}.tar.gz' for role in ('capture', 'render')}
MEMBERS = {role: {'archive_key': key, 'archive_sha256': SHA} for role, key in KEYS.items()}


class Store:
    """S3 as the release sees it: a missing object makes the command fail."""

    def __init__(self, *objects):
        self.objects, self.uploads = set(objects), []

    def aws(self, _service, operation, *arguments, timeout=120):
        options = dict(zip(arguments[::2], arguments[1::2]))
        target = (options['--bucket'], options['--key'])
        if operation == 'put-object':
            self.objects.add(target)
            self.uploads.append(target)
            return {}
        if target not in self.objects:
            raise RuntimeError('aws operation failed (exit 254); no payload logged')
        if operation == 'get-object':
            Path(arguments[-1]).write_bytes(BODY)
        return {'ETag': 'etag', 'ChecksumSHA256': base64.b64encode(bytes.fromhex(SHA)).decode()}

    def parameter(self, _name):
        return {'Value': 'CHALK_RECORDER_FLEET_IMAGE_ID=42'}


class PromoteTest(unittest.TestCase):
    MEDIA = {'recorder_source_bucket': 'nightly', **MEMBERS}

    def test_goes_back_to_a_release_whose_nightly_archives_expired(self):
        store = Store(*(('production', key) for key in KEYS.values()))
        media.materialize_archives(store, self.MEDIA, 'production')
        self.assertEqual(store.uploads, [])

    def test_copies_a_new_release(self):
        store = Store(*(('nightly', key) for key in KEYS.values()))
        media.materialize_archives(store, self.MEDIA, 'production')
        self.assertEqual(store.uploads, [('production', key) for key in KEYS.values()])

    def test_refuses_a_release_that_is_nowhere(self):
        with self.assertRaises(RuntimeError):
            media.materialize_archives(Store(), self.MEDIA, 'production')


class CutTest(unittest.TestCase):
    def cut(self, store):
        built = {'archive_sha256': SHA, 'release_id': 'new'}
        config = {'runtime': {'parameter_prefix': '/chalk/nightly/managed-episode'}}
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            previous = {role: dict(member, input_sha256='same', release_id='old') for role, member in MEMBERS.items()}
            (root / 'baseline.json').write_text(json.dumps({'recorder_source_bucket': 'nightly', **previous}))
            args = SimpleNamespace(directory=root / 'build', output=root / 'media.json', baseline=root / 'baseline.json', role=None)
            with patch.object(media, 'settings', return_value=(store, config)), patch.object(media, 'fingerprint', return_value='same'), \
                 patch.object(media.recorder_release, 'build', return_value=(built, root / 'archive.tar.gz')), \
                 patch.dict('os.environ', {'CHALK_MEDIA_ARTIFACT_BUCKET': 'nightly'}):
                media.build_archives(args)
            return json.loads(args.output.read_text())

    def test_reuses_an_unchanged_archive(self):
        store = Store(*(('nightly', key) for key in KEYS.values()))
        result = self.cut(store)
        self.assertEqual([result[role]['release_id'] for role in KEYS], ['old', 'old'])
        self.assertEqual(store.uploads, [])

    def test_builds_an_unchanged_archive_again_once_it_expired(self):
        store = Store()
        result = self.cut(store)
        self.assertEqual([result[role]['release_id'] for role in KEYS], ['new', 'new'])
        self.assertEqual(store.uploads, [('nightly', key) for key in KEYS.values()])


if __name__ == '__main__':
    unittest.main()
