defmodule ChalkSync.Stateholder.RequiredCapabilityTest do
  @moduledoc """
  The SDK reads the capability behind a refused command from the contract, because the refusal on
  the wire does not carry it. Sync must check the same one, or the SDK names the wrong permission.
  """
  use ExUnit.Case, async: true

  alias ChalkSync.Contract.GeneratedV1
  alias ChalkSync.Stateholder.Postgres.Authority

  @contract Path.expand("../../../../../contract/schema/sync-v1.json", __DIR__)
            |> File.read!()
            |> Jason.decode!()

  test "Sync checks the capability the contract names for every command and operation" do
    atoms = Map.merge(GeneratedV1.client_commands(), GeneratedV1.client_operations())

    for entry <- @contract["commands"] ++ @contract["operations"],
        entry["capability"] not in @contract["reservedCapabilities"] do
      expected = entry["capability"] || entry["authorization"]

      assert {entry["name"], Authority.required_capability(atoms[entry["name"]])} ==
               {entry["name"], expected}
    end
  end
end
