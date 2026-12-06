-- name: GetEpisodeChatEpisode :one
-- The Episode is qualified by Tenant and Space, so another Tenant's or Space's Episode reads as missing.
select ended_at
from episodes
where tenant_id = sqlc.arg(tenant_id)
    and space_id = sqlc.arg(space_id)
    and id = sqlc.arg(episode_id);

-- name: GetEpisodeChatMessageSequence :one
select sequence
from sync_chat_messages
where tenant_id = sqlc.arg(tenant_id)
    and space_id = sqlc.arg(space_id)
    and episode_id = sqlc.arg(episode_id)
    and message_id = sqlc.arg(message_id);

-- name: ListEpisodeChatMessages :many
-- identity_kind matches GetEpisodeAttendance, so a sender maps to the same person in both reads.
select m.message_id, m.sequence, m.created_at, m.participant_id, m.display_name, m.message_text,
    (case when i.id is not null then i.kind
          when p.account_id is not null or p.role = 'owner' then 'user'
          else 'guest' end)::text as identity_kind,
    i.external_id
from sync_chat_messages m
join participants p on p.tenant_id = m.tenant_id and p.space_id = m.space_id
    and p.episode_id = m.episode_id and p.id = m.participant_id
left join identities i on i.tenant_id = p.tenant_id and i.id = p.identity_id
where m.tenant_id = sqlc.arg(tenant_id)
    and m.space_id = sqlc.arg(space_id)
    and m.episode_id = sqlc.arg(episode_id)
    and m.sequence > sqlc.arg(after_sequence)
order by m.sequence
limit sqlc.arg(row_limit);

-- name: ListEpisodeChatMessageAttachments :many
-- Only a file attached to a message was shared in the chat; an upload never sent stays private to its sender.
select coalesce(message_sequence, 0)::bigint as message_sequence, attachment_id, original_filename, mime_type, byte_length
from sync_chat_attachments
where tenant_id = sqlc.arg(tenant_id)
    and space_id = sqlc.arg(space_id)
    and episode_id = sqlc.arg(episode_id)
    and status = 'attached'
    and message_sequence = any(sqlc.arg(message_sequences)::bigint[])
order by message_sequence, message_ordinal;

-- name: ListEpisodeChatMessageReactions :many
select message_id, emoji, participant_id
from sync_chat_message_reactions
where tenant_id = sqlc.arg(tenant_id)
    and space_id = sqlc.arg(space_id)
    and message_id = any(sqlc.arg(message_ids)::uuid[])
order by message_id, emoji, participant_id;

-- name: GetEpisodeChatAttachment :one
select object_key, original_filename, mime_type, byte_length,
    (cleanup_claim_token is not null)::boolean as cleanup_claimed
from sync_chat_attachments
where tenant_id = sqlc.arg(tenant_id)
    and space_id = sqlc.arg(space_id)
    and episode_id = sqlc.arg(episode_id)
    and attachment_id = sqlc.arg(attachment_id)
    and status = 'attached';
