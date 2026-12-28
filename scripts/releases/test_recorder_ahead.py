"""recorder_ahead.py against a real git history and a live API that is a local server."""
import contextlib
import io
import json
import tempfile
import threading
import unittest
from http.server import BaseHTTPRequestHandler, HTTPServer
from pathlib import Path

import recorder_ahead
from sfu_nodes_harness import Repository


class RecorderAheadTest(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.repo = Repository(Path(directory.name) / 'repo')
        self.before = self.repo.worker()
        self.recorder = self.repo.commit('apps/api/internal/recorderworker/worker.go')
        self.after = self.repo.other()

    def ask(self, body, status=200, recorder=None):
        """Runs the command for a recorder built at `recorder`, with a live API whose /readyz answers body."""
        class Live(BaseHTTPRequestHandler):
            def do_GET(self):
                self.send_response(status if self.path == '/readyz' else 404)
                self.end_headers()
                self.wfile.write(body.encode())

            def log_message(self, *_):
                pass

        server = HTTPServer(('127.0.0.1', 0), Live)
        threading.Thread(target=server.serve_forever, daemon=True).start()
        output = io.StringIO()
        try:
            with contextlib.redirect_stderr(output), contextlib.redirect_stdout(output):
                exit_status = recorder_ahead.main(['--recorder-sha', recorder or self.recorder, '--repository', str(self.repo.root),
                                                   '--api-url', f'http://127.0.0.1:{server.server_port}'])
        finally:
            server.shutdown()
            server.server_close()
        return exit_status, output.getvalue()

    def live(self, revision, **options):
        return self.ask(json.dumps({'status': 'ok', 'revision': revision}), **options)

    def test_an_api_from_before_the_recorder_s_last_change_is_older(self):
        exit_status, output = self.live(self.before)
        self.assertEqual(exit_status, 1)
        self.assertIn('the live API is older than this recorder', output)

    def test_an_api_with_that_change_fits_also_when_the_checkout_has_moved_on_without_touching_the_recorder(self):
        self.assertEqual(self.live(self.recorder)[0], 0)
        self.assertEqual(self.live(self.recorder, recorder=self.after)[0], 0)
        self.assertEqual(self.live(self.after)[0], 0)

    def test_an_api_that_cannot_be_shown_to_be_new_enough_counts_as_older(self):
        answers = {
            'names no build': self.ask('{"status": "ok"}'),
            'is not ready': self.live(self.after, status=503),
            'is not JSON': self.ask('<html>'),
            'is not an object': self.ask('[]'),
            'runs a build this checkout lacks': self.live('f' * 40),
            'names no commit': self.live('dev'),
        }
        self.assertEqual({why: exit_status for why, (exit_status, _) in answers.items()}, dict.fromkeys(answers, 1))


if __name__ == '__main__':
    unittest.main()
