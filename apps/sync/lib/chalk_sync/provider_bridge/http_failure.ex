defmodule ChalkSync.ProviderBridge.HttpFailure do
  @moduledoc """
  Reads an unsuccessful HTTP status from the API, and the reason its body gave, as an operation failure.
  """

  def classify(429, _reason), do: {:retryable_failure, :rate_limited}

  # A proxy answers these while the API may still be working on the request.
  def classify(502, _reason), do: {:retryable_failure, :transport_error}
  def classify(504, _reason), do: {:retryable_failure, :timeout}

  def classify(status, _reason) when status >= 500,
    do: {:retryable_failure, :provider_unavailable}

  def classify(400, reason), do: {:terminal_failure, reason || :invalid_contract}
  def classify(401, reason), do: {:terminal_failure, reason || :invalid_token}
  def classify(403, reason), do: {:terminal_failure, reason || :forbidden}
  def classify(404, reason), do: {:terminal_failure, reason || :not_found}
  def classify(409, reason), do: {:terminal_failure, reason || :conflict}

  def classify(status, reason) when status >= 400,
    do: {:terminal_failure, reason || :invalid_contract}

  def classify(_status, _reason), do: {:retryable_failure, :transport_error}
end
