"""Whether a Promote run was refused for live calls before it deployed anything.

A refusal deployed nothing, so it neither uses up the automatic attempt for its SHA nor pages anyone, and Promote rolls
nothing back. Two places refuse: the `live-calls` job before the release starts, and the deploy job's recheck right
before anything drains, which also reports a node deploy that refused before its drain. Anything else that failed, even
in the same job, counts as a real failure.

  promote_refusal.py <run id>   prints `refused` or `failed` for a finished Promote run"""
import json
import subprocess
import sys

LIVE_CALLS_JOB = 'live-calls'
# The step name in ci.yml's deploy-managed job. promote-graph.test.mjs checks the workflow still uses it.
RECHECK_STEP = 'Recheck live calls right before the backend deploys'


def refused(jobs):
    """`jobs` is the `jobs` list of `gh run view --json jobs`."""
    for job in jobs:
        if job.get('name') == LIVE_CALLS_JOB and job.get('conclusion') == 'failure':
            return True
        for step in job.get('steps') or []:
            if step.get('name') == RECHECK_STEP and step.get('conclusion') == 'failure':
                return True
    return False


def main(argv=None):
    args = sys.argv[1:] if argv is None else argv
    if len(args) != 1 or not args[0].isdigit():
        sys.exit('usage: promote_refusal.py <run id>')
    view = subprocess.run(['gh', 'run', 'view', args[0], '--json', 'jobs'], capture_output=True, text=True, check=True, timeout=60)
    print('refused' if refused(json.loads(view.stdout)['jobs']) else 'failed')


if __name__ == '__main__':
    main()
