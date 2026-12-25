defmodule ChalkSync.ExternalOperationRetryPostgresTest do
  @moduledoc """
  When a provider operation is tried again after a call that did not confirm it: soon when the call
  is known to have failed, and only after the claim lease when it may still be running.
  """
  use ExUnit.Case, async: false

  import ExUnit.CaptureLog

  alias ChalkSync.ExternalOperationConsumer
  alias ChalkSync.ExternalOperationConsumer.Execution
  alias ChalkSync.ProviderBridge.Client
  alias ChalkSync.ProviderBridge.MediaPlane
  alias ChalkSync.ProviderBridge.RecordingPlane
  alias ChalkSync.Stateholder
  alias ChalkSync.Stateholder.Operation
  alias ChalkSync.Stateholder.Postgres
  alias ChalkSync.Stateholder.Postgres.SQL.ExternalOperationClaims
  alias ChalkSync.SyncPostgres
  alias ChalkSync.TestProcess
  alias ChalkSync.UUID

  @database_url System.get_env("CHALK_SYNC_TEST_DATABASE_URL") ||
                  System.get_env("CHALK_DATABASE_URL")
  if is_nil(@database_url), do: @moduletag(skip: "set CHALK_SYNC_TEST_DATABASE_URL")

  @refused {:error, {:failed_connect, [{:to_address, {~c"api", 1}}, {:inet, [], :econnrefused}]}}

  setup_all do
    previous = Application.get_env(:chalk_sync, :database_connections)
    connections = SyncPostgres.start_connections(@database_url, 2)
    Application.put_env(:chalk_sync, :database_connections, SyncPostgres.selector(connections))

    on_exit(fn ->
      if previous,
        do: Application.put_env(:chalk_sync, :database_connections, previous),
        else: Application.delete_env(:chalk_sync, :database_connections)

      Enum.each(connections, &TestProcess.stop/1)
    end)

    {:ok, connection: hd(connections)}
  end

  setup %{connection: connection} do
    fixture = SyncPostgres.seed_episode(connection, 2, %{}, %{participants: [%{}, %{}]})
    on_exit(fn -> SyncPostgres.cleanup(connection, fixture.episode) end)
    [host, speaker] = fixture.identities

    {:ok, mute} =
      Operation.new("retry_mute_0000000001", :mute_participant, %{
        "participantId" => speaker.participant_id
      })

    {:ok, %{result: :pending, external_operation_id: id}} = Postgres.begin_operation(host, mute)
    {:ok, episode: fixture.episode, id: id}
  end

  test "a mute the API refused is tried again within 3 seconds for half a minute, then more slowly",
       context do
    first_half_minute = [1, 2, 3, 3, 3, 3, 3, 3, 3, 3, 3]
    assert Enum.sum(first_half_minute) == 30

    for seconds <- first_half_minute ++ [6, 12, 24, 48, 60, 60] do
      make_due(context)
      assert_next_attempt(context, seconds, fn -> run_claimed(context, fn -> @refused end) end)
    end
  end

  # At the 100th try a removed person is put back and a class that was ending runs on.
  test "an API that stays away for 85 minutes does not use up the 100 tries" do
    seconds = Enum.sum_by(1..99, &ExternalOperationClaims.retry_seconds/1)
    assert seconds >= 85 * 60
  end

  # The API is gone for 1.5 seconds, so the calls at 0 and 1 second fail and the one at 3 works.
  test "a running lane mutes within seconds of the API coming back", context do
    back_at = System.monotonic_time(:millisecond) + 1_500

    respond = fn ->
      if System.monotonic_time(:millisecond) < back_at,
        do: @refused,
        else: {:operation, %{"outcome" => "confirmed"}}
    end

    capture_log(fn ->
      start_supervised!(
        {ExternalOperationConsumer,
         lane: :provider,
         name: :retry_test_lane,
         poll_interval_ms: 100,
         media_plane: {MediaPlane, MediaPlane.new!(client(respond))}}
      )

      assert wait_until_applied(context, back_at + 20_000)
    end)
  end

  test "a mute the API answered with a passing failure is tried again soon", context do
    for response <- [
          {:ok, 500, [], ~s({"error":{"code":"internal.error"}})},
          {:ok, 503, [], "Service Unavailable"},
          {:ok, 429, [], "{}"},
          operation_response("retryable_failure", "executor_unavailable")
        ] do
      reset_attempts(context)
      assert_next_attempt(context, 1, fn -> run_claimed(context, fn -> response end) end)
    end
  end

  test "a mute that may still be running keeps its whole lease", context do
    for response <- [
          {:error, :timeout},
          {:error, :socket_closed_remotely},
          {:ok, 502, [], "Bad Gateway"},
          {:ok, 504, [], "Gateway Timeout"},
          {:ok, 200, [], "not json"},
          operation_response("ambiguous", "provider_result_ambiguous"),
          operation_response("retryable_failure", "timeout")
        ] do
      reset_attempts(context)
      assert_next_attempt(context, 60, fn -> run_claimed(context, fn -> response end) end)
    end
  end

  test "a stopping Sync finishes the mute it has claimed", context do
    test = self()
    lane = start_lane(fn -> wait_for_answer(test) end)
    assert_receive {:calling, call}, 5_000

    :ok = ExternalOperationConsumer.rest([lane])

    rested =
      Task.async(fn -> ExternalOperationConsumer.await_rested([lane], now_ms() + 10_000) end)

    send(call, {:answer, {:operation, %{"outcome" => "confirmed"}}})

    assert :ok = Task.await(rested, 10_000)
    assert {:ok, %{status: :applied}} = Postgres.read_operation(context.episode, context.id)
  end

  test "a stopping Sync gives a mute back when its call does not end in time", context do
    test = self()
    lane = start_lane(fn -> wait_for_answer(test) end)
    assert_receive {:calling, call}, 5_000
    ended = Process.monitor(call)

    :ok = ExternalOperationConsumer.rest([lane])

    assert_next_attempt(context, 1, fn ->
      assert :ok = ExternalOperationConsumer.await_rested([lane], now_ms())
    end)

    assert_receive {:DOWN, ^ended, :process, ^call, _reason}, 1_000
    assert {:ok, %{status: :pending}} = Postgres.read_operation(context.episode, context.id)
  end

  test "a late failure leaves the lease of the node that claimed the mute after it", context do
    make_due(context)
    stale = claim(context)
    make_due(context)

    assert_next_attempt(context, 60, fn ->
      claim(context)
      execute(context, stale, fn -> @refused end)
    end)
  end

  # The attempt count stops at 100, so from there it no longer tells two claims apart.
  test "a source stop past its last counted attempt keeps its whole lease", context do
    query!(
      context,
      "update sync_external_operations set attempt_count = 99, next_attempt_at = now() where external_operation_id = $1"
    )

    assert_next_attempt(context, 60, fn ->
      {episode, mute} = claim(context)
      stop = %{mute | name: :role_transition_source_stop, source: :microphone}
      execute(context, {episode, stop}, fn -> @refused end)
    end)
  end

  test "an end whose recording stop may still be running keeps its whole lease", context do
    make_due(context)

    assert_next_attempt(context, 60, fn ->
      {episode, mute} = claim(context)
      ending = %{mute | name: :end_episode, recording_id: UUID.generate()}

      capture_log(fn ->
        Execution.execute_page([{episode, ending}], %{
          lane_state(fn -> @refused end)
          | recording_plane:
              {RecordingPlane, RecordingPlane.new!(client(fn -> {:error, :timeout} end))}
        })
      end)
    end)
  end

  defp run_claimed(context, respond), do: execute(context, claim(context), respond)

  defp execute(_context, claimed, respond) do
    capture_log(fn ->
      assert {%{pending: 1}, 0} = Execution.execute_page([claimed], lane_state(respond))
    end)
  end

  defp start_lane(respond) do
    start_supervised!(
      {ExternalOperationConsumer,
       lane: :provider,
       name: :resting_test_lane,
       poll_interval_ms: 100,
       media_plane: {MediaPlane, MediaPlane.new!(client(respond))}}
    )
  end

  defp wait_for_answer(test) do
    send(test, {:calling, self()})
    receive do: ({:answer, response} -> response)
  end

  defp now_ms, do: System.monotonic_time(:millisecond)

  defp lane_state(respond) do
    %{
      lane: self(),
      concurrency: 1,
      media_plane: {MediaPlane, MediaPlane.new!(client(respond))},
      recording_plane: nil,
      adapter_timeout_ms: 1_000
    }
  end

  defp client(respond) do
    Client.new!(
      base_url: "http://localhost:4000",
      transport: fn :post, url, _headers, body, _options ->
        case respond.() do
          {:operation, fields} -> {:ok, 200, [], operation_body(fields, url, body)}
          response -> response
        end
      end
    )
  end

  defp operation_response(outcome, reason),
    do: {:operation, %{"outcome" => outcome, "reason" => reason}}

  defp operation_body(fields, url, body) do
    fields
    |> Map.put("operation_id", url |> URI.parse() |> Map.fetch!(:path) |> Path.basename())
    |> Map.put("effect", JSON.decode!(body)["effect"])
    |> JSON.encode!()
  end

  defp claim(%{id: id}) do
    {:ok, operations} = Stateholder.claim_provider_operations(64)
    Enum.find(operations, fn {_episode, operation} -> operation.external_operation_id == id end)
  end

  defp make_due(context) do
    query!(
      context,
      "update sync_external_operations set next_attempt_at = now() where external_operation_id = $1"
    )
  end

  defp wait_until_applied(context, deadline) do
    {:ok, %{status: status}} = Postgres.read_operation(context.episode, context.id)

    cond do
      status == :applied ->
        true

      System.monotonic_time(:millisecond) > deadline ->
        false

      true ->
        Process.sleep(50)
        wait_until_applied(context, deadline)
    end
  end

  defp reset_attempts(context) do
    query!(
      context,
      "update sync_external_operations set attempt_count = 0, next_attempt_at = now() where external_operation_id = $1"
    )
  end

  # Whatever set the next attempt ran between the two clock reads, so a slow machine cannot fail this.
  defp assert_next_attempt(context, seconds, run) do
    {started_at, _due_at} = read_clock_and_due_time(context)
    run.()
    {finished_at, due_at} = read_clock_and_due_time(context)

    assert DateTime.diff(due_at, started_at, :microsecond) >= seconds * 1_000_000
    assert DateTime.diff(due_at, finished_at, :microsecond) <= seconds * 1_000_000
  end

  defp read_clock_and_due_time(context) do
    %{rows: [[clock, due_at]]} =
      query!(
        context,
        "select now(), next_attempt_at from sync_external_operations where external_operation_id = $1"
      )

    {clock, due_at}
  end

  defp query!(%{connection: connection, id: id}, statement),
    do: Postgrex.query!(connection, statement, [UUID.dump!(id)])
end
