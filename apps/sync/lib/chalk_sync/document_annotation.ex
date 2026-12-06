defmodule ChalkSync.DocumentAnnotation do
  @moduledoc """
  Drawing on presented Documents, through the Document frames of the screen
  annotation v1 extension. It needs both runtime switches it builds on, so turning
  off screen annotation or Presenting also turns it off.
  """

  alias ChalkSync.Presenting.Availability, as: PresentingAvailability
  alias ChalkSync.ScreenAnnotation.Availability, as: AnnotationAvailability

  @presence ChalkSync.DocumentAnnotation.Presence

  def enabled?, do: AnnotationAvailability.enabled?() and PresentingAvailability.enabled?()

  @doc "The name of this surface's Presence server."
  def presence, do: @presence

  def presence_options,
    do: [
      name: @presence,
      changed_message: {:document_annotation, :changed},
      ready_message: {:document_annotation, :presence_ready}
    ]

  def fanout_options,
    do: [
      name: ChalkSync.DocumentAnnotation.Fanout,
      presence: @presence,
      control_channel: "chalk_document_annotation",
      presence_channel: "chalk_document_annotation_presence"
    ]
end
