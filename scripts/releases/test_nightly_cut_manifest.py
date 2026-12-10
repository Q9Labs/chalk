"""A nightly cut always publishes a release manifest, because every proof lane downloads one."""

import unittest
from pathlib import Path

import release

WORKFLOWS = Path(release.ROOT) / '.github/workflows'


class NightlyCutManifestTests(unittest.TestCase):
    def test_a_cut_that_builds_no_image_still_publishes_a_manifest_for_its_proofs(self):
        # The proof lanes download release-manifest-<release_id>. A cut of 6.3.1 (SDK versions only) published none,
        # so every lane looked for "release-manifest-" and the cut failed.
        nightly = (WORKFLOWS / 'nightly.yml').read_text()
        job = nightly[nightly.index('\n  release:'):nightly.index('\n  record:')]
        self.assertRegex(job, r'(?m)^      publish_runtime_only: true$')
        self.assertRegex(job, r'(?m)^      deploy_managed: false$')
        ci = (WORKFLOWS / 'ci.yml').read_text()
        plan = ci[ci.index('\n  plan-managed:'):ci.index('\n  check-managed-contracts:')]
        self.assertIn('PUBLISH_RUNTIME_ONLY: ${{ inputs.publish_runtime_only }}', plan)
        self.assertIn('"$classification" == none && ( "$DEPLOY_MANAGED" == "true" || "$PUBLISH_RUNTIME_ONLY" == "true"', plan)


if __name__ == '__main__':
    unittest.main()
