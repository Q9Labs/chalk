"""Renderer media rollout and rollback semantics before and after bootstrap."""
import contextlib
import io
import json
from pathlib import Path
import sys
import tempfile
import unittest
from types import SimpleNamespace
from unittest import mock

sys.path.insert(0, str(Path(__file__).parent))
sys.path.insert(0, str(Path(__file__).parents[1] / 'recorder'))

import renderer_media


def member_files(renderer=True):
    media = {
        'schema_version': 1,
        'capture': {'image_id': '1', 'image_digest': 'sha256:' + 'a' * 64, 'release_id': 'release-old'},
        'render': {'image_id': '2', 'image_digest': 'sha256:' + 'b' * 64, 'release_id': 'release-old'},
        'dispatcher': {'bucket': 'media-artifacts', 'key': 'transcription-dispatcher/release-old/' + 'c' * 64 + '.zip', 'version_id': 'dispatcher-version', 'sha256': 'c' * 64, 'corpus_digest': 'd' * 64},
    }
    if renderer:
        media['renderer'] = {'bucket': 'media-artifacts', 'key': 'document-renderer/release-old/' + 'e' * 64 + '.zip', 'version_id': 'renderer-version', 'sha256': 'e' * 64}
    return media


def args_for(directory, media):
    root = Path(directory)
    (root / 'release.media.json').write_text(json.dumps(media))
    (root / 'release.json').write_text(json.dumps({'component_releases': {'api': {'release_id': 'release-old'}}}))
    return SimpleNamespace(manifest=root / 'release.json', output=root / 'release.media.json', dry_run=True)


class RendererMediaTest(unittest.TestCase):
    def run_deploy(self, args, provider=object()):
        stdout = io.StringIO()
        with contextlib.redirect_stdout(stdout):
            renderer_media.deploy_renderer(args, provider)
        return json.loads(stdout.getvalue())

    def test_pre_renderer_rollback_member_explicitly_leaves_renderer_idle(self):
        with tempfile.TemporaryDirectory() as directory:
            result = self.run_deploy(args_for(directory, member_files(renderer=False)))
        self.assertEqual(result['action'], 'renderer-not-recorded')
        self.assertIs(result['left_live'], True)
        self.assertIn('predate renderer', result['skipped'])
        self.assertFalse(any(key in result for key in ('artifact_bucket', 'artifact_key', 'artifact_version_id', 'version_id')))

    def test_missing_production_state_skips_before_bootstrap_without_blocking_release(self):
        with tempfile.TemporaryDirectory() as directory:
            with mock.patch.object(renderer_media, 'renderer_inputs', side_effect=ValueError('Document renderer has no Alchemy state; run bootstrap')):
                result = self.run_deploy(args_for(directory, member_files()))
        self.assertEqual(result['action'], 'renderer-not-bootstrapped')
        self.assertIs(result['verified'], False)
        self.assertIn('state does not exist', result['skipped'])

    def test_public_proof_never_prints_artifact_coordinates(self):
        with tempfile.TemporaryDirectory() as directory:
            with mock.patch.object(renderer_media, 'renderer_inputs', side_effect=ValueError('Document renderer has no Alchemy state; run bootstrap')):
                result = self.run_deploy(args_for(directory, member_files()))
        encoded = json.dumps(result)
        self.assertNotIn('media-artifacts', encoded)
        self.assertNotIn('renderer-version', encoded)
        self.assertNotIn('document-renderer/release-old', encoded)


if __name__ == '__main__':
    unittest.main()
