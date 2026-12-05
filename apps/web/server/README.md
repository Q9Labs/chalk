# Dashboard server

The dashboard Pages server is a narrow authenticated proxy to the dashboard engine. Code, contracts and workflows own routes, schemas, constants and test commands; this file keeps the security and product judgment that must survive refactors.

## Trust boundary

The dashboard has no database of its own. It proves the signed-in person's identity to the engine on each request and never returns provider tokens, service credentials, storage keys or other server secrets to the browser. Identity is the provider subject; there is no account linking layer.

The production entrypoint must reject fixture identity, and the bundle check must reject fixture code. A local sign-in fixture is development convenience only and must never be able to reach production.

Every response is uncached unless it is explicitly static. JSON POSTs require a same-site `Origin` and CSRF proof. The Apple callback is the only deliberate cross-site POST because that is how Apple's browser flow returns.

## Engine access shape

Lists fan out only over the caller's newest Spaces and are honest when truncated. Cursors stay stateless: a client may resume a page, but the server does not retain hidden list state. Owner join and refresh-access use the sealed-seat authority the engine issued; the cookie cache is a performance detail and never a second authority.

Webhook update patches only the fields that actually changed. A redacted webhook URL shown to the user is never submitted back as a new secret. Transcript creation requires explicit language choice; the server does not silently invent one.

## OAuth and cookies

Google and Apple have deliberately different login mechanics because their platforms require them. Keep PKCE, state, nonce, form posting and cookie `SameSite` behavior aligned with the provider rather than forcing one shape on both.

A sealed session is bearer authority for its bounded lifetime. There is no refresh token in the browser; sign-out removes the cookie but cannot retroactively invalidate a copy. Callback URLs derive from the public dashboard origin so staging, production and local development cannot be confused silently.

## Edge and provider constraints

Cloudflare Pages Functions are not a general Node server. Redirects stay manual, key discovery is cached briefly rather than per request, and token refresh is cooled down so one failing provider cannot be hammered by every open tab. Validate all bindings at startup; a missing dashboard service token or mismatched engine secret is a deployment failure, not a runtime surprise.

Rate-limit responses pass through enough information for the user interface to wait instead of retrying immediately.

## Manual smoke judgment

Automated lanes prove the contracts. Before changing the sign-in or owner-refresh boundary, still run one real-provider smoke path: sign in, create or open a Space, refresh media access, revoke it, and sign out. Watch for cookie attributes and provider redirects in the browser; contract tests cannot prove that a provider changed its interpretation of a flow.

Pages request failures carry a request identifier through the response and the telemetry row so a user report can be tied to one edge invocation.
