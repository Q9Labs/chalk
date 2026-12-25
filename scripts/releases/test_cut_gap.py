import unittest
from datetime import datetime, timedelta, timezone

from github_release import cut_decision


class CutGapTests(unittest.TestCase):
    NOW = datetime(2026, 11, 10, 14, 0, tzinfo=timezone.utc)

    def decide(self, minutes_ago, manual=False):
        attempt = dict(id=1, created_at=(self.NOW - timedelta(minutes=minutes_ago)).isoformat(), payload=dict(channel='nightly-attempt'))
        return cut_decision('a' * 40, [attempt], self.NOW, manual)

    def test_a_burst_of_landings_waits_45_minutes_for_the_next_cut(self):
        self.assertEqual(self.decide(44), (False, 'cut attempted in the last 45 minutes'))
        self.assertTrue(self.decide(45)[0])

    def test_a_manual_cut_ignores_the_gap(self):
        self.assertTrue(self.decide(1, manual=True)[0])


if __name__ == '__main__':
    unittest.main()
