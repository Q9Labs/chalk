from contextlib import redirect_stdout
import io
import json
import os
import re
import unittest
from pathlib import Path
from unittest.mock import call, patch
from urllib.request import Request, urlopen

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


class NodeFullRule(unittest.TestCase):
    query = Path(provision.__file__).with_name("sfu-node-full.apl").read_text()
    media = Path(__file__).parents[3] / "features/media/sfu/internal/media"

    def test_the_rule_is_part_of_the_first_monitor(self):
        monitor = provision.monitor_definitions({"LOG_DATASET": "logs", "TRACE_DATASET": "traces"})[0]["aplQuery"]
        self.assertIn("sfu-node-full", monitor)

    def test_it_reads_the_event_and_reason_the_node_logs(self):
        event = re.search(r"== '(sfu\.admission\.refused)'", self.query).group(1)
        full, sessions = re.search(r"in \('(\w+)', '(\w+)'\)", self.query).groups()
        self.assertIn(f'EventAdmissionRefused       = "{event}"', (self.media / "events.go").read_text())
        reasons = (self.media / "telemetry.go").read_text()
        self.assertIn(f'RefusedNodeFull         = "{full}"', reasons)
        self.assertIn(f'RefusedSessions         = "{sessions}"', reasons)

    def test_only_a_refused_person_pages(self):
        # A placement hold the node refuses carries no Participant; the API falls back and the controller adds room.
        self.assertIn("attributes.participant_id", self.query)
        self.assertIn("isnotempty(participant)", self.query)
        self.assertIn('"participant_id"', (self.media / "trail.go").read_text())

    def test_a_recorder_refused_a_track_does_not_page(self):
        # A capture session joins as "capture:<recording>" and is refused through the same node_full path.
        prefix = re.search(r"not\(participant startswith '([^']+)'\)", self.query).group(1)
        capture = (Path(__file__).parents[3] / "apps/api/internal/adapters/chalksfu/capture_plane.go").read_text()
        self.assertIn(f'ParticipantID: "{prefix}" +', capture)

    def test_the_alert_names_no_node_tenant_or_episode(self):
        message = self.query[self.query.index("alert_message"):]
        for field in ("attributes.node", "attributes.tenant_id", "attributes.episode_id", "service.instance.id"):
            self.assertNotIn(field, message)


class SyncMemoryRule(unittest.TestCase):
    query = Path(provision.__file__).with_name("sync-memory.apl").read_text()
    root = Path(__file__).parents[3]

    def test_the_rule_is_part_of_the_first_monitor(self):
        monitor = provision.monitor_definitions({"LOG_DATASET": "logs", "TRACE_DATASET": "traces"})[0]["aplQuery"]
        self.assertIn("sync-memory", monitor)
        self.assertIn("['traces']", monitor)

    def test_it_reads_the_span_and_field_sync_emits(self):
        observability = (self.root / "apps/sync/lib/chalk_sync/observability.ex").read_text()
        self.assertIn('"sync.runtime.health"', observability)
        self.assertIn("memory_total_bytes: measurements.memory_total_bytes", observability)
        self.assertIn("name == 'sync.runtime.health'", self.query)
        self.assertIn("['attributes.custom']['memory_total_bytes']", self.query)

    def test_both_thresholds_sit_below_the_container_limit(self):
        container = (self.root / "infrastructure/managed-episode/quadlet/chalk-sync.container.in").read_text()
        limit = int(re.search(r"--memory=(\d+)g", container).group(1)) << 30
        warn = int(provision.THRESHOLDS["SYNC_MEMORY_WARN_BYTES"])
        critical = int(provision.THRESHOLDS["SYNC_MEMORY_CRITICAL_BYTES"])
        self.assertEqual(warn, limit * 3 // 4)
        self.assertLess(warn, critical)
        self.assertLess(critical, limit * 9 // 10)

    def test_the_alert_names_no_node(self):
        message = self.query[self.query.index("alert_message"):]
        self.assertNotIn("instance", message)


@unittest.skipUnless(os.environ.get("AXIOM_TOKEN"), "needs an Axiom query token to evaluate APL")
class SyncMemoryFixtures(unittest.TestCase):
    """Runs the real rule in Axiom over fixture spans that stand in for the trace dataset."""

    GiB = 1 << 30

    def evaluate(self, samples):
        rows = ", ".join(f"{age},'{instance}',{int(memory)}.0" for age, instance, memory in samples)
        fixture = (
            f"(datatable(age_s:int, instance_id:string, memory:real)[{rows}]"
            " | extend _time=now() - age_s * 1s, ['service.name']='chalk-sync', name='sync.runtime.health',"
            " ['attributes.custom']=bag_pack('memory_total_bytes', memory), ['service.instance.id']=instance_id)"
        )
        query = Path(provision.__file__).with_name("sync-memory.apl").read_text().replace("['${TRACE_DATASET}']", fixture)
        for key, value in provision.THRESHOLDS.items():
            query = query.replace("${" + key + "}", value)
        request = Request(
            "https://api.axiom.co/v1/datasets/_apl?format=tabular",
            data=json.dumps({"apl": query, "startTime": "now-1h", "endTime": "now"}).encode(),
            method="POST",
            headers={"Authorization": "Bearer " + os.environ["AXIOM_TOKEN"], "Content-Type": "application/json"},
        )
        with urlopen(request, timeout=60) as response:
            table = json.load(response)["tables"][0]
        names = [field["name"] for field in table["fields"]]
        rows = [dict(zip(names, values)) for values in zip(*table["columns"])]
        return [(row["alert_message"].split("\n")[3], row["value"]) for row in rows]

    def minutes(self, *memory):
        return [(20 + 60 * index, "node", value * self.GiB) for index, value in enumerate(memory)]

    def test_stays_quiet_below_the_warning(self):
        self.assertEqual(self.evaluate(self.minutes(1.45, 1.45, 1.45, 1.45)), [])

    def test_warns_when_memory_stays_high_for_three_minutes(self):
        self.assertEqual(self.evaluate(self.minutes(1.6, 1.6, 1.6, 1.4)), [("Sync memory is high", 1)])

    def test_a_short_spike_or_a_recovery_does_not_warn(self):
        self.assertEqual(self.evaluate(self.minutes(1.6, 1.4, 1.4)), [])
        self.assertEqual(self.evaluate(self.minutes(1.4, 1.6, 1.6, 1.6)), [])

    def test_pages_at_once_near_the_limit_but_not_on_a_stale_sample(self):
        self.assertEqual(self.evaluate(self.minutes(1.75)), [("Sync is about to run out of memory", 1)])
        self.assertEqual(self.evaluate([(120, "node", 1.75 * self.GiB)]), [])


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
