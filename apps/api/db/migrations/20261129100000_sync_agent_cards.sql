-- +goose Up
create table sync_agent_cards (
    tenant_id uuid not null,
    space_id uuid not null,
    episode_id uuid not null,
    card_id text not null,
    revision bigint not null,
    revision_count bigint not null,
    sender_participant_id uuid not null,
    state text not null,
    audience uuid[],
    responders uuid[],
    payload jsonb not null,
    created_at timestamptz not null,
    updated_at timestamptz not null,
    primary key (tenant_id, episode_id, card_id),
    foreign key (tenant_id, space_id, episode_id)
        references episodes(tenant_id, space_id, id)
        on delete cascade,
    foreign key (tenant_id, space_id, episode_id, sender_participant_id)
        references participants(tenant_id, space_id, episode_id, id)
        on delete cascade,
    check (card_id ~ '^[A-Za-z0-9_-]{1,64}$'),
    check (revision > 0),
    check (revision_count > 0),
    check (state in ('open', 'closed')),
    check (audience is null or cardinality(audience) between 1 and 50),
    check (responders is null or cardinality(responders) <= 50),
    check (jsonb_typeof(payload) = 'object')
);
create index sync_episode_control_retention_cleaned_agents_idx
    on sync_episode_control(retention_cleaned_at, tenant_id, episode_id)
    where retention_cleaned_at is not null;

create index sync_agent_cards_episode_idx
    on sync_agent_cards(tenant_id, episode_id, updated_at, card_id);

create table sync_agent_card_responses (
    tenant_id uuid not null,
    space_id uuid not null,
    episode_id uuid not null,
    card_id text not null,
    revision bigint not null,
    responder_participant_id uuid not null,
    action_id text not null,
    values jsonb not null,
    created_at timestamptz not null,
    primary key (tenant_id, episode_id, card_id, revision, responder_participant_id),
    foreign key (tenant_id, episode_id, card_id)
        references sync_agent_cards(tenant_id, episode_id, card_id)
        on delete cascade,
    foreign key (tenant_id, space_id, episode_id, responder_participant_id)
        references participants(tenant_id, space_id, episode_id, id)
        on delete cascade,
    check (card_id ~ '^[A-Za-z0-9_-]{1,64}$'),
    check (revision > 0),
    check (action_id ~ '^[A-Za-z0-9_-]{1,64}$'),
    check (jsonb_typeof(values) = 'object')
);
create index sync_agent_card_responses_card_idx
    on sync_agent_card_responses(tenant_id, episode_id, card_id, revision, created_at);


create table sync_agent_private_messages (
    tenant_id uuid not null,
    space_id uuid not null,
    episode_id uuid not null,
    message_id uuid not null,
    client_message_id uuid not null,
    from_participant_id uuid not null,
    to_participant_id uuid not null,
    display_name text not null,
    text text not null,
    created_at timestamptz not null,
    primary key (tenant_id, episode_id, message_id),
    unique (tenant_id, episode_id, from_participant_id, client_message_id),
    foreign key (tenant_id, space_id, episode_id)
        references episodes(tenant_id, space_id, id)
        on delete cascade,
    foreign key (tenant_id, space_id, episode_id, from_participant_id)
        references participants(tenant_id, space_id, episode_id, id)
        on delete cascade,
    foreign key (tenant_id, space_id, episode_id, to_participant_id)
        references participants(tenant_id, space_id, episode_id, id)
        on delete cascade,
    check (octet_length(text) between 1 and 16384)
);
create index sync_agent_private_messages_from_idx
    on sync_agent_private_messages(tenant_id, episode_id, from_participant_id, created_at, message_id);
create index sync_agent_private_messages_to_idx
    on sync_agent_private_messages(tenant_id, episode_id, to_participant_id, created_at, message_id);

-- +goose Down
drop index sync_episode_control_retention_cleaned_agents_idx;
drop table sync_agent_private_messages;
drop table sync_agent_card_responses;
drop table sync_agent_cards;
