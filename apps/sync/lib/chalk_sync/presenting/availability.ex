defmodule ChalkSync.Presenting.Availability do
  @moduledoc """
  The runtime switch for Presenting (`ChalkSync.Database.RuntimeSwitch`); presenting sockets only read its local
  cache. They poll slowly, so a change of the switch is pushed to them at once.

  The API decides whether Presenting can be served and publishes that to `presenting_api_capability`.
  Sync offers Presenting only while the API says it is servable and the operator override allows it.
  The node default stands in only until an API release that publishes has started.
  """

  alias ChalkSync.Database
  alias ChalkSync.Database.RuntimeSwitch
  alias ChalkSync.Presenting.Fanout

  def child_spec(_opts), do: %{id: __MODULE__, start: {__MODULE__, :start_link, []}}

  def start_link do
    default = default_enabled?()

    RuntimeSwitch.start_link(
      name: __MODULE__,
      read: fn -> read_enabled(default) end,
      changed: &Fanout.invalidate_all/0
    )
  end

  def enabled? do
    case RuntimeSwitch.enabled?(__MODULE__) do
      :not_running ->
        not Application.fetch_env!(:chalk_sync, :database_workers) and default_enabled?()

      enabled ->
        enabled
    end
  end

  # Once the API has published, it alone decides what is servable and the override only narrows it, exactly as the
  # API reads it. Until then (or on a schema without the table) the override and the node default apply as before.
  @published_query """
  select coalesce(
    (select servable and coalesce((select enabled from presenting_settings where singleton), true)
       from presenting_api_capability where singleton),
    coalesce((select enabled from presenting_settings where singleton), $1))
  """
  @override_query "select coalesce((select enabled from presenting_settings where singleton), $1)"

  defp read_enabled(default), do: Database.guard(fn -> read_published(default) end, :error)

  defp read_published(default) do
    case query(@published_query, default) do
      {:error, %Postgrex.Error{postgres: %{code: :undefined_table}}} -> read_override(default)
      result -> answer(result)
    end
  end

  defp read_override(default) do
    case query(@override_query, default) do
      {:error, %Postgrex.Error{postgres: %{code: :undefined_table}}} -> {:ok, default}
      result -> answer(result)
    end
  end

  defp query(sql, default),
    do: Database.bounded_read(Database.connection_for(:background), sql, [default])

  defp answer({:ok, %{rows: [[enabled]]}}), do: {:ok, enabled}
  defp answer({:error, _reason}), do: :error

  defp default_enabled?, do: Application.get_env(:chalk_sync, :presenting_default, false)
end
