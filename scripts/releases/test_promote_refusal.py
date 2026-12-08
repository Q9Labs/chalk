import unittest

from promote_refusal import RECHECK_STEP, refused


def job(name, conclusion, steps=()):
    return {'name': name, 'conclusion': conclusion, 'steps': [{'name': step, 'conclusion': result} for step, result in steps]}


DEPLOY = 'release / Deploy managed release'


class PromoteRefusalTests(unittest.TestCase):
    def test_the_guard_job_refusing_keeps_the_attempt(self):
        self.assertTrue(refused([job('approve', 'success'), job('live-calls', 'failure'), job('release / deploy', 'skipped')]))

    def test_the_recheck_refusing_keeps_the_attempt(self):
        self.assertTrue(refused([job('live-calls', 'success'), job(DEPLOY, 'failure', [('Bring the Chalk SFU nodes to this release before the API deploys', 'success'), (RECHECK_STEP, 'failure')])]))

    def test_a_failure_after_the_deploy_started_uses_the_attempt(self):
        steps = [(RECHECK_STEP, 'success'), ('Deploy, health-check, and prove release', 'failure')]
        self.assertFalse(refused([job('live-calls', 'success'), job(DEPLOY, 'failure', steps)]))

    def test_a_failed_node_deploy_uses_the_attempt(self):
        steps = [('Bring the Chalk SFU nodes to this release before the API deploys', 'failure'), (RECHECK_STEP, 'skipped')]
        self.assertFalse(refused([job('live-calls', 'success'), job(DEPLOY, 'failure', steps)]))

    def test_a_failed_proof_uses_the_attempt(self):
        self.assertFalse(refused([job('live-calls', 'success'), job(DEPLOY, 'success', [(RECHECK_STEP, 'success')]), job('proof', 'failure')]))


if __name__ == '__main__':
    unittest.main()
