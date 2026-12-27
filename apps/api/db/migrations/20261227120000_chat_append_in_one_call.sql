-- +goose Up
-- The running release calls none of these functions, so they can arrive before the Sync that does.

-- What became of an earlier try of this message: null, 'duplicate' or 'client_message_id_conflict'.
-- +goose StatementBegin
create function sync_chat_earlier_try(
    p_tenant_id uuid,
    p_space_id uuid,
    p_participant_id uuid,
    p_participant_generation bigint,
    p_client_message_id text,
    p_request_fingerprint bytea
)
returns text
language sql
volatile
as $$
    select case when request_fingerprint = p_request_fingerprint
        then 'duplicate' else 'client_message_id_conflict' end
    from sync_chat_messages
    where tenant_id = p_tenant_id
        and space_id = p_space_id
        and participant_id = p_participant_id
        and participant_generation = p_participant_generation
        and client_message_id = p_client_message_id
$$;
-- +goose StatementEnd

-- Why these files cannot go out with this person's message, or null.
-- +goose StatementBegin
create function sync_chat_files_refusal(
    p_tenant_id uuid,
    p_space_id uuid,
    p_episode_id uuid,
    p_participant_id uuid,
    p_participant_generation bigint,
    p_attachment_ids uuid[]
)
returns text
language sql
volatile
as $$
    select case
        when count(*) <> cardinality(p_attachment_ids) then 'attachment_not_found'
        when bool_and(
            status = 'ready'
            and participant_id = p_participant_id
            and participant_generation = p_participant_generation
        ) then null
        when bool_or(status = 'attached') then 'attachment_already_claimed'
        when count(*) > 0 then 'attachment_not_ready'
    end
    from sync_chat_attachments
    where tenant_id = p_tenant_id
        and space_id = p_space_id
        and episode_id = p_episode_id
        and attachment_id = any(p_attachment_ids)
        and expires_at > now()
        and cleanup_claim_token is null
$$;
-- +goose StatementEnd

-- Saves one chat message and tells every Sync about it, in the one transaction of the call.
-- It is plpgsql because each statement has to see what others committed while this one waited for
-- the Space stream lock. A single SQL statement would keep looking at the moment before the wait.
-- A refusal is an outcome, not an error, so an error always means that the result is unknown.
-- +goose StatementBegin
create function sync_chat_append(
    p_tenant_id uuid,
    p_space_id uuid,
    p_episode_id uuid,
    p_participant_id uuid,
    p_participant_generation bigint,
    p_client_message_id text,
    p_request_fingerprint bytea,
    p_text text,
    p_attachment_ids uuid[],
    p_window_ms bigint,
    p_window_messages bigint,
    p_person_messages bigint,
    p_person_bytes bigint
)
returns table (outcome text, message jsonb, head bigint, retained_floor bigint)
language plpgsql
volatile
as $$
declare
    v_window interval := make_interval(secs => p_window_ms / 1000.0);
    v_member record;
    v_people uuid[];
    v_usage record;
    v_bytes bigint;
    v_now timestamptz;
    v_route jsonb := jsonb_build_object(
        'tenant_id', p_tenant_id, 'space_id', p_space_id, 'episode_id', p_episode_id
    );
    v_notice text;
