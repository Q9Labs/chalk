defmodule ChalkSync.Transport.Socket.State do
  @moduledoc """
  The state of a v1 socket before its hello.
  """

  alias ChalkSync.Observability
  alias ChalkSync.Transport.CollaborationQueue, as: CollaborationQueue
  alias ChalkSync.Transport.Socket.ChatWrites

  # The client sends its hello once its Sync token is in hand, which on a reconnect can mean an access refresh over
  # the same slow link; 5 s closed 3G and high-latency clients with 1008 before their hello arrived.
  @hello_timeout_ms 15_000

  def awaiting_hello(opts, direct) do
    timer = Process.send_after(self(), :hello_timeout, @hello_timeout_ms)

    connection_attributes =
      opts |> Map.new() |> Map.get(:connection_attributes, %{close_code: nil})

    observability = opts |> Map.get(:observability) |> Observability.merge(nil)
    Observability.bind_logger(observability)

    observability =
      Observability.root(
        observability,
        "sync.websocket.handshake",
        Map.merge(connection_attributes, %{transport: "websocket", protocol: 1})
      )

    %{
      phase: :awaiting_hello,
      direct: direct,
      terminal: nil,
      hello_timer: timer,
      hello_until: nil,
      heartbeat_timer: nil,
      entry_timer: nil,
      entry_confirmation: Map.get(opts, :entry_confirmation, false),
      participant_self_identity: Map.get(opts, :participant_self_identity, false),
      media_off_reason: Map.get(opts, :media_off_reason, false),
      participant_details: Map.get(opts, :participant_details, false),
      screen_annotation: Map.get(opts, :screen_annotation, false),
      screen_annotation_burn_in: Map.get(opts, :screen_annotation_burn_in, false),
      presenting: Map.get(opts, :presenting, false),
      agents: Map.get(opts, :agents, false),
      presenting_state: nil,
      presenting_commands: [],
      document_annotation: Map.get(opts, :document_annotation, false),
      document_annotation_target: nil,
      document_annotation_witness: nil,
      document_annotation_commands: [],
      annotation: nil,
      annotation_commands: [],
      connection_quality: Map.get(opts, :connection_quality, false),
      app_state: Map.get(opts, :app_state, false),
      participant_devices: Map.get(opts, :participant_devices, false),
      participant_device_kinds: Map.get(opts, :participant_device_kinds, false),
      device_kind: Map.get(opts, :device_kind),
      participant_device_admissions: Map.get(opts, :participant_device_admissions, false),
      requested_entry_generation: Map.get(opts, :entry_generation, :legacy),
      terminal_ack_timer: nil,
      terminal_head: nil,
      missed_heartbeats: 0,
      opened_at_ms: System.monotonic_time(:millisecond),
      last_heartbeat_at_ms: nil,
      presence_renewed_at_ms: nil,
      presence_retry_timer: nil,
      identity: nil,
      coordinator: nil,
      commands: %{},
      collaboration_negotiated: false,
      collaboration_version: nil,
      collaboration_queue: CollaborationQueue.new(),
      chat_writes: %ChatWrites{},
      connection_attributes: connection_attributes,
      observability: observability
    }
  end
end
