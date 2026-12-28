"""Promotion compares with the release that runs in production, also after a later deployment marked its record inactive."""

import unittest

from github_release import GitHub, payload


class ProductionBaselineTests(unittest.TestCase):
    def newest(self, statuses):
        """The production release that a promotion compares with, when the records carry these statuses, newest first."""
        api = GitHub.__new__(GitHub)
        items = [dict(id=len(statuses) - index, payload=dict(channel='production-release', release_id=release)) for index, release in enumerate(statuses)]
        states = {str(item['id']): statuses[item['payload']['release_id']] for item in items}
        api.request = lambda route: [dict(state=state) for state in states[route.split('/')[1]]] if '/statuses?' in route else items
        return [payload(item)['release_id'] for item in api.deployments('production', 'production-release')]

    def test_the_running_release_counts_after_a_later_deployment_marked_it_inactive(self):
        self.assertEqual(self.newest({'running': ['inactive', 'success'], 'before': ['inactive', 'success']}), ['running'])

    def test_a_release_that_never_worked_does_not_count(self):
        self.assertEqual(self.newest({'failed': ['failure', 'in_progress'], 'running': ['success']}), ['running'])


if __name__ == '__main__':
    unittest.main()
