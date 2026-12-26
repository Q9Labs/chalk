defmodule ChalkSync.RuntimeSwitchTest do
  # A quiet switch is read once, not every second; a wake reads it at once; and a failed read is tried again soon
  # without flipping the answer.
  use ExUnit.Case, async: true

  alias ChalkSync.Database.RuntimeSwitch

  test "a quiet switch is left alone, and a wake reads it at once" do
    start_switch(:quiet_switch, {:ok, true})
    assert_receive :read, 1_000
    refute_receive :read, 1_500
    assert RuntimeSwitch.enabled?(:quiet_switch)

    answer(:quiet_switch, {:ok, false})
    send(:quiet_switch, :wake)
    assert_receive :read, 1_000
    assert_receive :changed, 1_000
    refute RuntimeSwitch.enabled?(:quiet_switch)
  end

  test "a failed read keeps the answer and is tried again after a second" do
    start_switch(:failing_switch, {:ok, true})
    assert_receive :read, 1_000

    answer(:failing_switch, :error)
    send(:failing_switch, :wake)
    assert_receive :read, 1_000
    assert_receive :read, 1_500
    assert RuntimeSwitch.enabled?(:failing_switch)

    answer(:failing_switch, {:ok, false})
    assert_receive :changed, 1_500
    refute RuntimeSwitch.enabled?(:failing_switch)
  end

  defp start_switch(name, first) do
    test = self()
    start_supervised!({Agent, fn -> first end}) |> Process.register(answers(name))

    options = [
      name: name,
      read: fn ->
        send(test, :read)
        Agent.get(answers(name), & &1)
      end,
      changed: fn -> send(test, :changed) end
    ]

    start_supervised!(%{id: name, start: {RuntimeSwitch, :start_link, [options]}})
  end

  defp answer(name, value), do: Agent.update(answers(name), fn _answer -> value end)

  defp answers(name), do: :"#{name}_answers"
end
