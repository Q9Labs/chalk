import os
import tempfile
import unittest
from datetime import datetime, timezone
from pathlib import Path
from unittest.mock import Mock, patch

import live_calls
import release
import proof_cover
from github_release import GitHub, payload
from test_release import OTHER_SHA, SHA, held


def at(hour, minute=0, second=0, day=15):
    return datetime(2026, 11, day, hour, minute, second, tzinfo=timezone.utc)


class LiveCallsTests(unittest.TestCase):
    def read(self, body):
        return live_calls.read_live_calls('https://api.example/', 'secret-token', lambda url, token: body if url.endswith('/readyz') and token == 'secret-token' else b'')

    def test_the_count_is_read_from_the_readiness_body_and_never_defaults_to_zero(self):
        self.assertEqual(self.read(b'{"live_participants": 0}'), live_calls.Quiet())
        self.assertEqual(self.read(b'{"live_participants": 3}'), live_calls.Busy())
        for body in (b'{}', b'{"live_participants": -1}', b'{"live_participants": true}', b'{"live_participants": "0"}', b'[]', b'not json'):
            with self.subTest(body=body):
                self.assertIsInstance(self.read(body), live_calls.Unknown)

        def refuse(url, token):
            raise OSError('connection refused')
        self.assertIsInstance(live_calls.read_live_calls('https://api.example', 'secret-token', refuse), live_calls.Unknown)
        for url, token in (('', 'secret-token'), ('http://api.example', 'secret-token'), ('https://api.example', '')):
            with self.subTest(url=url, token=bool(token)):
                self.assertIsInstance(live_calls.read_live_calls(url, token, lambda url, token: b'{"live_participants": 0}'), live_calls.Unknown)

    def test_the_unknown_reason_never_carries_the_token_or_the_url(self):
        def refuse(url, token):
            raise OSError(f'cannot reach {url} with {token}')
        reason = live_calls.read_live_calls('https://api.example', 'secret-token', refuse).reason
        self.assertNotIn('secret-token', reason)
        self.assertNotIn('api.example', reason)

    def await_quiet(self, readings, **options):
        remaining, naps, said = list(readings), [], []
        live_calls.await_quiet(lambda: remaining.pop(0) if len(remaining) > 1 else remaining[0], naps.append, say=said.append, **options)
        return naps, said

    def test_promote_deploys_at_once_when_no_call_runs_and_waits_for_calls_to_end(self):
        self.assertEqual(self.await_quiet([live_calls.Quiet()])[0], [])
        naps, said = self.await_quiet([live_calls.Busy(), live_calls.Busy(), live_calls.Quiet()])
        self.assertEqual(naps, [60, 60])
        self.assertEqual(said[-1], 'No live calls. Continuing.')

    def test_promote_refuses_when_calls_outlast_the_wait_and_never_prints_the_count(self):
        naps, said = [], []
        with self.assertRaises(ValueError) as error:
            live_calls.await_quiet(lambda: live_calls.Busy(), naps.append, wait_minutes=3, say=said.append)
        self.assertEqual(naps, [60, 60, 60])
        self.assertIn('participants are in live calls after waiting 3 minutes', str(error.exception))
        self.assertIn('allow_live_calls', str(error.exception))

    def test_promote_treats_an_unreadable_count_as_busy_and_a_person_can_allow_it(self):
        with self.assertRaises(ValueError) as error:
            live_calls.await_quiet(lambda: live_calls.Unknown('no answer'), lambda seconds: None, wait_minutes=2, say=lambda line: None)
        self.assertIn('live calls unknown: no answer', str(error.exception))
        for reading in (live_calls.Busy(), live_calls.Unknown('no answer')):
            naps, said = self.await_quiet([reading], allow_live_calls=True)
            self.assertEqual(naps, [])
            self.assertTrue(said[0].startswith('allow_live_calls=true: continuing with '))

    def test_promote_refuses_once_the_quiet_window_has_closed(self):
        clock = iter([at(0, 59, day=16)] * 2 + [at(1, 5, day=16)])
        naps = []
        with self.assertRaises(ValueError) as error:
            live_calls.await_quiet(lambda: live_calls.Busy(), naps.append, deadline=at(1, day=16), now=lambda: next(clock), say=lambda line: None)
        self.assertEqual(naps, [60])
        self.assertIn('too late to deploy inside the quiet window', str(error.exception))

    def test_the_guard_refuses_from_one_promote_p90_before_the_end_of_the_window(self):
        limit = live_calls.last_start(at(1, day=16))
        self.assertEqual(limit, at(0, 10, day=16))
        for now, passes in ((at(0, 9, 59, day=16), True), (at(0, 10, day=16), False), (at(0, 59, day=16), False)):
            with self.subTest(now=f'{now:%H:%M:%S}'):
                try:
                    live_calls.await_quiet(lambda: live_calls.Quiet(), lambda seconds: None, now=lambda: now, say=lambda line: None, deadline=limit)
                except ValueError:
                    self.assertFalse(passes)
                else:
                    self.assertTrue(passes)

    def test_a_quiet_read_that_ends_after_the_window_closed_does_not_approve(self):
        clock = iter([at(0, 59, 59, day=16), at(1, 0, 1, day=16)])
        with self.assertRaises(ValueError):
            live_calls.await_quiet(lambda: live_calls.Quiet(), lambda seconds: None, now=lambda: next(clock), say=lambda line: None,
                                   deadline=at(1, day=16))


