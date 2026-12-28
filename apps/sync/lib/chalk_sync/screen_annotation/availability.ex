defmodule ChalkSync.ScreenAnnotation.Availability do
  @moduledoc """
  The runtime switch for screen annotation (`ChalkSync.Database.RuntimeSwitch`); annotation sockets only read its
  local cache.
  """

  alias ChalkSync.Database
  alias ChalkSync.Database.RuntimeSwitch

  def child_spec(_opts), do: %{id: __MODULE__, start: {__MODULE__, :start_link, []}}

  def start_link do
    default = default_enabled?()
    RuntimeSwitch.start_link(name: __MODULE__, read: fn -> read_enabled(default) end)
  end

  def enabled? do
    case RuntimeSwitch.enabled?(__MODULE__) do
      :not_running ->
        not Application.fetch_env!(:chalk_sync, :database_workers) and default_enabled?()

      enabled ->
        enabled
    end
  end

  defp read_enabled(default) do
    Database.guard(
      fn ->
        case Database.bounded_read(
               Database.connection_for(:background),
               "select coalesce((select enabled from screen_annotation_settings where singleton), $1)",
               [default]
             ) do
          {:ok, %{rows: [[enabled]]}} -> {:ok, enabled}
          {:error, _reason} -> :error
        end
      end,
      :error
    )
  end

  defp default_enabled?, do: Application.fetch_env!(:chalk_sync, :screen_annotation_default)
end
