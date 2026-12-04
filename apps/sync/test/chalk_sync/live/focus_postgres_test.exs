defmodule ChalkSync.Live.FocusPostgresTest do
  use ChalkSync.Live.FocusPostgresCase, async: false

  alias ChalkSync.TestWSClient, as: Client

  test "focus state is negotiated, visible only to viewers, and durable when it closes",
       %{
         port: port,
         connection: connection,
         fixture: fixture,
         host: host,
         guest: guest,
         collaborator: collaborator
       } do
    path = "/v1/sync?app_state=1"
    {welcome, _items, sender} = session(port, path, guest)
    assert welcome["app_state"] == true

    {host_welcome, _items, viewer} = session(port, path, host)
    assert host_welcome["app_state"] == true
    {_collaborator_welcome, _items, nonviewer} = session(port, path, collaborator)

    sender = send_state(sender, "background", false)

    assert {%{"focus_app_state" => "background", "focus_windowed" => false}, viewer} =
             next_presence_item(viewer, guest)

    assert {item, nonviewer} = next_presence_item(nonviewer, guest)
    refute Map.has_key?(item, "focus_app_state")
    refute Map.has_key?(item, "focus_windowed")

    # The tracked participant always sees their own state, even without focus.view.
    assert {%{"focus_app_state" => "background"}, sender} = next_presence_item(sender, guest)

    sender = send_state(sender, "active", false)
    assert {%{"focus_app_state" => "active"}, viewer} = next_presence_item(viewer, guest)

    [[state, windowed]] =
      Postgrex.query!(
        connection,
        "select state, windowed from episode_focus_intervals where tenant_id=$1 and space_id=$2 and episode_id=$3 and participant_id=$4",
        [
          ChalkSync.UUID.dump!(fixture.episode.tenant_id),
          ChalkSync.UUID.dump!(fixture.episode.space_id),
          ChalkSync.UUID.dump!(fixture.episode.episode_id),
          ChalkSync.UUID.dump!(guest.participant_id)
        ]
      ).rows

    assert {state, windowed} == {"background", false}

    # An older client neither negotiates nor sees the extension, and cannot send its frame.
    {old_welcome, old_items, old} = session(port, "/v1/sync", host)
    refute Map.has_key?(old_welcome, "app_state")
    {old_item, old} = presence_snapshot_item(old, old_items, guest)
    refute Map.has_key?(old_item, "focus_app_state")

    old =
      Client.send_json(old, %{
        "type" => "app_state_set",
        "state" => "inactive",
        "windowed" => false
      })

    assert {:json, %{"type" => "error", "code" => "protocol_error"}, _old} = Client.recv(old)

    Client.close_tcp(sender)
    assert {%{"state" => "disconnected"} = gone, viewer} = next_presence_item(viewer, guest)
    refute Map.has_key?(gone, "focus_app_state")
    Client.close_tcp(viewer)
    Client.close_tcp(nonviewer)
  end
end
