-- +goose Up
-- A failed Transcript said only terminal_failure: the reason lived on a dead-lettered artifact job that
-- no public route shows, and the transcript.failed webhook was the only place it surfaced. One trigger
-- keeps the code on the Transcript on every path that reaches or leaves terminal_failure (a worker's
-- terminal report, lease recovery at the attempt limit, an expired transcription source).
alter table transcriptions
    add column failure_code text check (failure_code is null or octet_length(failure_code) between 1 and 96);

-- +goose StatementBegin
create function transcription_sync_failure_code() returns trigger language plpgsql as $$
begin
    if new.status = 'terminal_failure' then
        -- An AFTER trigger runs once the whole statement is done, so it sees the job the same statement
        -- dead-lettered or cancelled. Siblings cancelled because of that failure say nothing about it.
        -- The code is bounded like the webhook's, so the two always agree.
        update transcriptions
        set failure_code = coalesce(
            (select case when octet_length(jobs.error_code) between 1 and 96 then jobs.error_code else 'worker_failed' end
             from artifact_jobs jobs
             where jobs.tenant_id = new.tenant_id and jobs.transcript_id = new.id
               and jobs.state in ('dead_letter', 'cancelled') and jobs.error_code is not null
               and jobs.error_code <> 'transcript_terminal_failure'
             order by jobs.terminal_at desc nulls last, jobs.state = 'dead_letter' desc, jobs.updated_at desc
             limit 1),
            'transcript_failed')
        where id = new.id;
    elsif old.status = 'terminal_failure' then
        update transcriptions set failure_code = null where id = new.id;
    end if;
    return null;
end;
$$;
-- +goose StatementEnd

create trigger transcriptions_sync_failure_code
    after update of status on transcriptions
    for each row when (old.status is distinct from new.status)
    execute function transcription_sync_failure_code();

-- Transcripts that already failed say why too.
update transcriptions
set failure_code = coalesce(
    (select case when octet_length(jobs.error_code) between 1 and 96 then jobs.error_code else 'worker_failed' end
     from artifact_jobs jobs
     where jobs.tenant_id = transcriptions.tenant_id and jobs.transcript_id = transcriptions.id
       and jobs.state in ('dead_letter', 'cancelled') and jobs.error_code is not null
       and jobs.error_code <> 'transcript_terminal_failure'
     order by jobs.terminal_at desc nulls last, jobs.state = 'dead_letter' desc, jobs.updated_at desc
     limit 1),
    'transcript_failed')
where status = 'terminal_failure';

-- +goose Down
drop trigger transcriptions_sync_failure_code on transcriptions;
drop function transcription_sync_failure_code();
alter table transcriptions drop column failure_code;
