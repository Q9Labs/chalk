defmodule ChalkSync.WhiteboardV1.Repository do
  @moduledoc "Durable whiteboard-v1 repository boundary."

  alias ChalkSync.Stateholder.EpisodeKey
  alias ChalkSync.Stateholder.Identity

  @type commit :: %{
          optional(:elements) => [map()],
          operation_id: String.t(),
          outcome: :committed | :duplicate,
          scene_id: String.t(),
          revision: non_neg_integer()
        }

  @callback connect(Identity.t()) :: {:ok, map()} | {:error, atom()} | {:retryable, atom()}
  @callback episode_access(EpisodeKey.t()) ::
              {:ok,
               %{
                 required(:status) => String.t(),
                 required(:participants) => %{{String.t(), pos_integer()} => String.t()},
                 optional(:head) => {String.t(), non_neg_integer()} | nil
               }}
              | {:error, :not_found}
              | {:retryable, {:storage_unavailable, String.t()}}
  @callback commit_update(Identity.t(), map()) ::
              {:ok, commit()} | {:error, atom()} | {:retryable, atom()}
  @callback clear(Identity.t(), map()) ::
              {:ok, commit()} | {:error, atom()} | {:retryable, atom()}
  @callback set_draw_permission(Identity.t(), map()) ::
              {:ok, commit()} | {:error, atom()} | {:retryable, atom()}
  @callback set_draw_policy(Identity.t(), map()) ::
              {:ok, commit()} | {:error, atom()} | {:retryable, atom()}
  @callback draw_access(Identity.t()) :: {:ok, map()} | {:error, atom()} | {:retryable, atom()}
  @callback set_presentation(Identity.t(), map()) ::
              {:ok, commit()} | {:error, atom()} | {:retryable, atom()}
  @callback snapshot(Identity.t()) :: {:ok, map()} | {:error, atom()} | {:retryable, atom()}
  @callback read_after(Identity.t(), String.t(), non_neg_integer()) ::
              {:ok, [map()]} | {:error, atom()} | {:retryable, atom()}

  def connect(identity), do: impl().connect(identity)
  def episode_access(episode), do: impl().episode_access(episode)
  def commit_update(identity, operation), do: impl().commit_update(identity, operation)
  def clear(identity, operation), do: impl().clear(identity, operation)

  def set_draw_permission(identity, operation),
    do: impl().set_draw_permission(identity, operation)

  def set_draw_policy(identity, operation), do: impl().set_draw_policy(identity, operation)
  def draw_access(identity), do: impl().draw_access(identity)
  def set_presentation(identity, operation), do: impl().set_presentation(identity, operation)

  def snapshot(identity), do: impl().snapshot(identity)

  def read_after(identity, scene_id, revision),
    do: impl().read_after(identity, scene_id, revision)

  defp impl, do: Application.fetch_env!(:chalk_sync, :whiteboard_v1_repository)
end
