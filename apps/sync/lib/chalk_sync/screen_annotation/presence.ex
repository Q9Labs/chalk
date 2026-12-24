defmodule ChalkSync.ScreenAnnotation.Presence do
  @moduledoc """
  Bounded latest values, authorized by the socket's committed layer witness.

  Screen and Document annotation each run their own instance: a socket holds one
  witness per instance, and each instance wakes sockets with its own messages.
  """

  use GenServer

  alias ChalkSync.Stateholder.EpisodeKey

  @interval 34
  @relay_batch_size 128

  def child_spec(opts),
    do: %{id: Keyword.get(opts, :name, __MODULE__), start: {__MODULE__, :start_link, [opts]}}

  def start_link(opts),
    do: GenServer.start_link(__MODULE__, opts, name: Keyword.get(opts, :name, __MODULE__))

  def watch_listener(server \\ __MODULE__), do: GenServer.call(server, :watch_listener)

  def listener_status(status, server \\ __MODULE__),
    do: GenServer.call(server, {:listener_status, status})

  def join(episode, participant_id, server \\ __MODULE__),
    do: GenServer.call(server, {:join, episode, participant_id, self()})

  def leave(server \\ __MODULE__), do: GenServer.cast(server, {:leave, self()})

  def begin_refresh(identity, server \\ __MODULE__),
    do: GenServer.call(server, {:begin_refresh, identity, self()})

  def confirm(epoch, witness, server \\ __MODULE__),
    do: GenServer.call(server, {:confirm, self(), epoch, witness})

  def publish(frame, server \\ __MODULE__), do: GenServer.call(server, {:publish, self(), frame})

  def take(server \\ __MODULE__), do: GenServer.call(server, {:take, self()})

  def take_relay(server \\ __MODULE__), do: GenServer.call(server, :take_relay)

  def change(episode, invalidates?, server \\ __MODULE__),
    do: GenServer.cast(server, {:change, episode, invalidates?})

  def relay(episode, frame, server \\ __MODULE__),
    do: GenServer.cast(server, {:relay, episode, frame})

  @impl true
  def init(opts) do
    Process.send_after(self(), :sweep, 1_000)

    state = %{
      name: Keyword.get(opts, :name, __MODULE__),
      changed_message: Keyword.get(opts, :changed_message, :annotation_changed),
      ready_message: Keyword.get(opts, :ready_message, :annotation_presence_ready),
      sockets: %{},
      rates: %{},
      relays: %{},
      listener: nil,
      local_only?: opts[:local_only]
    }

    {:ok, state}
  end

  @impl true
  def handle_call(:watch_listener, {pid, _tag}, state) do
    if state.listener, do: Process.demonitor(elem(state.listener, 1), [:flush])
    listener = {pid, Process.monitor(pid), :offline}
    {:reply, :ok, reset_witnesses(%{state | listener: listener})}
  end

  def handle_call({:listener_status, status}, {pid, _tag}, %{listener: {pid, ref, _}} = state) do
    {:reply, :ok, reset_witnesses(%{state | listener: {pid, ref, status}})}
  end

  def handle_call({:join, episode, participant_id, pid}, _from, state) do
    {:reply, :ok, register(state, episode, participant_id, pid)}
  end

  def handle_call({:begin_refresh, identity, pid}, _from, state) do
    state = register(state, identity.episode, identity.participant_id, pid)
    socket = state.sockets[pid]
    {:reply, socket.epoch, put_in(state.sockets[pid].dirty, false)}
  end

  def handle_call({:confirm, pid, epoch, witness}, _from, state) do
    case state.sockets[pid] do
      %{epoch: ^epoch} ->
        {reply, witness} = if listener_ready?(state), do: {:ok, witness}, else: {:deaf, nil}
        {:reply, reply, put_in(state.sockets[pid].witness, witness)}

      _ ->
        {:reply, :stale, state}
    end
  end

  def handle_call({:take, pid}, _from, state) do
    case state.sockets[pid] do
      nil -> {:reply, [], state}
      socket -> {:reply, Map.values(socket.pending), put_in(state.sockets[pid].pending, %{})}
    end
  end

  def handle_call({:publish, pid, frame}, _from, state) do
    with %{witness: %{can_draw: true} = witness} = sender <- state.sockets[pid],
         true <- matching?(witness, frame) do
      publish_latest(state, pid, sender, frame)
    else
      _ -> {:reply, :dropped, state}
    end
  end

  def handle_call(:take_relay, _from, state) do
    batch = state.relays |> Stream.take(@relay_batch_size) |> Enum.to_list()

    {:reply, Enum.map(batch, &elem(&1, 1)),
     %{state | relays: Map.drop(state.relays, Enum.map(batch, &elem(&1, 0)))}}
  end

  @impl true
  def handle_cast({:change, episode, invalidates?}, state) do
    state =
      Enum.reduce(:pg.get_local_members(group(state, episode)), state, fn pid, state ->
        case state.sockets[pid] do
          nil ->
            state

          socket ->
            put_in(state.sockets[pid], invalidate_socket(state, socket, pid, invalidates?))
        end
      end)

    relays =
      if invalidates?,
        do: Map.reject(state.relays, fn {{key, _actor}, _sample} -> key == scope(episode) end),
        else: state.relays

    {:noreply, %{state | relays: relays}}
  end

  def handle_cast({:relay, episode, frame}, state),
    do: {:noreply, deliver_local(state, episode, frame, nil)}

  def handle_cast({:leave, pid}, state), do: {:noreply, remove(state, pid)}

  @impl true
  def handle_info(:sweep, state) do
    floor = System.monotonic_time(:millisecond) - 2_000
    now = System.system_time(:millisecond)
    rates = Map.reject(state.rates, fn {_key, {time, _pid}} -> time <= floor end)

    relays =
      Map.reject(state.relays, fn {_key, {_episode, sample}} -> sample["expires_at_ms"] <= now end)

    Process.send_after(self(), :sweep, 1_000)
    {:noreply, %{state | rates: rates, relays: relays}}
  end

  def handle_info({:DOWN, ref, :process, pid, _reason}, %{listener: {pid, ref, _}} = state),
    do: {:noreply, reset_witnesses(%{state | listener: nil})}

  def handle_info({:DOWN, ref, :process, pid, _reason}, state) do
    case state.sockets[pid] do
      %{ref: ^ref} -> {:noreply, remove(state, pid)}
      _ -> {:noreply, state}
    end
  end

  defp listener_ready?(%{listener: {_pid, _ref, :ready}}), do: true
  defp listener_ready?(%{listener: nil, local_only?: true}), do: true
  defp listener_ready?(_state), do: false

  defp reset_witnesses(state) do
    sockets =
      Map.new(state.sockets, fn {pid, socket} ->
        {pid, invalidate_socket(state, socket, pid, true)}
      end)

    %{state | sockets: sockets, relays: %{}}
  end

  defp invalidate_socket(state, socket, pid, invalidates?) do
    if not socket.dirty, do: send(pid, state.changed_message)
    next = %{socket | dirty: true}

    if invalidates?,
      do: %{next | epoch: next.epoch + 1, pending: %{}, last: nil, witness: nil},
      else: next
  end

  defp publish_latest(state, pid, sender, frame) do
    now = System.monotonic_time(:millisecond)
    key = {scope(sender.episode), sender.actor}
    removing? = removal?(frame)
    previous = state.rates[key]

    cond do
      removing? and (is_nil(sender.last) or not match?({_, ^pid}, previous)) ->
        {:reply, :dropped, state}

      not removing? and throttled?(previous, now) ->
        {:reply, :dropped, state}

      true ->
        state = put_in(state.rates[key], {now, pid})
        state = put_in(state.sockets[pid].last, if(removing?, do: nil, else: frame))
        {:reply, :ok, deliver_local_and_queue(state, sender.episode, frame, pid)}
    end
  end

  defp register(%{sockets: sockets} = state, _episode, _actor, pid) when is_map_key(sockets, pid),
    do: state

  defp register(state, episode, participant_id, pid) do
    group = group(state, episode)
    unless pid in :pg.get_local_members(group), do: :pg.join(group, pid)
    ref = Process.monitor(pid)

    socket = %{
      ref: ref,
      episode: episode,
      actor: participant_id,
      pending: %{},
      last: nil,
      epoch: 0,
      dirty: false,
      witness: nil
    }

    put_in(state.sockets[pid], socket)
  end

  defp remove(state, pid) do
    case Map.pop(state.sockets, pid) do
      {nil, _sockets} ->
        state

      {sender, sockets} ->
        Process.demonitor(sender.ref, [:flush])
        :pg.leave(group(state, sender.episode), pid)
        state = %{state | sockets: sockets}

        previous = state.rates[{scope(sender.episode), sender.actor}]

        if sender.last && match?({_, ^pid}, previous) && matching?(sender.witness, sender.last) do
          frame = %{sender.last | "cursor" => nil, "draft" => nil}
          deliver_local_and_queue(state, sender.episode, frame, pid)
        else
          state
        end
    end
  end

  defp deliver_local_and_queue(state, episode, frame, except) do
    state = deliver_local(state, episode, frame, except)
    key = {scope(episode), frame["author"]["participant_id"]}
    put_in(state.relays[key], {episode, frame})
  end

  defp deliver_local(state, episode, frame, except) do
    author = frame["author"]["participant_id"]

    Enum.reduce(:pg.get_local_members(group(state, episode)), state, fn pid, state ->
      deliver_to_socket(state, pid, except, author, frame)
    end)
  end

  defp deliver_to_socket(state, pid, except, author, frame) do
    with false <- pid == except,
         %{witness: witness, pending: pending} <- state.sockets[pid],
         true <- matching?(witness, frame),
         true <- newer?(pending[author], frame) do
      if map_size(pending) == 0, do: send(pid, state.ready_message)
      put_in(state.sockets[pid].pending[author], frame)
    else
      _ -> state
    end
  end

  defp matching?(%{layer: layer, fence: fence, until: until}, %{
         "layer_id" => layer,
         "fence" => fence
       }),
       do: until > System.system_time(:millisecond)

  defp matching?(_witness, _frame), do: false

  defp newer?(nil, _frame), do: true
  defp newer?(previous, frame), do: frame["server_at_ms"] >= previous["server_at_ms"]

  defp throttled?({time, _pid}, now), do: now - time < @interval
  defp throttled?(nil, _now), do: false

  defp removal?(frame), do: is_nil(frame["draft"]) and is_nil(frame["cursor"])
  defp group(state, episode), do: {state.name, scope(episode)}
  defp scope(episode), do: EpisodeKey.authority_key(episode)
end
