defmodule ChalkSync.Observability.OtlpHeadersTest do
  # Changes environment variables and the exporter's config.
  use ExUnit.Case, async: false

  @endpoint_variable "CHALK_SYNC_OTLP_ENDPOINT"
  @traces "OTEL_EXPORTER_OTLP_TRACES_HEADERS"
  @all_signals "OTEL_EXPORTER_OTLP_HEADERS"
  @runtime_config Path.expand("../../../config/runtime.exs", __DIR__)

  setup do
    variables = Map.new([@endpoint_variable, @traces, @all_signals], &{&1, System.get_env(&1)})
    config = Application.get_all_env(:opentelemetry_exporter)

    on_exit(fn ->
      for {key, _value} <- Application.get_all_env(:opentelemetry_exporter),
          do: Application.delete_env(:opentelemetry_exporter, key)

      Application.put_all_env(opentelemetry_exporter: config)
      System.put_env(variables)
    end)

    System.put_env(Map.new(variables, fn {name, _value} -> {name, nil} end))
    System.put_env(@endpoint_variable, "https://traces.example.test")
  end

  test "the exporter sends the header that the setting means" do
    # A header value is a credential, so a failure names the case and not the values.
    wrong =
      for {meaning, variable, setting, expected} <- [
            {"an encoded space", @traces,
             "Authorization=Bearer%20made-up,X-Axiom-Dataset=made-up", "Bearer made-up"},
            {"an encoded space for all signals", @all_signals, "Authorization=Bearer%20made-up",
             "Bearer made-up"},
            {"a plain space", @traces, "Authorization=Bearer made-up,X-Axiom-Dataset=made-up",
             "Bearer made-up"},
            {"an encoded percent sign, comma and equals sign", @traces,
             "Authorization=Bearer%20a%25b%2Cc%3D", "Bearer a%b,c="},
            {"a plain percent sign inside", @traces, "Authorization=Bearer made%up",
             "Bearer made%up"},
            {"a plain percent sign at the end, and a plus", @traces,
             "Authorization=Bearer made+up%", "Bearer made+up%"},
            {"a percent sign that decodes to no text", @traces, "Authorization=Bearer made%ffup",
             "Bearer made%ffup"},
            {"a line break, which would start a second header", @traces,
             "Authorization=Bearer%20a%0D%0AX-Other:%20b", nil}
          ],
          sent_authorization(variable, setting) != expected,
          do: meaning

    assert wrong == []
  end

  # Reads the real runtime config, then asks the exporter which headers it would send.
  defp sent_authorization(variable, setting) do
    System.put_env(variable, setting)
    config = Config.Reader.read!(@runtime_config, env: :test)
    Application.put_all_env(Keyword.take(config, [:opentelemetry_exporter]))
    %{headers: headers} = :otel_exporter_traces_otlp.merge_with_environment(%{})
    System.delete_env(variable)
    Application.delete_env(:opentelemetry_exporter, :otlp_headers)
    Application.delete_env(:opentelemetry_exporter, :otlp_traces_headers)

    Enum.find_value(headers, fn {name, value} ->
      if to_string(name) == "Authorization", do: to_string(value)
    end)
  end
end
