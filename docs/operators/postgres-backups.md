# Postgres backups and recovery

Production data lives in one PlanetScale Postgres database, `chalk-production`, on its `main` branch (AWS ap-southeast-1, Postgres 18). PlanetScale backs it up and Chalk runs no backup job of its own. This page says what that protects, how to prove a restore works without touching production, and what a restore cannot bring back. Addresses, credentials and the console login stay in the private operator notes.

## What protects the data

| Layer             | What it does                                                                                                                           | How we know                                                                                                                                                                   |
| ----------------- | -------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| WAL archiving     | Every committed change is archived off the cluster. `archive_timeout` is 300 s, so the archive is never more than five minutes behind. | Read from production on 8 Dec 2026: `archive_mode` is `on`, `archive_timeout` is `300`, and `pg_stat_archiver` showed no failed archive and a last archive a few minutes old. |
| Scheduled backups | PlanetScale's default policy takes a full backup every 12 hours and keeps each one for 2 days.                                         | PlanetScale's documented default. Not yet read for this branch: the operations service token cannot read backup policies, so someone with console access has to confirm it.   |
| Point-in-time     | A restore can target any moment from the oldest kept backup up to five minutes ago. It always lands on a new branch.                   | Follows from the two rows above. The drill below proves it end to end.                                                                                                        |

With the default policy the recovery window is about two days. Damage found later than that, such as a bad migration on Friday noticed on Monday, cannot be recovered from PlanetScale. Longer retention, extra scheduled backups and backups protected from deletion are billed, so changing the policy is the owner's call.

To confirm the policy, open `chalk-production` → `main` → Backups in the PlanetScale console and read the schedule, the retention and the newest backup. With a token that may read backups, the same facts come from:

```sh
pscale backup policy list chalk-production main
pscale backup list chalk-production main
```

To recheck the archive from a shell with the production runtime credential (the `dev` vault item `chalk - prod - PlanetScale DB password - runtime-2026-11`, with `PGSSLROOTCERT=system`), run read-only:

```sql
select name, setting from pg_settings where name in ('archive_mode', 'archive_timeout');
select archived_count, last_archived_time, failed_count, last_failed_time from pg_stat_archiver;
```

Postgres only switches to a new WAL segment when something was written, so an idle database can show an old `last_archived_time` and still be fully recoverable. A recent `last_failed_time`, or a `last_archived_time` more than ten minutes old while production is taking writes, means point-in-time recovery is quietly shrinking; raise it with PlanetScale support.

## What a restore cannot bring back

- **The last few minutes.** Point-in-time recovery stops five minutes before now, so a restore loses at least the writes after the chosen point.
- **Anything outside Postgres.** Recordings, whiteboard files and chat attachments live in R2, Redis holds only rate limits and short-lived OAuth state, and webhooks, emails and provider calls that already went out stay sent.
- **Production itself.** A restore never rewrites `main`. Bringing the data back is a second step, described under [Recover production data](#recover-production-data).
- **A code rollback is not a data rollback.** The `Release` rollback in [incident.md](incident.md) restores code only. It leaves migrations applied and keeps every row the newer release wrote.
- **Tenant purges.** A hard delete keeps its own encrypted subset backup ([tenant-hard-delete.md](../tenant-hard-delete.md)). Once a purge is older than the recovery window, that archive is the only way back.

## Restore drill

The drill restores production to a new branch, checks the data, and deletes the branch. It never writes to `main`, but the restored branch is a billed cluster while it exists, so delete it the same hour. Run it once a quarter and after any change to the database plan or backup policy.

1. Pick a restore point at least ten minutes ago, in UTC, for example `2026-12-08T10:00:00Z`. Read the expected values from production with the runtime credential:

   ```sql
   select (select count(*) from tenants where created_at <= '2026-12-08 10:00:00+00') as tenants,
          (select count(*) from episodes where created_at <= '2026-12-08 10:00:00+00') as episodes,
          (select max(version_id) from goose_db_version where is_applied and tstamp <= '2026-12-08 10:00:00') as migration;
   ```

2. Restore that moment into a single-node drill branch and note the time:

   ```sh
   pscale branch create chalk-production restore-drill-20261208 --from main --restore-point 2026-12-08T10:00:00Z --replicas 0
   ```

3. Wait until `pscale branch show chalk-production restore-drill-20261208` reports `ready`. The time from step 2 to here is the restore time to plan an incident around.
4. Create a read-only role that expires on its own, and connect with the credentials it prints:

   ```sh
   pscale role create chalk-production restore-drill-20261208 drill-reader --inherited-roles pg_read_all_data --ttl 2h
   ```

5. Run the query from step 1 on the drill branch. Rows created after the restore point may exist on production but not on the branch, so the counts and the migration on the branch must equal the values read in step 1. A count can only differ when rows from before the point were deleted since; check that before calling the drill failed.
6. Delete the branch, which also removes its roles, and confirm only `main` is left:

   ```sh
   pscale branch delete chalk-production restore-drill-20261208 --force
   pscale branch list chalk-production
   ```

7. Write the restore time, the check result and the date in the operator notes.

A drill that fails at any step means the recovery window above is not real. Treat it as an incident and raise it with PlanetScale support before anything else.

## Recover production data

1. Stop the damage first: roll back the release or turn off the feature as [incident.md](incident.md) describes, so nothing keeps writing bad rows.
2. Restore to a branch at a moment just before the damage, as in drill steps 2 to 4, and check that the branch holds the good data.
3. Prefer copying only the damaged rows back into `main`. Export them from the restored branch with `\copy` or `pg_dump --data-only --table`, review the rows, and apply them to `main` in one transaction. Everything written since the restore point stays.
4. Point production at the restored branch only when `main` itself is unusable. Every service holding a production database credential has to move together: the API, Sync and migrator through the runtime environment and a release, the SFU window controller through its own runtime configuration ([sfu-window-capacity.md](sfu-window-capacity.md)), and the alert-state collector, which reads the API's environment. It drops every write after the restore point, so it is the owner's decision.
5. After a row copy, delete the restored branch once the data is back in `main`. After a cutover the restored branch is production: keep it, confirm its backup policy as above, and only retire `main` once nothing points at it. Either way, record the incident as the [postmortem](incident.md#postmortem) asks.
