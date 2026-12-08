from contextlib import redirect_stdout
import io
import re
import unittest
from pathlib import Path
from unittest.mock import call, patch

import provision

class MonitorDefinitions(unittest.TestCase):
    def test_every_rule_branch_is_joined_and_each_windowed_rule_leaves_the_generic_query(self):
        query = provision.monitor_definitions({"LOG_DATASET": "logs", "TRACE_DATASET": "traces"})[0]["aplQuery"]
        self.assertEqual(query.count(" | union (\n"), len(provision.RULE_BRANCHES) + 1)
        for _, rules in provision.RULE_BRANCHES:
            for rule in rules:
                self.assertIn(f"chalk_alert_rule != '{rule}'", query)
                self.assertIn(f"'{rule}'", query.split(" | union (\n", 1)[1])

    def test_every_rule_the_collector_writes_for_readiness_is_read_by_its_query_and_watched_for_staleness(self):
        monitors = provision.monitor_definitions({"LOG_DATASET": "logs", "TRACE_DATASET": "traces"})
        stale = monitors[2]["aplQuery"]
        for rule in ("sync-readiness", "database-unreachable", "runtime-health"):
            self.assertIn(f"'{rule}'", stale)
        # A lost host writes no rows, so three minutes without one must turn the monitor red.
        self.assertIn("_time > ago(3m)", stale)
        self.assertEqual(monitors[2]["operator"], "Above")
        self.assertTrue(monitors[2]["notifyByGroup"])

    def test_the_readiness_query_judges_each_rule_on_its_own_samples(self):
        query = Path(provision.__file__).with_name("readiness.apl").read_text()
        self.assertIn("by chalk_alert_rule, probe_minute", query)
        self.assertIn("by chalk_alert_rule\n", query)
        self.assertIn("bin(now(), 30m)", query)


class NodeTooOldRule(unittest.TestCase):
    query = Path(provision.__file__).with_name("sfu-node-too-old.apl").read_text()

    def test_the_rule_is_part_of_the_first_monitor(self):
        monitor = provision.monitor_definitions({"LOG_DATASET": "logs", "TRACE_DATASET": "traces"})[0]["aplQuery"]
        self.assertIn("sfu-node-too-old", monitor)

    def test_it_reads_the_line_and_reason_the_fleet_logs(self):
        fleet = (Path(__file__).parents[3] / "apps/api/internal/adapters/chalksfu/fleet.go").read_text()
        message = re.search(r"'(chalk sfu node is out of placement)'", self.query).group(1)
        reason = re.search(r"== '(node_protocol_too_old)'", self.query).group(1)
        self.assertIn(f'"{message}"', fleet)
        self.assertIn(f'NodeProtocolTooOld = "{reason}"', fleet)

    def test_the_alert_names_no_node_or_address(self):
        message = self.query[self.query.index("alert_message"):]
        self.assertNotIn("['attributes.node']", message)


class WindowRevisionRule(unittest.TestCase):
    query = Path(provision.__file__).with_name("sfu-window-revision.apl").read_text()

    def test_the_rule_is_part_of_the_first_monitor_with_its_threshold(self):
        monitor = provision.monitor_definitions({"LOG_DATASET": "logs", "TRACE_DATASET": "traces"})[0]["aplQuery"]
        self.assertIn("sfu-window-revision", monitor)
        self.assertIn("where value >= " + provision.THRESHOLDS["SFU_REVISION_SKEW_MINUTES_IN_10M"], monitor)

    def test_it_counts_minutes_where_sfu_nodes_report_more_than_one_build(self):
        # The SFU's own log rows carry the build as service.version; a window node runs its snapshot's build.
        self.assertIn("['service.name'] == 'chalk-sfu'", self.query)
        self.assertIn("dcount(tostring(['service.version'])) by skew_minute=bin(_time, 1m)", self.query)
        self.assertIn("where builds > 1", self.query)

    def test_the_runbook_has_the_steps_the_alert_names(self):
        runbook = Path(provision.__file__).with_name("sfu-runbook.md").read_text()
        self.assertIn("Window build skew steps", self.query)
        self.assertIn("### Window build skew", runbook)

    def test_the_alert_text_is_fixed_and_reads_no_column(self):
        text = self.query[self.query.index("strcat(") :]
        self.assertNotIn("['", text)


def live(monitors, notifier_ids):
    return [{**monitor, "notifierIds": notifier_ids} for monitor in monitors]


