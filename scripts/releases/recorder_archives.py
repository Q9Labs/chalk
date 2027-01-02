"""Recorder archives a release reuses from, or copies between, the artifact buckets."""
import importlib.util
from pathlib import Path
import sys
import tempfile

ROOT = Path(__file__).resolve().parents[2]
sys.path.append(str(ROOT / 'scripts/recorder'))
from release_core import digest, require
_recorder_spec = importlib.util.spec_from_file_location("recorder_archive_release", ROOT / "scripts/recorder/release.py")
recorder_release = importlib.util.module_from_spec(_recorder_spec)
_recorder_spec.loader.exec_module(recorder_release)


def is_published(provider, bucket, key, sha):
    try:
        recorder_release.verify_object(provider, bucket, key, sha)
    except RuntimeError:
        return False
    return True


def materialize_archives(provider, media, bucket):
    source = media['recorder_source_bucket']
    for role in ('capture', 'render'):
        member = media[role]
        key, sha = member['archive_key'], member['archive_sha256']
        # The target keeps its archives, so going back to an old release works after the source expired.
        if source != bucket and not is_published(provider, bucket, key, sha):
            observed = recorder_release.verify_object(provider, source, key, sha)
            with tempfile.TemporaryDirectory(prefix='chalk-recorder-promote-') as directory:
                path = Path(directory) / 'archive.tar.gz'
                provider.aws('s3api', 'get-object', '--bucket', source, '--key', key,
                             '--if-match', observed['ETag'], path, timeout=600)
                require(digest(path.read_bytes()) == sha, 'promoted recorder archive SHA256 mismatch')
                recorder_release.publish(provider, bucket, role, member, path)
        recorder_release.verify_object(provider, bucket, key, sha)
