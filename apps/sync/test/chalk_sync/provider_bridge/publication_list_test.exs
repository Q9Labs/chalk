defmodule ChalkSync.ProviderBridge.PublicationListTest do
  use ExUnit.Case, async: true

  alias ChalkSync.ProviderBridge.Client
  alias ChalkSync.Stateholder.EpisodeKey
  alias ChalkSync.UUID

  # What 100 people with a microphone and a camera take, in the longest references the API accepts.
  # Sync reads the list on every connect, so while it refuses the list nobody can come into the class
  # or back to it.
  test "reads the list of a class of 100 people with a microphone and a camera on" do
    publications =
      for _person <- 1..100,
          participant <- [UUID.generate()],
          source <- ["microphone", "camera"] do
        %{
          "participant_id" => participant,
          "source" => source,
          "enabled" => true,
          "publication_id" => String.duplicate("p", 256)
        }
      end

    body =
      JSON.encode!(%{
        "observations" => [
          %{"incarnation" => 1, "sequence" => 200, "publications" => publications}
        ],
        "has_more" => false,
        "next_cursor" => nil
      })

    client =
      Client.new!(base_url: "http://localhost:4000", transport: fn _request -> {:ok, body} end)

    episode = %EpisodeKey{
      tenant_id: UUID.generate(),
      space_id: UUID.generate(),
      episode_id: UUID.generate()
    }

    assert {:ok, %{sequence: 200, publications: read}} =
             Client.observe_episode_publications(client, episode)

    assert length(read) == 200
  end
end
