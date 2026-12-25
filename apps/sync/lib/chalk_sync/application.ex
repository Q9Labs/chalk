defmodule ChalkSync.Application do
  @moduledoc false
  use Application
  alias ChalkSync.ExternalOperationConsumer
  alias ChalkSync.Obs
  alias ChalkSync.Obs.EvidenceSink
  alias ChalkSync.Operations.EpisodeTurns
  alias ChalkSync.Operations.Handover
  alias ChalkSync.ProviderBridge.Config, as: ProviderBridgeConfig
  alias ChalkSync.Transport.CompanionSockets
  alias ChalkSync.Transport.ListenerStop
  @listener ChalkSync.Transport.Listener
  # The turns and the drain take as long at worst, so nobody waits for this. Most operations take less than a second.
  @claimed_operations_limit_ms 8_000

  @impl true
  def start(_type, _args) do
    :ok = Obs.init()
    :ok = EvidenceSink.attach()

    children =
      [
        %{id: :pg, start: {:pg, :start_link, []}},
        {Registry, [keys: :unique, name: ChalkSync.Episodes.Registry]},
        {DynamicSupervisor, [strategy: :one_for_one, name: ChalkSync.Episodes.Supervisor]},
        {ChalkSync.Operations.Metrics, []},
        nil,
        database_child(),
        observability_child(),
        {Task.Supervisor, [name: ChalkSync.CommandTaskSupervisor]},
        {ChalkSync.Episodes.CommandIntake, []},
        {ChalkSync.Admission, []},
        {ChalkSync.Transport.DirectLimits, []},
        {ChalkSync.Transport.NodeSockets, []},
        whiteboard_authority_child(),
        whiteboard_views_child(),
        collaboration_fanout_child(),
        {ChalkSync.AgentCards.RateLimit, []},
        {ChalkSync.AgentCards.Fanout, []},
        agents_notifications_child(),
        {ChalkSync.Operations, []},
        fanout_child(),
        whiteboard_fanout_child(),
        annotation_availability_child(),
        annotation_presence_child(),
        annotation_housekeeping_child(),
        presenting_availability_child(),
        presenting_fanout_child(),
        presenting_housekeeping_child(),
        document_annotation_presence_child(),
        lifecycle_consumer_child(),
        external_operation_consumer_children(),
        work_wake_child(),
        retention_scheduler_child(),
        boot_check_child(),
        {ChalkSync.Operations.Readiness, []},
        presence_runtime_child(),
        ChalkSync.Transport.ListenerStart,
        listener_child()
      ]
      |> List.flatten()
      |> Enum.reject(&is_nil/1)

    Supervisor.start_link(children, strategy: :one_for_one, name: ChalkSync.Supervisor)
  end

  @impl true
  def prep_stop(state) do
    :ok = ListenerStop.stop(@listener)
    :ok = ExternalOperationConsumer.rest()
    rested_by = System.monotonic_time(:millisecond) + @claimed_operations_limit_ms
    :ok = Handover.leave()
    :ok = EpisodeTurns.run()
    _result = ChalkSync.Operations.begin_drain(3000)
    :ok = CompanionSockets.close_all()
    :ok = ExternalOperationConsumer.await_rested(rested_by)
    state
  end

  # Board access pollers stay out of the Episode supervisor, which drains and counts Coordinators,
  # and stop before the Authority table they write to. When Authority restarts, its table and its
  # monitors are gone, so every poller restarts with it.
  defp whiteboard_views_child do
    children = [
      {Registry, [keys: :unique, name: ChalkSync.WhiteboardV1.ViewRegistry]},
      {DynamicSupervisor, [strategy: :one_for_one, name: ChalkSync.WhiteboardV1.ViewSupervisor]}
    ]

    %{
      id: ChalkSync.WhiteboardV1.Views,
      type: :supervisor,
      start: {Supervisor, :start_link, [children, [strategy: :rest_for_one]]}
    }
  end

  defp whiteboard_authority_child do
    children = [
      {ChalkSync.WhiteboardV1.Authority, []},
      {DynamicSupervisor,
       [strategy: :one_for_one, name: ChalkSync.WhiteboardV1.Authority.Pollers]}
    ]

    %{
      id: ChalkSync.WhiteboardV1.Authority.Supervisor,
      start:
        {Supervisor, :start_link,
         [children, [strategy: :rest_for_one, name: ChalkSync.WhiteboardV1.Authority.Supervisor]]},
      type: :supervisor
    }
  end

  # Tests turn the database workers off and start their own connections per module.
  defp database_workers?, do: Application.fetch_env!(:chalk_sync, :database_workers)

  defp database_child do
    if database_workers?() do
      {ChalkSync.Database,
       url: Application.fetch_env!(:chalk_sync, :database_url),
       pool_size: Application.fetch_env!(:chalk_sync, :database_pool_size)}
    end
  end

  defp lifecycle_consumer_child do
    if database_workers?(), do: {ChalkSync.LifecycleConsumer, []}
  end

  defp external_operation_consumer_children do
    if database_workers?() do
      adapter_timeout_ms =
        Application.fetch_env!(:chalk_sync, :external_operation_adapter_timeout_ms)

      install_provider_planes(adapter_timeout_ms)

      ExternalOperationConsumer.child_specs(
        adapter_timeout_ms: adapter_timeout_ms,
        poll_interval_ms:
          Application.fetch_env!(:chalk_sync, :external_operation_poll_interval_ms),
        media_plane: Application.get_env(:chalk_sync, :media_plane),
        recording_plane: Application.get_env(:chalk_sync, :recording_plane)
      )
    end
  end

  defp work_wake_child do
    if database_workers?() do
      {ChalkSync.Database.WorkWake, url: Application.fetch_env!(:chalk_sync, :database_url)}
    end
  end

  defp install_provider_planes(adapter_timeout_ms) do
    case Application.get_env(:chalk_sync, :provider_bridge) do
      nil -> :ok
      options -> ProviderBridgeConfig.install_planes!(options, adapter_timeout_ms)
    end
  end

  defp fanout_child do
    if database_workers?() do
      {ChalkSync.Fanout.PostgresNotifications,
       url: Application.fetch_env!(:chalk_sync, :database_url)}
    end
  end

  defp collaboration_fanout_child do
    transport =
      if database_workers?(), do: {ChalkSync.Fanout.Collaboration.PostgresNotifications, nil}

    {ChalkSync.Fanout.Collaboration, transport: transport}
  end

  defp agents_notifications_child do
    if database_workers?() do
      {ChalkSync.AgentCards.Fanout.PostgresNotifications,
       url: Application.fetch_env!(:chalk_sync, :database_url)}
    end
  end

  defp whiteboard_fanout_child do
    if database_workers?() do
      {ChalkSync.WhiteboardV1.Fanout,
       url: Application.fetch_env!(:chalk_sync, :database_url), source_id: instance_id()}
    end
  end

  defp annotation_availability_child do
    if database_workers?(), do: {ChalkSync.ScreenAnnotation.Availability, []}
  end

  defp annotation_presence_child do
    presence = ChalkSync.ScreenAnnotation.Presence

    if database_workers?() do
      children = [
        {presence, []},
        {ChalkSync.ScreenAnnotation.Fanout,
         url: Application.fetch_env!(:chalk_sync, :database_url), source_id: instance_id()}
      ]

      %{id: presence, start: {Supervisor, :start_link, [children, [strategy: :rest_for_one]]}}
    else
      {presence, local_only: true}
    end
  end

  defp annotation_housekeeping_child do
    if database_workers?(), do: {ChalkSync.ScreenAnnotation.Housekeeping, []}
  end

  defp presenting_availability_child do
    if database_workers?(), do: {ChalkSync.Presenting.Availability, []}
  end

  defp presenting_fanout_child do
    if database_workers?() do
      {ChalkSync.Presenting.Fanout, url: Application.fetch_env!(:chalk_sync, :database_url)}
    end
  end

  defp document_annotation_presence_child do
    presence = ChalkSync.DocumentAnnotation.presence_options()

    if database_workers?() do
      fanout =
        ChalkSync.DocumentAnnotation.fanout_options() ++
          [url: Application.fetch_env!(:chalk_sync, :database_url), source_id: instance_id()]

      children = [
        {ChalkSync.ScreenAnnotation.Presence, presence},
        {ChalkSync.ScreenAnnotation.Fanout, fanout}
      ]

      %{
        id: ChalkSync.DocumentAnnotation.presence(),
        start: {Supervisor, :start_link, [children, [strategy: :rest_for_one]]}
      }
    else
      {ChalkSync.ScreenAnnotation.Presence, presence ++ [local_only: true]}
    end
  end

  defp presenting_housekeeping_child do
    if database_workers?(), do: {ChalkSync.Presenting.Housekeeping, []}
  end

  defp instance_id do
    Application.get_env(:chalk_sync, :instance_id) ||
      Base.url_encode64(:crypto.strong_rand_bytes(18), padding: false)
  end

  defp retention_scheduler_child do
    if database_workers?() do
      {ChalkSync.Retention.Scheduler,
       interval_ms: Application.fetch_env!(:chalk_sync, :retention_cleanup_interval_ms)}
    end
  end

  defp boot_check_child do
    if Application.fetch_env!(:chalk_sync, :enforce_production_boot_checks) do
      {ChalkSync.Operations.BootCheck, []}
    end
  end

  defp observability_child do
    if ChalkSync.Observability.enabled?() do
      ChalkSync.Observability
    end
  end

  defp listener_child do
    case Application.fetch_env!(:chalk_sync, :port) do
      :none ->
        nil

      port ->
        {Bandit,
         plug: ChalkSync.Transport.Router,
         ip: Application.fetch_env!(:chalk_sync, :listen_ip),
         port: port,
         websocket_options: websocket_options(),
         thousand_island_options: [supervisor_options: [name: @listener]]}
    end
  end

  # Bandit buffers fragmented messages up to 8 MB by default. The largest inbound message any
  # socket accepts is the whiteboard's, so a larger fragmented message is closed with 1009
  # instead of buffered. The option is per listener, not per upgrade.
  @max_fragmented_message_size ChalkSync.Contract.GeneratedWhiteboardV1.limits()[
                                 "decodedInboundFrameBytes"
                               ]

  @spec websocket_options() :: keyword()
  def websocket_options, do: [max_fragmented_message_size: @max_fragmented_message_size]

  defp presence_runtime_child do
    if database_workers?() do
      {ChalkSync.Stateholder.Postgres.PresenceRuntime,
       url: Application.fetch_env!(:chalk_sync, :database_url)}
    end
  end
end