begin
    perform set_config('lock_timeout', '750ms', true), set_config('synchronous_commit', 'on', true);

    outcome := sync_chat_earlier_try(p_tenant_id, p_space_id, p_participant_id,
        p_participant_generation, p_client_message_id, p_request_fingerprint);
    if outcome is not null then return next; return; end if;

    select episode.status as episode_status, participant.generation, participant.status,
        participant.name, participant.capabilities
    into v_member
    from episodes episode
    join participants participant
        on participant.tenant_id = episode.tenant_id
        and participant.space_id = episode.space_id
        and participant.episode_id = episode.id
    where episode.tenant_id = p_tenant_id
        and episode.space_id = p_space_id
        and episode.id = p_episode_id
        and participant.id = p_participant_id
    for share of episode, participant;

    outcome := case
        when v_member.episode_status is null then 'participant_stale'
        when v_member.episode_status <> 'active' then 'episode_ended'
        when v_member.generation <> p_participant_generation
            or v_member.status <> 'active'
            or v_member.name is null then 'participant_stale'
        when not 'sendChat' = any(v_member.capabilities) then 'capability_denied'
    end;
    if outcome is not null then return next; return; end if;

    v_people := array(
        select person.participant_id
        from chat_person_participant_ids(p_tenant_id, p_space_id, p_participant_id) person
    );

    -- Cheap checks before the Space stream lock, so a refused flood or a missing file never holds it.
    select case when count(*) >= p_window_messages then 'rate_limited' end into outcome
    from sync_chat_messages sent
    where sent.tenant_id = p_tenant_id
        and sent.space_id = p_space_id
        and sent.participant_id = any(v_people)
        and sent.created_at > now() - v_window;
    outcome := coalesce(outcome, sync_chat_files_refusal(p_tenant_id, p_space_id, p_episode_id,
        p_participant_id, p_participant_generation, p_attachment_ids));
    if outcome is not null then
        -- The original of a retry can commit after the first lookup, and then it fills the window
        -- and holds the files itself.
        outcome := coalesce(sync_chat_earlier_try(p_tenant_id, p_space_id, p_participant_id,
            p_participant_generation, p_client_message_id, p_request_fingerprint), outcome);
        return next;
        return;
    end if;

    insert into sync_chat_streams (tenant_id, space_id)
    values (p_tenant_id, p_space_id)
    on conflict do nothing;

    select stream.head_sequence + 1 into head
    from sync_chat_streams stream
    where stream.tenant_id = p_tenant_id and stream.space_id = p_space_id
    for update;

    -- From here on nobody else sends in this Space, so two sends cannot both pass these checks.
    outcome := sync_chat_earlier_try(p_tenant_id, p_space_id, p_participant_id,
        p_participant_generation, p_client_message_id, p_request_fingerprint);
    if outcome is not null then return next; return; end if;

    if cardinality(p_attachment_ids) > 0 then
        perform 1
        from sync_chat_attachments file
        where file.tenant_id = p_tenant_id
            and file.space_id = p_space_id
            and file.attachment_id = any(p_attachment_ids)
        order by file.tenant_id, file.space_id, file.attachment_id
        for update;

        outcome := sync_chat_files_refusal(p_tenant_id, p_space_id, p_episode_id,
            p_participant_id, p_participant_generation, p_attachment_ids);
        if outcome is not null then return next; return; end if;
    end if;

    -- Read under the stream lock, so message times follow the sequence and share one clock.
    v_now := date_trunc('milliseconds', clock_timestamp());
    message := jsonb_build_object(
        'type', 'chat_message',
        'message_id', gen_random_uuid(),
        'client_message_id', p_client_message_id,
        'sequence', head::text,
        'participant_id', p_participant_id,
        'display_name', v_member.name,
        'text', p_text,
        'created_at', to_char(v_now at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
        'reactions', '[]'::jsonb,
        'reaction_revision', '0',
        'attachments', coalesce((
            select jsonb_agg(jsonb_build_object(
                'attachment_id', file.attachment_id,
                'file_name', file.original_filename,
                'mime_type', file.mime_type,
                'byte_length', file.byte_length
            ) order by array_position(p_attachment_ids, file.attachment_id))
            from sync_chat_attachments file
            where file.tenant_id = p_tenant_id
                and file.space_id = p_space_id
                and file.attachment_id = any(p_attachment_ids)
        ), '[]'::jsonb)
    );
    v_bytes := octet_length(message::text);

    select count(*) as messages, coalesce(sum(sent.encoded_bytes), 0) as bytes,
        count(*) filter (where sent.created_at > now() - v_window) as recent
    into v_usage
    from sync_chat_messages sent
    where sent.tenant_id = p_tenant_id
        and sent.space_id = p_space_id
        and sent.participant_id = any(v_people);

    if v_usage.recent >= p_window_messages
        or v_usage.messages >= p_person_messages
        or v_usage.bytes + v_bytes > p_person_bytes then
        outcome := 'rate_limited';
        message := null;
        return next;
        return;
    end if;

    update sync_chat_streams stream
    set head_sequence = head,
        retained_floor_sequence = coalesce(stream.retained_floor_sequence, head),
        message_count = stream.message_count + 1,
        message_bytes = stream.message_bytes + v_bytes,
        updated_at = now()
    where stream.tenant_id = p_tenant_id
        and stream.space_id = p_space_id
        and stream.message_count < 250000
        and stream.message_bytes + v_bytes <= 2147483648;
    if not found then
        outcome := 'overloaded';
        message := null;
        return next;
        return;
    end if;

    insert into sync_chat_messages (
        tenant_id, space_id, episode_id, sequence, message_id, participant_id,
        participant_generation, client_message_id, request_fingerprint, display_name,
        message_text, encoded_bytes, created_at
    ) values (
        p_tenant_id, p_space_id, p_episode_id, head, (message->>'message_id')::uuid, p_participant_id,
        p_participant_generation, p_client_message_id, p_request_fingerprint, v_member.name,
        p_text, v_bytes, v_now
    );

    if cardinality(p_attachment_ids) > 0 then
        update sync_chat_attachments file
        set status = 'attached',
            message_sequence = head,
            message_ordinal = array_position(p_attachment_ids, file.attachment_id) - 1,
            attached_at = v_now,
            updated_at = now()
        where file.tenant_id = p_tenant_id
            and file.space_id = p_space_id
            and file.attachment_id = any(p_attachment_ids);
    end if;

    select min(kept.sequence) into retained_floor
    from sync_chat_messages kept
    where kept.tenant_id = p_tenant_id
        and kept.space_id = p_space_id
        and kept.episode_id = p_episode_id;

    -- The message goes first, so that the head finds nothing left to fetch. A message too long for a
    -- notification (8,000 bytes) is left out, and then the head makes everybody fetch it.
    v_notice := (v_route || jsonb_build_object('kind', 'chat_message', 'message', message))::text;
    if octet_length(v_notice) <= 7900 then
        perform pg_notify('chalk_collaboration_messages', v_notice);
    end if;
    perform pg_notify('chalk_collaboration_heads', (v_route || jsonb_build_object(
        'kind', 'chat_head',
        'head', jsonb_build_object(
            'head_sequence', head::text,
            'retained_floor_sequence', retained_floor::text
        )
    ))::text);

    outcome := 'committed';
    return next;
end
$$;
-- +goose StatementEnd

-- +goose Down
drop function if exists sync_chat_append(uuid, uuid, uuid, uuid, bigint, text, bytea, text, uuid[], bigint, bigint, bigint, bigint);
drop function if exists sync_chat_files_refusal(uuid, uuid, uuid, uuid, bigint, uuid[]);
drop function if exists sync_chat_earlier_try(uuid, uuid, uuid, bigint, text, bytea);
