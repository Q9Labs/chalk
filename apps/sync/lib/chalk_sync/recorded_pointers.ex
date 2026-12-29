defmodule ChalkSync.RecordedPointers do
  @moduledoc """
  Saves where people point while their Episode is recorded, for the class video.

  Pointing is live and otherwise never stored. Samples wait here for a moment and go to Postgres in one write per
  Episode. An Episode that nobody records is left alone for a few seconds, so its pointers cost one table lookup each.
  Losing a write costs the video a moment of pointing and nothing else.
  """

  use GenServer

  alias ChalkSync.Database
  alias ChalkSync.Stateholder.EpisodeKey
  alias ChalkSync.UUID

  require Logger

  @table __MODULE__
  @flush_ms 2_000
  @unrecorded_ms 3_000
  # A video has 15 frames a second.
  @sample_ms 60
  # The renderer takes at most this many samples in one moment.
  @maximum_samples 1_000

  @recorded """
  select recording.tenant_id::text, recording.episode_id::text
  from unnest($1::uuid[], $2::uuid[]) as live(tenant_id, episode_id)
  join recordings recording on recording.tenant_id = live.tenant_id and recording.episode_id = live.episode_id
  join recording_pipelines pipeline
    on pipeline.recording_id = recording.id and pipeline.tenant_id = recording.tenant_id
  where pipeline.state in ('capture_leased', 'capturing_segmented') and pipeline.stop_requested_at is null
  """

  @save """
  select save_recording_moment($1::uuid, $2::uuid, 'pointer', pending.at_ms, pending.moment)
  from unnest($3::bigint[], $4::jsonb[]) as pending(at_ms, moment)
  """

  @type surface :: %{required(String.t()) => String.t() | integer()}

  def start_link(options \\ []),
    do: GenServer.start_link(__MODULE__, options, name: Keyword.get(options, :name, __MODULE__))

  @doc """
  Takes one sample of a person's pointer. `surface` names what they point at as the video's file does: `surface`
  with `document_id` and `page`, with `sharer_id`, or alone for the whiteboard.
  """
  @spec add(EpisodeKey.t(), surface(), map(), {integer(), number(), number()}) :: :ok
  def add(%EpisodeKey{} = episode, surface, author, sample) do
    if waiting?(EpisodeKey.authority_key(episode)),
      do: GenServer.cast(__MODULE__, {:add, episode, surface, author, sample}),
      else: :ok
  end

  @doc "Takes a laser pointer from a presence frame's cursor. A pen that hovers is not pointing."
  @spec add_laser(EpisodeKey.t(), surface(), map(), map() | nil, integer()) :: :ok
  def add_laser(episode, surface, author, %{"tool" => "pointer", "point" => point}, at_ms),
    do: add(episode, surface, author, {at_ms, point["x"], point["y"]})

  def add_laser(_episode, _surface, _author, _cursor, _at_ms), do: :ok

  # Without the table this Sync saves no pointers, as in tests that run without database workers.
  defp waiting?(key) do
    case :ets.lookup(@table, key) do
      [{_key, until}] -> until <= System.monotonic_time(:millisecond)
      [] -> true
    end
  rescue
    ArgumentError -> false
  end

  @impl true
  def init(options) do
    :ets.new(@table, [:named_table, :protected, read_concurrency: true])
    schedule_flush()

    {:ok,
     %{
       connection:
         Keyword.get_lazy(options, :connection, fn -> Database.connection_for(:background) end),
       episodes: %{}
     }}
  end

  @impl true
  def handle_cast({:add, episode, surface, author, {at_ms, _x, _y} = sample}, state) do
    pointers = Map.get(state.episodes, episode, %{})
    key = {surface, author["participant_id"]}
    pointer = Map.get(pointers, key, %{author: author, samples: [], count: 0, last_ms: 0})

    if at_ms - pointer.last_ms < @sample_ms or pointer.count >= @maximum_samples do
      {:noreply, state}
    else
      pointer = %{
        pointer
        | samples: [Tuple.to_list(sample) | pointer.samples],
          count: pointer.count + 1,
          last_ms: at_ms
      }

      {:noreply, put_in(state.episodes[episode], Map.put(pointers, key, pointer))}
    end
  end

  @impl true
  def handle_call(:flush, _from, state), do: {:reply, :ok, flush(state)}

  @impl true
  def handle_info(:flush, state) do
    schedule_flush()
    {:noreply, flush(state)}
  end

  defp schedule_flush, do: Process.send_after(self(), :flush, @flush_ms)

  defp flush(state) do
    now = System.monotonic_time(:millisecond)
    :ets.select_delete(@table, [{{:_, :"$1"}, [{:"=<", :"$1", now}], [true]}])

    if state.episodes != %{}, do: save_recorded(state, now)
    %{state | episodes: %{}}
  end

  defp save_recorded(state, now) do
    with {:ok, recorded} <- guarded(fn -> recorded(state) end) do
      {kept, unrecorded} =
        Enum.split_with(state.episodes, fn {episode, _pointers} ->
          MapSet.member?(recorded, EpisodeKey.authority_key(episode))
        end)

      Enum.each(kept, &save(&1, state.connection))

      :ets.insert(
        @table,
        for(
          {episode, _pointers} <- unrecorded,
          do: {EpisodeKey.authority_key(episode), now + @unrecorded_ms}
        )
      )
    end
  end

  defp guarded(query) do
    with {:error, reason} = failed <- Database.guard(query, {:error, :unavailable}) do
      Logger.warning("recorded pointers were not saved: #{inspect(reason, limit: 5)}")
      failed
    end
  end

  defp recorded(%{episodes: episodes, connection: connection}) do
    keys = Map.keys(episodes)
    tenants = Enum.map(keys, &UUID.dump!(&1.tenant_id))
    ids = Enum.map(keys, &UUID.dump!(&1.episode_id))

    with {:ok, %{rows: rows}} <- Database.bounded_read(connection, @recorded, [tenants, ids]),
         do: {:ok, MapSet.new(rows, &List.to_tuple/1)}
  end

  defp save({episode, pointers}, connection) do
    {times, moments} = pointers |> Enum.map(&batch/1) |> Enum.unzip()
    params = [UUID.dump!(episode.tenant_id), UUID.dump!(episode.episode_id), times, moments]
    guarded(fn -> Database.bounded_read(connection, @save, params) end)
  end

  defp batch({{surface, participant_id}, pointer}) do
    samples = [[first_ms | _point] | _rest] = Enum.reverse(pointer.samples)

    {first_ms,
     Map.merge(surface, %{
       "participant_id" => participant_id,
       "name" => pointer.author["display_name"],
       "color" => pointer.author["color"],
       "samples" => samples
     })}
  end
end
