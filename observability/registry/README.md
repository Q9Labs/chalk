# Observability registry

The registry is the source of truth for telemetry vocabulary. Its schemas, generated kernels, field tables, coverage rules and exact commands are code; this file keeps the rules for changing them safely.

## Ownership rule

Add or change telemetry in the registry first, then regenerate the language kernels and proofs together. Never patch a generated kernel by hand or fork an event definition inside one service. If a field cannot be represented in the registry, that is a registry design problem, not permission to bypass it.

A slice is not done when its events compile. It is done when the event vocabulary, the evidence rows, the coverage proof and the diagnostic reader agree about what happened.

## Vocabulary judgment

Names are contracts. Use the shared fault components and item vocabulary instead of inventing service-local synonyms. A field is either safe for every row it can appear on or it does not belong in telemetry. Do not make safety depend on a caller remembering to redact it later.

Drop and budget behavior is part of the contract. Operators need to know whether evidence is complete, incomplete because the source owned the drop, incomplete because the transport or warehouse lost it, or simply absent. Do not flatten those cases into one missing-data state.

## Coverage and diagnosis

Coverage is a proof obligation, not a documentation nicety. A user-visible lifecycle needs enough rows to explain the path, and the diagnostic reader must say when the evidence is insufficient instead of filling gaps with inference.

When changing a lifecycle, update the registry, generated artifacts, fixtures and the diagnostic proof in the same change. If the proof needs an allow-list exception, the exception is part of the design and should name the missing evidence honestly.

## Handles and identity

Handles are for humans correlating rows; canonical identifiers are for joins. Keep the distinction. A short handle may help an operator compare adjacent rows, but it must never become the only stored identity needed for correctness.

Session words already have several meanings in the system. When adding another kind of session, use the registry's precise kind and field rather than relying on context to disambiguate it.
