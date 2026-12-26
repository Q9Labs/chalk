defmodule ChalkSync.ProviderAnswers do
  @moduledoc "The API's answers to provider operations, without an API."

  alias ChalkSync.ProviderBridge.Client

  @doc "A client whose calls get what `respond` returns."
  def client(respond) do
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

  def operation_response(outcome, reason),
    do: {:operation, %{"outcome" => outcome, "reason" => reason}}

  defp operation_body(fields, url, body) do
    fields
    |> Map.put("operation_id", url |> URI.parse() |> Map.fetch!(:path) |> Path.basename())
    |> Map.put("effect", JSON.decode!(body)["effect"])
    |> JSON.encode!()
  end
end
