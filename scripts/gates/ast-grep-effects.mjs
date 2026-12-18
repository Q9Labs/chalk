// The SDK effect rule. DOM, timer, subscription, animation and resource effects are what useEffect is for and need no waiver.
// It flags two shapes: an effect whose only work is to set state, which renders twice for a value the render could derive, and an
// effect that calls fetch, which races its own reruns.
const effectCall = {
  any: [
    { pattern: "useEffect($$$ARGS)" },
    { pattern: "$REACT.useEffect($$$ARGS)" },
    {
      all: [
        { pattern: "$ALIAS($$$ARGS)" },
        {
          inside: {
            kind: "program",
            has: {
              all: [{ pattern: { context: 'import { useEffect as $ALIAS } from "react"', selector: "import_specifier" } }, { inside: { kind: "import_statement", has: { field: "source", regex: "^['\"]react['\"]$" }, stopBy: "end" } }],
              stopBy: "end",
            },
            stopBy: "end",
          },
        },
      ],
    },
  ],
};

const callTo = (callee) => ({ kind: "call_expression", has: { field: "function", ...callee } });
const timer = { regex: "^set(?:Timeout|Interval|Immediate)$" };
const setState = { all: [callTo({ kind: "identifier", regex: "^set[A-Z]" }), { not: callTo(timer) }] };
const nestedFunction = { any: [{ kind: "arrow_function" }, { kind: "function_expression" }, { kind: "function_declaration" }] };

// `element.scrollTop = 0` or `document.title = name`. Writing a ref's own `current` touches nothing outside React.
const writesOutside = { kind: "assignment_expression", has: { field: "left", kind: "member_expression", not: { has: { field: "property", regex: "^current$" } } } };

/** The callback sets state as it runs, and does nothing else, except to work out the new state. */
const onlySetsState = {
  has: {
    field: "arguments",
    has: {
      any: [{ kind: "arrow_function" }, { kind: "function_expression" }],
      has: { field: "body", any: [setState, { not: nestedFunction, has: { ...setState, stopBy: nestedFunction } }] },
      not: { has: { any: [{ all: [{ kind: "call_expression" }, { not: setState }, { not: { inside: { ...setState, stopBy: "end" } } }] }, writesOutside], stopBy: "end" } },
    },
  },
};

const fetches = { has: { any: [{ pattern: "fetch($$$REQUEST)" }, { pattern: "$HOST.fetch($$$REQUEST)" }], stopBy: "end" } };

export const sdkEffectMessage = "This effect only sets state, or calls fetch. Derive the value while rendering, set it in the event handler that changes it, or load data through the client.";
export const sdkEffectRule = { all: [effectCall, { any: [onlySetsState, fetches] }] };