class MonitorDrift(unittest.TestCase):
    def setUp(self):
        self.expected = provision.monitor_definitions({"LOG_DATASET": "logs", "TRACE_DATASET": "traces"})

    def test_monitors_with_no_notifier_match(self):
        self.assertEqual(provision.monitor_drift(self.expected, live(self.expected, [])), [])
        self.assertEqual(provision.monitor_drift(self.expected, [{**monitor} for monitor in self.expected]), [])

    def test_the_definitions_reference_no_notifier(self):
        self.assertTrue(all("notifierIds" not in monitor for monitor in self.expected))
        source = Path(provision.__file__).read_text().lower()
        for word in ("discord", "oncall", "slack", "whatsapp"):
            self.assertNotIn(word, source)

    def test_a_changed_query_threshold_or_flag_is_named(self):
        changed = live(self.expected, [])
        changed[0]["aplQuery"] += " | take 1"
        changed[1]["threshold"] = 99
        changed[2]["alertOnNoData"] = not changed[2]["alertOnNoData"]
        self.assertEqual(
            provision.monitor_drift(self.expected, changed),
            [f"{self.expected[0]['name']}: aplQuery differs", f"{self.expected[1]['name']}: threshold differs", f"{self.expected[2]['name']}: alertOnNoData differs"],
        )

    def test_whitespace_in_the_query_is_not_drift(self):
        spaced = live(self.expected, [])
        spaced[0]["aplQuery"] = spaced[0]["aplQuery"].replace(" | ", "\n| ")
        self.assertEqual(provision.monitor_drift(self.expected, spaced), [])

    def test_a_missing_monitor_and_an_attached_notifier_are_named(self):
        deployed = live(self.expected, [])[:2]
        deployed[0]["notifierIds"] = ["n1"]
        problems = provision.monitor_drift(self.expected, deployed)
        self.assertEqual(problems, [f"{self.expected[0]['name']}: a notifier is attached", f"{self.expected[2]['name']}: missing"])

    def test_configured_notifier_must_be_the_only_assignment_on_all_three_monitors(self):
        expected = provision.monitor_definitions({"LOG_DATASET": "logs", "TRACE_DATASET": "traces"}, notifier_id="n1")
        self.assertEqual(len(expected), 3)
        self.assertEqual(provision.monitor_drift(expected, live(expected, ["n1"])), [])
        self.assertEqual([monitor["notifierIds"] for monitor in expected], [["n1"]] * 3)
        deployed = live(expected, ["n1"])
        deployed[0]["notifierIds"] = ["n1", "unexpected"]
        deployed[2]["notifierIds"] = []
        self.assertEqual(provision.monitor_drift(expected, deployed), [
            f"{expected[0]['name']}: notifierIds differs",
            f"{expected[2]['name']}: notifierIds differs",
        ])


class NotifierProvision(unittest.TestCase):
    env = {"AXIOM_TOKEN": "test", "AXIOM_ORG_ID": "test", "LOG_DATASET": "logs", "TRACE_DATASET": "traces"}
    webhook = {"name": "Chalk alert triage", "id": "n1", "properties": {"customWebhook": {"body": "{}"}}}

    def test_live_check_resolves_the_named_notifier_without_a_local_id(self):
        monitors = provision.monitor_definitions(self.env, notifier_id="n1")
        with patch.dict("os.environ", self.env, clear=True), patch("sys.argv", ["provision.py", "--check"]), \
             patch.object(provision, "api", side_effect=[[self.webhook], monitors]) as api, redirect_stdout(io.StringIO()):
            provision.main()
        self.assertEqual(api.call_args_list, [call("GET", "/v2/notifiers"), call("GET", "/v2/monitors")])

    def test_apply_refuses_missing_or_ambiguous_notifier_before_writing(self):
        for notifiers in ([], [self.webhook, {**self.webhook, "id": "n2"}]):
            with self.subTest(notifiers=len(notifiers)), patch.dict("os.environ", self.env, clear=True), \
                 patch("sys.argv", ["provision.py", "--apply"]), patch.object(provision, "api", return_value=notifiers) as api:
                with self.assertRaisesRegex(RuntimeError, "Expected exactly one Axiom notifier"):
                    provision.main()
                api.assert_called_once_with("GET", "/v2/notifiers")


if __name__ == "__main__":
    unittest.main()