def readiness(answer):
    """Fake the HTTP boundary: the production API answers with these bytes, or fails with this error."""
    opener = Mock()
    if isinstance(answer, Exception):
        opener.open.side_effect = answer
    else:
        opener.open.return_value.read.return_value = answer
    return patch.object(live_calls.urllib.request, 'build_opener', return_value=opener)


QUIET, BUSY = b'{"live_participants": 0}', b'{"live_participants": 2}'


class GuardEntryTests(unittest.TestCase):
    def run_main(self, env):
        seen = {}

        def capture(read, sleep, **options):
            seen.update(options)

        with patch.dict(os.environ, env, clear=True), patch.object(live_calls, 'await_quiet', capture):
            live_calls.main()
        return seen

    def test_promote_waits_twenty_minutes_and_the_deploy_recheck_waits_only_its_own(self):
        self.assertEqual(self.run_main({})['wait_minutes'], live_calls.LIVE_CALL_WAIT_MINUTES)
        recheck = self.run_main({'LIVE_CALLS_WAIT_MINUTES': '5'})
        self.assertEqual(recheck['wait_minutes'], 5)
        self.assertFalse(recheck['allow_live_calls'])
        self.assertIsNone(recheck['deadline'])


class AutoPromoteWindowTests(unittest.TestCase):
    """Automatic promotion names a SHA only inside the quiet window and only while no call runs."""

    def setUp(self):
        directory = self.enterContext(tempfile.TemporaryDirectory())
        self.output = Path(directory) / 'output'
        self.enterContext(patch.dict(os.environ, GITHUB_OUTPUT=str(self.output), GITHUB_STEP_SUMMARY=str(Path(directory) / 'summary'),
                                     SCORECARD_OVERRIDE='', LIVE_CALLS_API_URL='https://api.example', LIVE_CALLS_API_TOKEN='token'))
        # Release validation, the production lookup and git ancestry have their own tests (test_release.py); selection runs for real.
        self.enterContext(patch.object(release, 'validate_choice', side_effect=lambda github, item: payload(item)))
        self.enterContext(patch.object(release, 'previous_production', return_value=dict(target_sha=OTHER_SHA)))
        self.enterContext(patch.object(release, 'ancestor'))
        # The fixtures' SHAs are not in this checkout: a latency record covers its own SHA, and a path changed whenever two SHAs differ.
        self.enterContext(patch.object(proof_cover, 'descends', side_effect=lambda sha, target: sha == target))
        self.enterContext(patch.object(proof_cover, 'paths_changed', side_effect=lambda previous, target, prefixes: previous != target))

    def github(self):
        item = held()
        api = Mock(spec=GitHub)
        latency = [dict(id=9, payload=dict(channel='nightly-latency', target_sha=SHA, result='passed', scorecard_result='passed',
                                           scorecard_gated_metrics=[], scorecard_missing_items=[]))]
        host = [dict(id=8, payload=dict(channel='nightly-host-proof', target_sha=SHA, result='passed'))]
        cross = [dict(id=7, payload=dict(channel='nightly-cross-platform', target_sha=SHA, result='passed'))]
        records = {'nightly-latency': latency, 'nightly-host-proof': host, 'nightly-cross-platform': cross}
        api.deployments.side_effect = lambda environment, task='nightly-cut', **kwargs: records.get(task, [item])
        api.request.side_effect = lambda route: [dict(state=item['latest_status'])] if '/statuses?' in route else item
        return api

    def promoted(self, now, answer=QUIET):
        with patch.object(live_calls, 'now', return_value=now), readiness(answer):
            release.auto_promote(self.github(), None)
        return dict(line.split('=', 1) for line in self.output.read_text().splitlines())

    def test_it_waits_for_the_quiet_window(self):
        for now, promotes in ((at(20, 59), False), (at(21), True), (at(23, 59), True), (at(0, 9, day=16), True),
                              (at(0, 10, day=16), False), (at(0, 44, day=16), False), (at(0, 59, day=16), False),
                              (at(1, day=16), False), (at(12), False)):
            with self.subTest(now=f'{now:%H:%M}'):
                self.assertEqual(self.promoted(now)['sha'], SHA if promotes else '')

    def test_it_holds_while_calls_run_or_the_count_is_unknown(self):
        for answer in (BUSY, OSError('no answer'), b'{}'):
            with self.subTest(answer=answer):
                self.assertEqual(self.promoted(at(22, 5), answer)['sha'], '')

    def test_a_slow_read_that_crosses_the_end_of_the_window_promotes_nothing(self):
        for first, second in ((at(0, 59, 59, day=16), at(1, 0, 1, day=16)), (at(0, 44, 59, day=16), at(0, 45, day=16))):
            with self.subTest(read_ends=f'{second:%H:%M:%S}'), patch.object(live_calls, 'now', side_effect=[first, second]), readiness(QUIET):
                with self.assertRaises(ValueError) as error:
                    live_calls.require_quiet_window()
                self.assertIn('too late to dispatch', str(error.exception))

    def test_it_hands_promote_the_end_of_the_window(self):
        self.assertEqual(self.promoted(at(22, 5))['until'], '2026-11-16T01:00:00+00:00')
        self.assertEqual(self.promoted(at(0, 5, day=16))['until'], '2026-11-16T01:00:00+00:00')
        self.assertEqual(self.promoted(at(0, 10, day=16))['until'], '')  # Inside the last 50 minutes the guard would refuse, so nothing is dispatched.


if __name__ == '__main__':
    unittest.main()
