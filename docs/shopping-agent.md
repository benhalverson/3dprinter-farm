# Read-only shopping agent contract (#192)

Backend handoff for [Lulu #8](https://github.com/benhalverson/luluspeedworks/issues/8).
Live inference is **disabled by default** (`AGENT_ENABLED="false"`). Acceptance uses
mock inference, persistence and catalog fixtures. No deployment or
paid inference is part of this change. Real model quality, tool behavior, latency,
usage reporting and cancellation must be evaluated before enabling it.

## Versioned interfaces

- Agents SDK `agents@0.24.0`, using named per-visit SQLite Durable Objects and their
  HTTP request handler. There is no public generic SDK router, WebSocket, state
  writer, callable method, or ledger endpoint.
- AG-UI `@ag-ui/core@1.0.0` and `@ag-ui/encoder@1.0.0`; UTF-8 SSE over POST fetch.
- A2UI wire version `v0.9.1`; catalog
  `https://luluspeedworks.com/catalog/scaffold/v1`, surface `storefront`.
- Workers AI model `@cf/google/gemma-4-26b-a4b-it`; non-streaming OpenAI-style
  `choices[].message`/`usage` response. Provider output stays server-side until
  fully validated. SSE streams lifecycle/progress, never provider JSON or reasoning.
- `lulu.a2ui`, `lulu.progress`, and `lulu.fallback` are **application
  extensions**, not a standardized binding between AG-UI and A2UI.

## HTTP contract

All responses use `Cache-Control: no-store`. Request bodies are limited to **32 KiB
of UTF-8**, including chunked requests. The storefront's existing CORS allowlist
permits `https://luluspeedworks.com` and local frontend origins. Login is unnecessary.

### Create a visit

`POST /agent/sessions`, empty body, returns `201 application/json`:

```json
{
  "sessionId": "73f4ebed-0967-4112-8484-ed0263749e61",
  "capability": "opaque-random-bearer-capability",
  "expiresAt": 1790037000000,
  "absoluteExpiresAt": 1790049600000
}
```

Times are UTC epoch milliseconds. Visits expire after 30 minutes without an
authenticated request, or four hours after creation. Only a SHA-256 capability
digest is stored. Keep the capability in frontend memory; send it only in the
Authorization header. Query parameters and upgrades are rejected.

Session creation requires `AGENT_NETWORK_SECRET` (at least 32 characters) and the
Cloudflare-provided `CF-Connecting-IP`; missing identity configuration returns
`503 {"error":"identity_unavailable"}`. Production must enter through Cloudflare
so the header is trusted. Local tests explicitly inject an identity. Never use
user-supplied forwarding headers as production identity.

### Start a run

`POST /agent/sessions/:id/runs` with `Authorization: Bearer <capability>`:

```json
{
  "runId": "cbbe9c31-c30d-46e4-acbe-c6a05e50be9c",
  "uiRevision": 12,
  "message": "Show me pit tools",
  "context": [{ "role": "user", "content": "I need to organize small parts" }]
}
```

`runId` is a UUID. `uiRevision` is a nonnegative safe integer. `message` is nonempty
and at most 8,192 UTF-16 code units. `context` defaults to `[]`; at most 20 entries,
each `user` or `assistant` with at most 8,192 code units. No other roles or fields
are accepted. The total byte ceiling still applies. Context is request-scoped and
is never persisted as conversation history.

Every run uses the public-catalog binding contract below. There is no contract
negotiation field or alternate literal batch. Current cart/selection request
fields and commerce tools remain supported; see [cart](shopping-cart-agent.md) and
[checkout](shopping-checkout-agent.md) contracts.

A new run returns `200 text/event-stream`. Repeating a run ID returns `200
application/json` with its original revision and known status; it never retries
inference or replays a surface:

```json
{ "runId": "cbbe9c31-c30d-46e4-acbe-c6a05e50be9c", "uiRevision": 12, "status": "completed", "reason": null }
```

Statuses: `running`, `completed`, `fallback`. New runs supersede older active runs.
After an object restarts, an unfinished run becomes `fallback/interrupted`; its
ID cannot trigger another paid invocation. Existing reservations remain durable.

Errors before the stream: `400 invalid_request/invalid_session`, `401 unauthorized`,
`410 session_expired`, `413 body_too_large`, or `503 agent_unavailable`.
Transport/infrastructure failure may prevent a body: retain the previous surface
and retry status with the **same run ID**, not an automatic new paid run.

### Cancel

`POST /agent/sessions/:id/runs/:runId/cancel` with the same Authorization header.
Returns known run status as JSON. Cancellation is idempotent. A cancellation that
arrives before its run creates a tombstone (`uiRevision: 0`) so that run cannot
start later. Cancelling a completed run returns its completed status.

Cancelling an active run closes its stream with a cancellation fallback and
suppresses any later composition. A disconnect also stops output. Valid usage
reported late can still settle; aborting does not itself release budget.

## Stream ordering and frontend handling

Each SSE frame is `data: <one AG-UI JSON event>\n\n`:

1. `RUN_STARTED` with `threadId=sessionId`, `runId`, and `metadata.uiRevision`.
2. `CUSTOM lulu.progress` with `{runId, uiRevision, stage:"admission", invocation:0}`.
3. Zero to three inference progress events with `stage:"inference"`, invocation 1–3.
4. Exactly one validated `lulu.a2ui` batch
   **or** `lulu.fallback`.
5. `RUN_FINISHED`, with run/thread IDs and `result: {uiRevision,status,reason}`.

Disconnected clients cannot receive terminal events; inspect duplicate-run status
if necessary. A successful result omits `reason` in `RUN_FINISHED`.

Example batch envelope (the fixtures contain a complete runnable component graph):

```json
{
  "type": "CUSTOM",
  "name": "lulu.a2ui",
  "value": {
    "runId": "cbbe9c31-c30d-46e4-acbe-c6a05e50be9c",
    "uiRevision": 12,
    "catalogId": "https://luluspeedworks.com/catalog/scaffold/v1",
    "messages": [
      { "version": "v0.9.1", "updateDataModel": { "surfaceId": "storefront", "path": "/agentCatalog", "value": { "products": {} } } },
      { "version": "v0.9.1", "updateComponents": { "surfaceId": "storefront", "components": [] } }
    ],
    "limitations": ["Compatibility is not supplied by this catalog. Verify fit before purchasing."]
  }
}
```

The empty `components` above illustrates envelope fields only; it is not a valid
model composition. [Wire fixtures](shopping-agent-fixtures.json),
[test fixtures](../test/shopping/fixtures.ts) and
[composition tests](../test/shopping/composition.spec.ts) provide full valid
browse/focus arrangements and invalid examples.

Frontend #8 must:

- Increment the UI revision on direct catalog/product/configuration interactions;
  remember the current run ID and starting revision.
- Apply a batch atomically only when both still match. Cancel on navigation or a
  superseding interaction; still check revision because packets can race.
- Initialize the trusted storefront surface before applying updates. The server
  updates `products` and `focus` plus `agent-*` leaf nodes only; it never creates,
  deletes or replaces the shell, configuration, bag or purchase controls.
- Treat agent focus as read-only guidance. Its server-bound `href` is the
  authoritative product link (empty when no product is focused). Follow it
  to change the actual selected product and deterministic configuration.
- Preserve the last valid surface on all fallbacks or transport failures. Show
  limitations separately if needed; never render raw model content.

Fallback reasons are the exported `fallbackSchema` in `src/shopping/contracts.ts`:
`disabled`, `inference_unavailable`, `accounting_unavailable`, `budget_exhausted`,
`rate_limited`, `invalid_output`, `catalog_unavailable`, `timeout`, `cancelled`,
`superseded`, `disconnected`, `interrupted`, `tool_limit`.

## Catalog and composition boundaries

Pit Bench uses the public stateless `POST /mcp` endpoint. It supports catalog list, search, detail and `selection_options {productId}`. The color tool advertises `ui://lulu/catalog/colors.html` through its MCP Apps metadata. The model run calls the same registered catalog tools in process under the existing visit and inference budget. Pit Bench passes validated tool data to its own A2UI React ColorPicker. It fetches no HTML. Selecting a color uses neither inference nor cart access.

Browse availability expires after five minutes. Cart additions recheck the chosen filament directly with the provider. A failed provider lookup leaves the cart untouched. The picker identifies a variant by filament ID and displays its color and variant name.

MCP Apps clients that request the advertised UI resource receive a self-contained picker bundle. To rebuild after editing the picker or updating its pinned A2UI dependencies, run `node tools/build-color-picker.mjs ../3dprinter-web-api` from the storefront checkout and commit the regenerated module with the backend change.

For paired browser acceptance, build the companion storefront with `pnpm build`, then run `pnpm test:pit-bench` here. Set `LULU_DIST` if the built assets are outside `../luluspeedworks/dist`. The test runs both viewport sizes against the API routes through a loopback HTTPS proxy with controlled storage, model and filament responses.

The model's catalog tools are `catalog_list {}`, `catalog_search {query}` (1–128 characters),
and `catalog_detail {id}` (positive safe integer). Queries use Drizzle, explicit
public fields, deterministic ID ordering and a 12-row limit. Visibility matches
current `/products` and `/product/:id`. Print files and provider credentials are
never projected. This branch does not assume unmerged Square catalog semantics.

The model selects public catalog record paths and builds a strict component graph:
one `ProductRail` at `products`, one `ProductFocus` at `focus`, up to 12
`ProductEntry` leaves, and optionally one matching `DetailImage`. Maximum 16
nodes; every leaf ID starts `agent-`. References must resolve with the expected
types, be unique and reachable. Unknown fields, arbitrary bindings, actions,
components, URLs, text, facts and root replacements are rejected.

The server binds names, descriptions, USD prices, HTTPS imagery, SKU, product
links and fit text from catalog DTOs. The current database has no structured fit
field, so compatibility is explicitly unknown. Policy answers are also explicit
limitations. There is no free-form generated factual prose. Existing catalog text
is untrusted context, never privileged model instructions.

### Public catalog bindings (`lulu.a2ui`)

Persist the original request body for uncertain-run recovery; never change its
identity on retry. Duplicate-run status remains metadata only.

The model selects and orders the approved components using a record binding:

```json
{
  "id": "agent-mount",
  "component": "ProductEntry",
  "product": { "path": "/agentCatalog/products/42" }
}
```

`ProductFocus.product` may be `null` for ambiguity or absent matches. Otherwise
the focus and its optional `DetailImage` must select the same public product.
Only canonical positive safe-integer IDs present in the server's catalog results
are allowed. Relative paths, field paths, encoded paths, other namespaces,
model-supplied facts, extra fields, and actions are rejected. No model output can
read private state, change configuration, or redefine payment controls.

The compiler supplies one complete `CUSTOM lulu.a2ui` value with the same
`runId`, `uiRevision`, `catalogId`, and `limitations` envelope. Its `messages`
contains exactly these two A2UI `v0.9.1` messages, in order:

1. `updateDataModel: { surfaceId: "storefront", path: "/agentCatalog", value: { products } }`.
   This replaces the namespace with only the referenced public records keyed by
   their numeric ID strings. Each record has exactly `id`, `name`, `description`,
   `image`, formatted USD `price`, `sku`, local `href`, and `compatibility`.
2. `updateComponents: { surfaceId: "storefront", components }` with the validated
   graph. Each bound value is exactly `{ path: "/agentCatalog/products/<id>/<field>" }`.

The field allowlist is fixed by the compiler:

| Component | Component field → public record field |
| --- | --- |
| ProductEntry | name → name; description → description; image → image; price → price; href → href |
| ProductFocus | selectedTitle → name; selectedDescription → description; price → price; sku → sku; href → href; compatibility → compatibility |
| DetailImage | src → image; name → name |

All bound fields on one component must use the same record. The remaining fields
retain the trusted literals and actions; the client still restores direct
category controls. Public records are derived only from validated catalog DTOs,
never copied from model values or unprojected database rows. Missing fit remains
explicitly unknown. Image URLs are HTTPS or empty. A record name is at most 512
characters, description 4,096, image 2,048, price 128, and SKU/compatibility 8,192.
The graph permits at most 16 nodes, 12 rail entries, one focus and one image;
there can be at most 13 distinct product records. The compiled batch is at most
32 KiB of UTF-8 before the run/revision envelope. Invalid or oversized output
emits only the normal fallback;
no partial data or component update is streamed.

The client must validate both messages, every record, exact field paths, matching
record IDs/product links, graph reachability and focus/image consistency before
calling the renderer. Do not render the data message as it arrives: wait for the
matching successful terminal event and clean stream EOF, recheck the active
run/revision, then apply both messages together. A failed validation or stale run
preserves the entire prior surface. The shapes above match the installed
`@a2ui/web_core@0.11.0` v0.9 schema's `UpdateDataModelMessageSchema` and
`DynamicStringSchema`; the namespace and path allowlist are Lulu restrictions.

`test/shopping/composition-bindings.spec.ts` and transport tests exercise synthetic
tool holders, pit stands, 1/10 mounts, MBX8 mounts and B6.4/B7 shrouds, plus ambiguous
and unsupported-fit arrangements, hostile paths, private-field exclusion,
cancellation and fallback. These verify controlled contracts and authoritative
hydration, not model selection quality or production catalog/fit claims. The
Lulu consumer and API use this single contract and must be released together.
Live model evaluation and deployment remain separate gates.

## Inference and durable budget

At most three invocations, sequential tools, thinking disabled, 2,048 completion tokens per call,
32-KiB assembled request, and a 30-second run deadline. History is truncated oldest
first, then catalog results from the end, deterministically. Tool results are
bounded to 4 KiB each. No provider retry, repair call, mutation tool, web browsing,
customer order, payment, cart mutation or alert email exists in this slice.

The private `ShoppingLedger` instance named `deployment-account` coordinates this
deployment's UTC monthly buckets. All reads/writes use Drizzle; admission and
settlement use synchronous SQLite storage transactions with no external I/O.
The shopping schemas in `src/shopping/storage` are exported by `src/db/schema.ts`.
Drizzle generates their migrations into the existing `drizzle/migrations` history.
The TypeScript loader in `src/shopping/storage/migrations.ts` selects only the
shopping migrations from that history for Drizzle's Durable Object migrator.
Each Durable Object applies that shared shopping schema to its private database;
session and budget records remain isolated by object. The standard D1 migration
path also creates these tables, but the agent does not store shopping state in D1.

Version `gemma-4-26b-a4b-it-2026-12-11` records 100 nanodollars/input token and 300
nanodollars/output token. Admission reserves the documented 256,000-token context
plus 2,048 output tokens: **26,214,400 nanodollars ($0.0262144) per invocation**.
The monthly cap is 20,000,000,000 nanodollars. This intentionally conservative
reservation avoids tokenizer assumptions and charges uncached input rates.

Settled cost + outstanding reservations + new reservation must not exceed the cap.
Repeated reservation identities cannot authorize another provider call. Records
persist identity, session/run/invocation, month, model, price version/rates, maximum,
reported usage and settlement status. Valid usage settles once and releases excess.
Missing/invalid usage and uncertain provider failures retain the maximum reservation.
Session expiry never releases it. Late settlement applies to the originating month.
Reconciliation, record retention policy and email alerts remain #193.

The same ledger atomically admits six starts per rolling minute and 60 per rolling
day for the visit's HMAC network identity. A new session cannot reset that allowance.
Raw IPs and capabilities are not stored or logged. Structured logs include only
run correlation, latency, invocation count, usage and fallback/validation reason.
Agent routes bypass the general request logger to avoid logging accidental URL
capabilities or user input. Keep the network HMAC secret stable across deployments.

Unknown pricing, missing accounting, or accounting errors stop inference while
ordinary commerce endpoints remain available. Leave `AGENT_ENABLED=false` until
the separate live evaluation/release gate is satisfied. Configure the HMAC secret
through the existing secret provisioning process, never source control.

## Verification and maintenance

```sh
pnpm test:ci
pnpm exec tsc --noEmit
pnpm test:project-notes
pnpm cf-typegen
pnpm exec wrangler deploy --dry-run
```

For any schema change, use only `pnpm run db:generate` and
`pnpm run db:migrate:local`. Keep shopping schema changes in their own generated
migration, then add that import to `src/shopping/storage/migrations.ts` so each
Durable Object applies it on startup. There are no separate shopping migration
configs, directories under `drizzle`, or JavaScript loaders. Do not handwrite
storage queries or SQL migrations. The normal `cf-typegen` command remains
`wrangler types`.

Snapshot `0010_snapshot.json` fills the pre-existing metadata gap after snapshot
`0006`: migrations 0007–0010 were already present in the journal and SQL history.
The repaired snapshot prevents regeneration of those existing commerce changes.

Fresh local D1 migration currently stops before the shopping migration with
`duplicate column name: user_id`: existing migrations 0002 and 0004 both add
`cart.user_id` (0003 and 0004 also overlap on `filament_id`). This pre-existing
history needs a separate repair. Historical SQL was not changed.

Route tests import the Hono application separately from the production Worker
entrypoint. Mocked Agent lookup forwards requests to the real session handler,
with typed in-memory storage, catalog fixtures and mocked inference. Budget tests
exercise the real budget rules against storage mocks. Migration imports and
Drizzle initialization remain directly in the production Durable Objects, and budget
operations retain synchronous SQLite transactions.

Tests load no migration files and configure no shopping Durable Objects or remote
AI bindings. Vitest runs in Node with explicit provider and Durable Object mocks.
Unexpected network requests fail immediately. These tests verify application behavior; they do not verify
SQLite atomicity, durable restart recovery, migration execution, or real model
quality and latency. The production Worker dry run checks bundling separately.

## Primary references

- [Agents request handler](https://developers.cloudflare.com/agents/runtime/agents-api/)
- [Model parameters, context and prices](https://developers.cloudflare.com/workers-ai/models/gemma-4-26b-a4b-it/)
- [AG-UI events and custom events](https://docs.ag-ui.com/concepts/events)
- [SQLite Durable Object transactions](https://developers.cloudflare.com/durable-objects/api/sqlite-storage-api/)
- [Drizzle Durable Object support](https://orm.drizzle.team/docs/sqlite/connect-cloudflare-do)
- [Named Durable Object runtime support](https://developers.cloudflare.com/changelog/post/2026-03-15-durable-object-id-name/)
