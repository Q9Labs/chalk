defmodule ChalkSync.DocumentAnnotation.SQL do
  @moduledoc false

  alias ChalkSync.WhiteboardV1.DrawingSQL

  # $1-$5 scope the actor as in the drawing authority; $6 and $7 name the page.
  def read do
    """
    with actor as (#{DrawingSQL.drawing_authority()})
    select actor.name, actor.capabilities, actor.can_draw, actor.draw_policy, actor.explicit_grant,
           document.presenter_id::text, document.started_at_ms, page.width, page.height,
           layer.layer_id::text, layer.revision, layer.fence, layer.paused, layer.marks,
           layer.requests, layer.history, layer.last_change,
           (extract(epoch from clock_timestamp()) * 1000)::bigint
    from actor
    left join sync_presenting_documents document
      on document.tenant_id = $1 and document.space_id = $2 and document.episode_id = $3
      and document.document_id = $6
    left join presenting_document_pages page
      on page.tenant_id = $1 and page.space_id = $2 and page.document_id = document.document_id
      and page.page = $7
    left join sync_document_annotation_layers layer
      on layer.tenant_id = $1 and layer.space_id = $2 and layer.episode_id = $3
      and layer.document_id = document.document_id and layer.page = $7
      and layer.started_at_ms = document.started_at_ms
    """
  end

  def lock_episode do
    """
    select status from episodes
    where tenant_id = $1 and space_id = $2 and id = $3
    for no key update
    """
  end

  def lock_document do
    """
    select presenter_id from sync_presenting_documents
    where tenant_id = $1 and space_id = $2 and episode_id = $3 and document_id = $4
    for share
    """
  end

  def lock_layer do
    """
    select layer_id from sync_document_annotation_layers
    where tenant_id = $1 and space_id = $2 and episode_id = $3 and document_id = $4 and page = $5
    for update
    """
  end

  def create_layer do
    """
    insert into sync_document_annotation_layers
      (tenant_id, space_id, episode_id, document_id, page, layer_id, started_at_ms)
    select tenant_id, space_id, episode_id, document_id, $5, $6, started_at_ms
    from sync_presenting_documents
    where tenant_id = $1 and space_id = $2 and episode_id = $3 and document_id = $4
    """
  end

  def update_layer do
    """
    update sync_document_annotation_layers
    set revision = $6, fence = $7, paused = $8, marks = $9, requests = $10, history = $11,
        last_change = $12, next_expiry_at_ms = $13
    where tenant_id = $1 and space_id = $2 and episode_id = $3 and document_id = $4 and page = $5
    """
  end

  def receipt do
    """
    select fingerprint, revision from sync_document_annotation_receipts
    where layer_id = $1 and participant_id = $2 and generation = $3 and operation_id = $4
    """
  end

  def purge_receipts do
    "delete from sync_document_annotation_receipts where layer_id = $1 and expires_at_ms <= $2"
  end

  def receipt_count do
    """
    select count(*), count(*) filter (where participant_id = $2 and generation = $3)
    from sync_document_annotation_receipts where layer_id = $1
    """
  end

  def store_receipt do
    """
    insert into sync_document_annotation_receipts
      (layer_id, participant_id, generation, operation_id, fingerprint, revision, expires_at_ms)
    values ($1, $2, $3, $4, $5, $6, $7)
    """
  end
end
