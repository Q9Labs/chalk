defmodule ChalkSync.ProviderBridge.MediaPlane do
  @moduledoc "API-backed provider-neutral MediaPlane adapter."

  @behaviour ChalkSync.MediaPlane

  alias ChalkSync.ProviderBridge.Client
  alias ChalkSync.Stateholder.EpisodeKey

  @enforce_keys [:client]
  defstruct [:client, context: %{}, participant_generation_resolver: nil, control_revision: nil]

  @type t :: %__MODULE__{
          client: Client.t(),
          context: map(),
          participant_generation_resolver: function() | nil,
          control_revision: pos_integer() | nil
        }

  @spec new(Client.t() | keyword() | map(), keyword()) :: {:ok, t()} | {:error, atom()}
  def new(client_or_options, options \\ [])

  def new(%Client{} = client, options), do: build(client, options)

  def new(options, adapter_options) when is_list(options) or is_map(options) do
    with {:ok, client} <- Client.new(options), do: build(client, adapter_options)
  end

  def new(_client, _options), do: {:error, :invalid_options}

  @spec new!(Client.t() | keyword() | map(), keyword()) :: t()
  def new!(client_or_options, options \\ []) do
    case new(client_or_options, options) do
      {:ok, adapter} -> adapter
      {:error, reason} -> raise ArgumentError, "invalid provider media adapter: #{reason}"
    end
  end

  @impl true
  def with_call(%__MODULE__{} = adapter, call) do
    adapter
    |> apply_headers(call)
    |> apply_participant(call)
    |> apply_control_revision(call)
  end

  defp apply_headers(adapter, %{headers: headers}), do: with_context(adapter, headers)
  defp apply_headers(adapter, _call), do: adapter

  defp apply_participant(
         adapter,
         %{participant_id: participant_id, participant_generation: generation}
       ),
       do: with_participant_generation(adapter, participant_id, generation)

  defp apply_participant(adapter, _call), do: adapter

  defp apply_control_revision(adapter, %{control_revision: revision}),
    do: with_control_revision(adapter, revision)

  defp apply_control_revision(adapter, _call), do: adapter

  @spec with_context(t(), map() | keyword()) :: t()
  def with_context(%__MODULE__{} = adapter, context) when is_list(context),
    do: with_context(adapter, Map.new(context))

  def with_context(%__MODULE__{} = adapter, context) when is_map(context),
    do: %{adapter | context: Map.merge(adapter.context, context)}

  @spec with_participant_generation(t(), String.t() | nil, pos_integer() | nil) :: t()
  def with_participant_generation(
        %__MODULE__{} = adapter,
        participant_id,
        generation
      )
      when is_binary(participant_id) and is_integer(generation) and generation > 0 do
    resolver = fn _episode, candidate_id ->
      if candidate_id == participant_id, do: generation
    end

    %{adapter | participant_generation_resolver: resolver}
  end

  def with_participant_generation(%__MODULE__{} = adapter, _participant_id, _generation),
    do: %{adapter | participant_generation_resolver: nil}

  @doc """
  Orders the next grant, revoke or removal against the Episode's other source controls.
  The revision is one more than the Episode control revision Sync read when it decided,
  so the media plane applies a delayed or retried control only if nothing newer exists.
  """
  @spec with_control_revision(t(), pos_integer() | nil) :: t()
  def with_control_revision(%__MODULE__{} = adapter, revision)
      when is_integer(revision) and revision > 0,
      do: %{adapter | control_revision: revision}

  def with_control_revision(%__MODULE__{} = adapter, _revision),
    do: %{adapter | control_revision: nil}

  @impl true
  def grant_publication(adapter, operation_id, episode, participant_id, source) do
    operation(adapter, operation_id, episode, "media.grant_publication",
      participant_id: participant_id,
      publication_source: source
    )
  end

  @impl true
  def revoke_publication(adapter, operation_id, episode, participant_id, source) do
    operation(adapter, operation_id, episode, "media.revoke_publication",
      participant_id: participant_id,
      publication_source: source
    )
  end

  @impl true
  def close_subscriptions(adapter, operation_id, episode, participant_id) do
    operation(adapter, operation_id, episode, "media.close_subscriptions",
      participant_id: participant_id
    )
  end

  @impl true
  def remove_participant(adapter, operation_id, episode, participant_id) do
    operation(adapter, operation_id, episode, "media.remove_participant",
      participant_id: participant_id
    )
  end

  @impl true
  def end_episode(adapter, operation_id, episode) do
    operation(adapter, operation_id, episode, "media.end_episode", [])
  end

  @impl true
  def observe_episode_publications(%__MODULE__{} = adapter, %EpisodeKey{} = episode) do
    Client.observe_episode_publications(context_client(adapter), episode)
  end

  def observe_episode_publications(_adapter, _episode), do: {:error, :invalid_contract}

  defp operation(%__MODULE__{} = adapter, operation_id, %EpisodeKey{} = episode, effect, fields) do
    payload =
      fields
      |> Keyword.put(:effect, effect)
      |> Keyword.put(:tenant_id, episode.tenant_id)
      |> Keyword.put(:episode_id, episode.episode_id)
      |> maybe_generation(adapter, episode)
      |> maybe_control_revision(adapter, effect)
      |> Map.new()

    case Client.post_operation(context_client(adapter), operation_id, payload) do
      {:ok, outcome} ->
        outcome

      {:error, {:retryable_failure, reason}} ->
        {:retryable_failure, reason}

      {:error, {:terminal_failure, reason}} ->
        {:terminal_failure, reason}

      {:error, reason}
      when reason in [:invalid_contract, :invalid_source, :invalid_cursor, :invalid_limit] ->
        {:terminal_failure, reason}

      {:error, reason} when is_atom(reason) ->
        {:retryable_failure, reason}

      {:error, _reason} ->
        {:retryable_failure, :transport_error}
    end
  end

  defp operation(_adapter, _operation_id, _episode, _effect, _fields),
    do: {:terminal_failure, :invalid_contract}

  defp maybe_control_revision(fields, %__MODULE__{control_revision: revision}, effect)
       when is_integer(revision) and
              effect in [
                "media.grant_publication",
                "media.revoke_publication",
                "media.remove_participant"
              ],
       do: Keyword.put(fields, :control_revision, revision)

  defp maybe_control_revision(fields, _adapter, _effect), do: fields

  defp maybe_generation(fields, %__MODULE__{participant_generation_resolver: nil}, _episode),
    do: fields

  defp maybe_generation(fields, %__MODULE__{participant_generation_resolver: resolver}, episode)
       when is_function(resolver) do
    participant_id = Keyword.get(fields, :participant_id)

    generation =
      cond do
        is_nil(participant_id) -> nil
        is_function(resolver, 2) -> resolver.(episode, participant_id)
        is_function(resolver, 1) -> resolver.(participant_id)
        true -> nil
      end

    if is_integer(generation) and generation > 0,
      do: Keyword.put(fields, :participant_generation, generation),
      else: fields
  rescue
    _ -> fields
  end

  defp context_client(%__MODULE__{client: client, context: context}),
    do: Client.with_context(client, context)

  defp build(%Client{} = client, options) when is_list(options) do
    with {:ok, context} <- normalize_context(Keyword.get(options, :context, %{})),
         :ok <- resolver_option(Keyword.get(options, :participant_generation_resolver)) do
      {:ok,
       %__MODULE__{
         client: client,
         context: context,
         participant_generation_resolver: Keyword.get(options, :participant_generation_resolver)
       }}
    end
  end

  defp build(_client, _options), do: {:error, :invalid_options}

  defp resolver_option(nil), do: :ok
  defp resolver_option(value) when is_function(value, 1) or is_function(value, 2), do: :ok
  defp resolver_option(_value), do: {:error, :invalid_options}

  defp normalize_context(context) when is_map(context), do: {:ok, context}
  defp normalize_context(context) when is_list(context), do: {:ok, Map.new(context)}
  defp normalize_context(_context), do: {:error, :invalid_options}
end
