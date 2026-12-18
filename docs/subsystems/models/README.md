# Models subsystem

## Status

Harness supports OpenAI Responses and chat/completions through API keys,
ChatGPT/Codex OAuth, Anthropic Messages through API keys, OpenCode Go through an
API key across all three gateway transports, Gemini Interactions and Mistral
API/Vibe through API keys, config-defined
OpenAI/Anthropic-compatible endpoints, and a deterministic demo provider. Adapters
expose one streaming `ModelProvider` contract. Shared transports own native
serialization, streaming, payload fidelity and error normalization; concrete
connections own catalogs, capabilities and generation policy.

All built-in API/OAuth and compatible providers support named connections with
isolated credentials. LiteLLM connections discover catalogs at server boot and
reuse the existing adapters.

Every model-backed operation passes through the same model-middleware boundary:
ordinary agent steps, compaction, subagents, model-backed auto-approval, and
first-message conversation naming.

## Provider contract

A provider declares:

- Its registry id and selectable `ModelInfo` catalog.
- Model metadata used to choose editing operations and supported tool input encodings.
- Configuration validation and optional immutable, safe provider-owned request options.
- A cancellable stream from `ModelRequest` to provider-neutral events.

`ModelProvider.stream(request, signal, context)` receives a required
`ModelCallContext` containing the calling `conversationId` and its `rootConversationId`. Core creates it at
the one middleware/provider boundary for agent steps and auxiliary invocations.
Retries retain that context, resume retains the durable ID, and each subagent
uses its own conversation ID. Request identity is outside prompt content and
credential state. Connections map it to their native headers. Shared SDK
transports accept a connection-owned `requestHeaders(context)` callback and pass
its result as per-call request options, without mutating shared client defaults.

`ModelCallContext.captureRequest` optionally records the serialized native body
after adapter formatting and before transport. OpenAI chat and Responses adapters
implement it. Core keeps the logical call context stable while async-local scope
links each provider attempt and emitted event to its own captured request, including
buffered middleware and concurrent retries. Evidence is stored separately in
plugin state, without adding context builds or prompt content. A displayed
transcript is not the native input; unsupported adapters and synthetic events
have explicitly unavailable native linkage. See the
[feedback integration](../feedback/README.md).

`ModelConfig` is one atomic `{provider, model, preset?}` selection. A model
identity change never carries a preset, even when the destination exposes the
same preset token; preset selection is a separate, current-model operation.
Configuration merging applies this replacement rule recursively to top-level,
profile, and plugin-owned model selections.

`ModelInfo.contextWindow` and `ModelInfo.maxOutputTokens` describe the hard
capacity of one provider/model pair. The engine bounds its output reservation
by the global `outputTokenCeiling` when the transport can send an output cap.
If the advertised output maximum is missing, the ceiling is also the budget estimate.
`ModelRequest.maxOutputTokens` is the separate per-invocation cap. An adapter
can lower it to honor a smaller configured request default. Codex rejects
`max_output_tokens`, so it retains the advertised output maximum for capacity math.

`maxInputTokens` preserves an independently advertised hard input limit without
claiming a combined context window. `reasoning` carries explicit support,
adaptive/legacy/always-on thinking flags and advertised effort levels/defaults;
absence means unknown and an explicit false remains false. These informational
fields do not invent request controls or presets. Proactive compaction reserves
output only from a shared context window, never from an independent input bound.
An explicit compaction threshold remains usable when capacity metadata is incomplete.

Catalogs are explicit and may apply complete per-model capacity overrides where
the same model differs by backend. Pricing lives beside the catalog entry so
usage rows can calculate cost at completion.

## Editing metadata and manual model configuration

All eleven connection types accept shared metadata at `config.models.<id>`, adding
new IDs and overriding existing entries. The shared protocol schema owns labels,
image support, capacities, reasoning metadata, custom input, and editing preference.
Provider-specific generation settings remain in their owning schemas. Direct
OpenAI/Codex `presets` is an array of provider effort names, with `defaultPreset`;
Anthropic has its supported effort array/default and native `thinking` object
(adaptive, disabled, or enabled with a token budget). OpenCode Go exposes existing
native preset entries (`value`, optional `label`, and an effort, thinking, or
thinking-budget `control`) with `defaultPreset`; controls must match its transport.
Mistral accepts `temperature` and explicitly configured `reasoning.effortLevels`
as native effort presets (`off` maps to `none`); explicit reasoning disabled clears
them. Gemini introduces no generation knobs. Custom providers/LiteLLM preserve
their existing preset maps. Clearing/replacing presets removes an inherited
default if absent from the new choices; an explicitly invalid default still fails.
Omitted fields inherit catalog values; explicit false values are retained. Unknown
limits remain unknown. Merged hard output limits cannot exceed a known context.
OpenCode Go additions require a transport when no catalog entry supplies one.

`customToolInput` is `{supported: boolean, grammars: ("lark" | "regex")[]}`.
Grammars require supported custom input. `preferredEditTool` is `patch` or `replace`;
it does not establish raw-text support. Unknown compatible endpoints use JSON and
replacement; known direct OpenAI models use raw text/Lark/regex and patches, known
Codex models use Lark and patches. Go's known GPT entries use plaintext with
Lark/regex on Responses and prefer patches; other entries use JSON, including
Muse Spark. Explicit model overrides still win, and Chat/Messages remain JSON-only.
These Go GPT defaults are user-requested, not claims discovered from its catalog. JSON-only adapters reject enabled custom input configuration.

Codex uses a maintained built-in roster; authenticated startup makes no catalog
request. The October 18 restoration removes discovery introduced by the metadata
refactor: its use of the Harness version as Codex's `client_version` returned an
empty roster for a connected account. See the
[correction and live evidence](../../plans/models/2026-10-18-codex-builtin-catalog.md).
Known models retain Codex-specific image support, patch/Lark inputs and reasoning
choices. `config.models.<id>` adds a model or overrides existing metadata and effort
settings through the same shared provider configuration. A manually added model
has no invented limits, pricing or effort default; custom-input support defaults
to JSON and editing to replacement unless explicitly configured. Effort names are
extensible provider tokens. No local Codex installation, upstream version pin,
catalog cache or model-discovery configuration is required.

Provider schemas still own transport compatibility. Existing discovery in Gemini,
Mistral/Vibe, Go, and LiteLLM continues unchanged for unrelated metadata. LiteLLM's
version-one Harness annotation also accepts the new shared fields; generic
`supports_tool_calling` or `structured_output` never implies raw input or grammar
support. Removed `fileTools` configuration is rejected by strict schemas rather
than silently changing its meaning.

Model switching uses normal turn-local tool resolution. Each custom tool declares
its JSON field and one parser; the endpoint capabilities select its advertised
encoding and optional grammar. Calls already accepted use their original tool set.
Stored history is never rewritten. Native request mapping preserves structured
historical calls when a tool is now offered as custom, and existing unsupported
raw-call textual fallbacks remain available after switches.

## Request and stream normalization

Canonical requests carry ordered items with optional opaque replay payloads,
tools, tool choice, advisory output
limit, model configuration and safe provider options. Providers translate canonical items into their
native message/call/result representations and translate streamed output back
into:

- Text and reasoning deltas for live display.
- Explicit finalized assistant messages, reasoning and local tool-call items,
  with provider payloads where required.
- Display-only `provider_output` text hints for native search.
- One terminal `completed` event containing normalized usage or explicit `null`
  when a compatible backend completed without reporting accounting.

The engine rejects further events after completion and retains the first terminal
accounting. A provider can mark `inputTokensAreContext: false` when reported billing
input is not a single-prompt measurement. Hosted-search adapters do this after
search occurs. Spend totals remain intact; context checkpoints become unknown and
capacity uses the existing local estimate.

A failed or interrupted attempt records unknown accounting unless the provider
reported usage before its terminal error. Cancellation aborts the provider stream
and is normalized by the engine into an aborted turn.
Provider payloads remain opaque to the kernel and are replayed only when their
provider, model, type, and version match.

Deltas are ephemeral previews, never database writes. A finalized block replaces
its preview once; graceful interruption may persist partial readable content
without native metadata. A hard crash can lose an unfinalized preview. Assistant
`phase` preserves any reported string, null, or absence and never drives the loop.
Readable reasoning or summaries are separate items; opaque-only reasoning can
have empty canonical content. Model selection changes apply at the next turn.
Responses streams the current output item immediately and buffers events for later output indices until earlier items finish. This keeps a single visible preview even when reasoning and answer deltas overlap on the wire.

Responses stores the finalized native assistant message or reasoning item. The transcript prefers nonempty native reasoning text, then the summary. A matching Responses request replays reasoning with native plaintext or ciphertext in its original position. Summary-only items stay visible in history. Legacy encrypted sidecars still decode on read.
Foreign reasoning is omitted, ordinary assistant text remains, and historical
raw-string local calls use plain text where the target API requires object inputs.

## Native web search

The direct `openai-api`, `openai-codex`, `anthropic-api`, and `gemini-api`
connection schemas own `webSearch: boolean` (default true).
Explicit false values remain opt-outs. Application provider status exposes the
configured choice independently of credential availability. Desktop Settings → Providers
edits it per connection; an explicit server restart rebuilds running providers.
Compatible providers and gateways retain their existing search behavior.
The adapter's safe immutable options travel on `ModelRequest.providerOptions`
and the existing context-build trace. Tool declarations follow provider settings
independently of `toolChoice`, which adapters forward to the native API.
Automatic compaction retains its existing local-tool continuation.

Search runs inside one provider invocation. Hints carry no provider payload and
are excluded before all model/context builds and compaction. Only local tool
calls drive Harness execution. There are no hosted-search continuation flags,
tokens, remote history IDs or search-resumption loops. Gemini incomplete statuses
and Anthropic `pause_turn` use the ordinary terminal-error/accounting path.

Gemini and Anthropic require finalized native search history on later requests.
Their adapters retain it as opaque metadata on corresponding ordinary finalized
items, independently of the hint. Gemini native steps and Anthropic content blocks
preserve signatures/encrypted results and original text/annotations without
changing displayed Markdown. No payload includes later canonical messages or
local calls outside its selected item. Anthropic finalizes the search portion at
`message_stop` so paused state cannot leak into later history. Search call/result
pairs are correlated across the finalized response and selected assistant history,
preserving intervening readable output. Unanswered searches and unmatched entries
in a rewound prefix are excluded from requests. Local calls ending in `tool_use`
follow the existing local-tool loop without restoring pending server work.

Gemini uses direct-model stateless calls with `store: false`, bounded boot catalog
discovery and no automatic retries. Separate input/output limits do not invent
a context window. Gemini returns finalized outputs. Unsupported non-text outputs
fail explicitly while retaining reported accounting. Models are
instructed to cite Markdown links; no native
citation converter or Search Suggestions UI is added. Provider-reported billing
data stays opaque; additional unpriced search fees mark cost as incomplete.

## OpenAI family

`@harness/openai-core` owns stateless Responses and chat/completions mapping,
encrypted reasoning round-trip, function/custom tool translation, stream
normalization and context-overflow normalization. Neutral
`OpenAIResponsesTransport` and `OpenAIChatTransport` carry no vendor catalog or
reasoning defaults. The concrete `OpenAIResponsesProvider` owns direct
OpenAI/Codex catalog and generation policy. `@harness/openai-api`
supplies API-key credentials. `@harness/openai-codex` supplies OAuth
refresh/session persistence, the Codex endpoint and headers, backend error
surfacing, per-model limit differences, and unsupported-request-field handling.

[GPT-6.3 Astra](https://developers.openai.com/api/docs/models/gpt-6.3-astra)
is available as `gpt-6.3-astra` in both OpenAI API and Codex. The API has a
1,050,000-token window with independent limits of 922,000 input and 128,000
output tokens. The input limit still applies when output is capped lower.
Its standard text rates match GPT-6.2 Astra, including the long-context tier.
The [Codex CLI 0.179.0 catalog](https://github.com/openai/codex/blob/rust-v0.179.0/codex-rs/models-manager/models.json)
advertises a 272,000-token default working window and an optional maximum of
872,000. Harness uses the default for compaction and the maximum for input.
Both providers expose fixed efforts from
`low` through `max`, defaulting to `low` on Codex and `medium` on the API.
Persistent reasoning and Codex orchestration are outside this preset axis.

The November 21 catalog refresh adds GPT-6.2 Sol/Astra and GPT-6.1 Terra to the
existing GPT-6 and GPT-5.6 entries in both OpenAI API and Codex. The API additionally exposes
GPT-5.5, GPT-5.4/Mini, GPT-5.2, GPT-5.3-Codex and GPT-5.1. Retired
GPT-5.1-Codex is no longer offered. API capacities, reasoning efforts, and rate
cards follow the [official model catalog](https://developers.openai.com/api/docs/models/all)
and individual model pages. API effort defaults remain `medium`. Both GPT-6.2
models, GPT-6.1 Sol and GPT-6 Astra reject `none`. GPT-6.1 Terra accepts `none`.

The [Codex catalog](https://github.com/openai/codex/blob/main/codex-rs/models-manager/models.json)
lists an 872,000-token maximum for all built-in Harness Codex models. Harness
uses that as the independent input limit. Default compaction follows the working
window of 500,000 tokens for GPT-6.2 Sol and GPT-6.1 Sol/Terra and 272,000
for the remaining entries. Explicit compaction thresholds can go higher or
lower, up to 854,560 with the standard 2% input safety margin. Changing
`maxInputTokens` alone changes the safety ceiling and leaves the default
threshold in place. Codex offers
`low` through `max` in Harness. GPT-6.2 Sol/Astra, GPT-6.1 Sol/Terra, GPT-6 Astra,
and GPT-5.6 Sol default to `low`. The other entries default to `medium`. `ultra`
is Codex orchestration. The roster excludes retired GPT-5.5 and hidden internal
models. Availability depends on account and workspace access. Harness continues
to default new sign-ins to GPT-6.1 Sol.

GPT-5.6/6 cache writes are reported separately at the existing usage boundary,
keyed by the 1,800-second TTL. Rate cards include the write premium and whole-request
long-context rates above 272,000 input tokens, per
[official caching guidance](https://developers.openai.com/api/docs/guides/prompt-caching)
and [pricing](https://developers.openai.com/api/docs/pricing).

Responses are sent with `store: false`; Harness's item log and provider payloads
remain conversation truth. The OpenAI custom-tool path is used for the
Harness-owned freeform `apply_patch` dialect, not provider-executed tools.

OpenAI Responses represents the opening agent prompt as a developer message in `input[]`. Config-defined endpoints with `sendInstructionsAsSystem` use the system role instead. File notices are user messages at their recorded positions.

The chat/completions transport is the primary path for local and open backends
(vLLM, Ollama, OVMS). It is function-only (freeform custom tools throw) and
round-trips its own prior reasoning as plaintext `reasoning_content`, with a
provider/model ownership tag, folded into one native assistant message per model
generation — content, reasoning, and tool calls together — which DeepSeek's
thinking mode requires ("must be passed back to the API"). A generation that only
reasoned renders as a standalone assistant reasoning message. The opening prompt uses the system role on these compatible backends. Later context remains user-side in its original position. If a backend streams
`reasoning_content` after the finalized reasoning item, the transport fails fast
rather than silently dropping it. Config-defined providers choose the transport
explicitly: `"openai-responses-compatible"` for the
Responses shape (with the `sendInstructionsAsSystem` opt-in above) and
`"openai-completions-compatible"` for chat/completions (JSON function input). Each entry strictly scopes only what an
endpoint owns — `endpoint`, `apiKey`, and the responses-only
`sendInstructionsAsSystem` opt-in — while each served model carries its own
`preferredEditTool`, `customToolInput`, limits, optional image/reasoning metadata,
display `label`, and provider-specific `presets` under
`models.<id>`. One entry can therefore serve several models on a shared server
across different trained dialects and sampling knobs (e.g. an OVMS endpoint
running both a completion-tuned and a responses-tuned model).
Configured hard output limits cannot exceed the context window, and preset caps
cannot exceed the model's declared output capacity.
Model/preset validation runs before capability-dependent tool/context work, and
`capabilities(model)` resolves independent custom-input support and editing
preference for the selected model. Compatible transports are selected by the outer connection type;
there is no legacy provider configuration union or construction factory.

The chat backend always sends `stream_options.include_usage` (and `tool_choice`
only when a tool turn requests it), which some strict servers reject. Usage
arrives on a final `include_usage` tail chunk when the server honors it; omission
is recorded explicitly as `usage: null`, never fabricated zero tokens. `length`,
`content_filter`, malformed/unfinished calls, and unsupported finish reasons
preserve partial text and accounting but fail the logical turn before tools run.
A stream that ends without any `finish_reason` has no terminal event and records
no usage row.

## Anthropic family

`@harness/anthropic-core` owns Messages mapping, prompt-cache placement,
reasoning/thinking payload fidelity, generic function-tool rendering, model
catalogs, and stream normalization. `AnthropicMessagesTransport` carries no
Claude defaults: each connection resolves a native `AnthropicRequestConfig`,
including its final output cap, before the mapper serializes it.
`@harness/anthropic-api` supplies API-key
credentials. The Anthropic-shaped editor schema and implementation remain owned
by the Harness workspace plugin.

## OpenCode Go family

`@harness/opencode-go` supplies one API-key connection (`OPENCODE_API_KEY`)
spanning Chat Completions, Responses and Messages transports. At server startup,
its `refreshModels` hook fetches the public [Models.dev API](https://models.dev/api.json)
within the shared ten-second discovery budget. A bounded 16 MiB download is
validated once, then the supported `opencode-go` slice replaces the connection's
in-memory catalog atomically. Synchronous reads and inference never fetch metadata.
Each new process begins with a bundled October 16, 2026 snapshot; failed refreshes
retain the current snapshot and surface degraded status through existing provider
diagnostics. There is no disk cache or periodic refresh; restart to update.

The catalog preserves display names, combined context, independent input/output
limits, advertised reasoning support and efforts. Deprecated and non-tool entries
are excluded. Unknown transports and invalid rows are skipped with bounded safe
diagnostics; an entirely unusable response cannot erase a working catalog.
The bundled slice contains 28 supported models: two deprecated rows and one
Google route are excluded from 31 upstream entries. Google generateContent needs
an adapter distinct from the existing Gemini Interactions provider.

Transport policy explicitly recognizes supported SDK/endpoint combinations;
the OpenAI SDK marker selects Responses, while the OpenAI-compatible marker
selects Chat Completions, as documented by Go. Credentials always go to fixed
Go inference endpoints under `https://opencode.ai/inference/go/openai/v1` and
`https://opencode.ai/inference/go/anthropic`; fetched URLs never become credential
destinations. The adapters retain native streaming, payload fidelity, overflow
mapping, cancellation and usage normalization. Go subscription usage still records
`null` cost; discovered prices do not establish Harness billing semantics.

Every Go request sends `x-opencode-session: <conversationId>` and the Harness
product User-Agent, including compaction and model-backed approval. Missing
routing identity has no generated fallback. This follows the
[Go client requirements](https://opencode.ai/v2/docs/console/go/#where-can-i-use-it).

Advertised Chat/Responses efforts become model-scoped `reasoning_effort`/reasoning
controls. Qualified Luna models retain `medium` as the default when advertised.
MiniMax M3 retains explicit thinking off/on when its toggle is advertised;
Messages budget controls retain high/max presets capped by advertised budget,
output capacity and the established 32K ceiling. Other Messages effort/toggle
advertisements remain informational until their wire mapping is qualified.
Omitting a preset leaves other models on gateway defaults. Presets never transfer
between models; unadvertised controls fail validation.

## Mistral API and Vibe

`@harness/mistral` contributes `mistral-api` and `mistral-vibe` types. Both use
API-key auth with existing instance-scoped secrets and generate through
streaming `https://api.mistral.ai/v1/responses` with `store: false`, without a
legacy fallback or hosted web search. An old `webSearch` config key is ignored
on read so existing settings keep working. The default instances select
`MISTRAL_API_KEY` and `MISTRAL_VIBE_API_KEY` separately; additional named instances
select secure storage or an explicit environment reference. API discovery reads
`GET /v1/models`; Vibe reads `GET /v1/model-catalog?surface=vibe-code`. The Vibe
endpoint is experimental upstream, and selecting its catalog surface does not
prove subscription eligibility or change generation billing.

The shared Responses transport and SDK handle HTTP, SSE, cancellation and local
function tools. Final plaintext reasoning content is retained and replayed for
the matching connection and model; function results reference their original
call IDs. Existing records stay unchanged: canonical messages and local tool
history continue, while obsolete Conversations reasoning sidecars aren't sent
as Responses input.

Every generation sends `prompt_cache_key: <conversationId>`,
`x-affinity: <conversationId>`, and the Harness user agent.
Children retain independent routing. Instructions, tool schemas and history stay
in stable order; changing context stays at its canonical position rather than
being moved to the front of the prompt. Raw usage preserves an explicit zero or
omission of `input_tokens_details.cached_tokens`. A cache routing key is not a
hit guarantee. SDK retries are disabled; core/middleware owns logical retry
semantics.

Discovery uses the existing bounded boot lifecycle: 2 MiB responses, 5,000 rows
and expanded aliases, atomic snapshots, cancellation, safe status diagnostics,
and no polling or disk cache. Explicit catalog rows own their IDs; conflicting
aliases and duplicate IDs fail discovery. Only function-capable chat models are
discovered. Optional `config.models.<exact-id>` entries declare additional models
or override `label`, `contextWindow`, `maxOutputTokens`, and `supportsImages` for a discovered ID.
Explicit fields win without propagating to aliases; discovered temperatures and
reasoning controls remain intact. Manual-only entries assert support for the
existing text/function-tool transport and have no reasoning presets. Limits are
positive integers, and output cannot exceed context when both are known, including
after discovery merging. The combined catalog retains the 5,000-model bound and
publishes atomically. Configured entries are available before discovery and survive
its failure; the existing bootstrap reports degraded status and the original
diagnostic. Credentials are still required. Connection changes need a restart.
Unadvertised prices and unadvertised/unconfigured capacity remain unknown.
Vibe's advertised reasoning strings become model-scoped presets and pass unchanged
to `reasoning.effort`; legacy `off` maps to native `none`.
No client enum drops new advertised controls or collapses distinct efforts.
Advertised reasoning capability remains visible even without an effort list;
a boolean alone does not invent presets. The public API's `/models` schema does
not list efforts, so reasoning-enabled rows matching documented Mistral Small 4
and Medium 3.5 IDs/aliases expose `none`/`high`; Large 4 exposes
`low`/`medium`/`high`; GLM 5.3 and GLM 5.3 Flash expose `low`/`high`/`max`;
DeepSeek V4.1 Flash 1017 exposes `none`/`low`/`high`/`max`. These options come from
[Mistral's reasoning documentation](https://docs.mistral.ai/studio/conversations/reasoning),
[GLM's model card](https://huggingface.co/zai-org/GLM-5.3-Flash), and
[Cloudflare's DeepSeek hosting documentation](https://developers.cloudflare.com/workers-ai/models/deepseek-v4.1-flash-1017),
not a generic inference from the capability flag. Third-party effort levels assume
the same model supports the same controls across providers; live Mistral acceptance
is not qualified by these sources. Unknown API models retain the
flag without invented choices. Aliases retain the row's controls.
The canonical content boundary supports inline PNG/JPEG/GIF/WebP images.
Adapter capability declarations describe supported input serialization; the selected
vendor model must also support vision.

Local SDK/HTTP/SSE fixtures verify transport and fidelity. Synthetic live tests
with separate API and Vibe credentials completed tool calls and stateless
reasoning replay on both. This does not qualify all catalog models, cache-hit
rates, or subscription billing.

## LiteLLM connections and boot discovery

`@harness/litellm` contributes a configurable provider type. Each named instance
uses its own virtual key and catalog, including when URLs are identical. It
discovers exact public aliases from `/v1/models`, optionally enriches them from
`/model/info`, and atomically replaces its in-memory snapshot. Missing metadata
keeps the index usable with a neutral Chat Completions profile. Failed mandatory
discovery retains configured models (or the prior snapshot), with explicit status.

Transport selection is explicit model configuration, consistent validated
`model_info.harness` metadata, then `defaultTransport` (Chat Completions). Vendor
names and aliases never infer transport. Configured entries override exact public
IDs and may add hidden aliases. Unsupported/mixed deployment mode or tool claims
exclude discovered aliases unless the model is explicitly qualified with
`codingCompatible: true`; adding a label alone is insufficient.
Unknown capacities and gateway prices remain unknown; upstream price estimates
are not copied into gateway billing. `max_output_tokens` metadata supplies only
a hard output bound and `max_input_tokens` supplies a separate hard input bound.
LiteLLM's legacy `max_tokens` ambiguously means input or output and is not used as
context. Explicit reasoning/thinking metadata and effort levels/defaults are
normalized only when deployment rows agree. Separate input/output limits never
invent a context window.

The version-one Harness annotation accepts the same fields as a local model
profile, plus `version: 1`: transport, label, editing preference, custom-input support, capacities,
advisory request cap, sampling/thinking/effort controls, presets, default preset,
and an explicit USD-per-million-token rate card. All deployment rows for an alias
must agree on each annotation field. Invalid/conflicting metadata is diagnostic;
configured fields take precedence. Patch editing works through a JSON wrapper
on function-only transports; enabled custom-input support requires an adapter that
implements raw-text calls. Unknown models use JSON and replacement editing;
reasoning support alone never invents effort presets.

When explicit presets are absent, agreed effort levels generate ordinary presets
with the same names and request effort values. An agreed supported default effort
sets the default preset. Exact `reasoning_effort_levels`, including an empty list,
take precedence over legacy flags. Otherwise each deployment's per-level flags
derive a set, which must agree across the alias. Legacy medium/high are implicit;
minimal/low are omitted when explicitly false; xhigh/max and off require explicit
true flags. Off is conservative rather than inferred from provider/model names.
Missing metadata does not produce a generic effort ladder. Configured or annotated
presets, including an empty map, override generated presets. Messages does not
generate none/minimal effort presets because its existing effort contract does
not accept them; explicit thinking configuration remains unchanged.

Adapters reuse OpenAI/Anthropic implementation packages with gateway credentials.
They keep the outer instance ID and public alias in opaque payloads. Matching
saved reasoning requires its original Responses or Messages transport and a
supported payload version before any request is sent. All calls pass through the
existing model middleware once. Responses remain stateless with `store: false`;
load-balanced upstream ciphertext origins require gateway affinity.

Startup discovery has four workers and a configurable network budget (60 seconds by default). LiteLLM metadata enrichment shares that budget and can retain the discovered model IDs when it expires. Startup cancellation drains discovery
and releases the SQLite lease. Each endpoint is bounded to 2 MiB and 5,000 rows;
resolved catalogs are bounded to 5,000 models per instance and a 3 MiB aggregate
RPC budget, measured after wire projection. Model IDs are at most 512 characters. No polling, disk cache or live
refresh is enabled. `app.providers.list` and settings expose safe boot status,
registration, credential source/presence, labels, counts and diagnostics.

## Conversation routing

Both shared OpenAI transports default `prompt_cache_key` to the durable conversation
ID before capturing and sending each native request. This covers native API,
compatible endpoints, Go, and LiteLLM Chat/Responses calls, including
auxiliary calls. Keys remain stable across turns/resume; child conversations use
their own IDs. They are routing/accounting hints, not authentication or guarantees
of cache hits. Strict compatible backends must accept this standard OpenAI field.

Caching follows transport defaults. Anthropic Messages requests enable
automatic caching with top-level `cache_control: { type: "ephemeral" }`.
Use Messages for Claude on gateways such as OpenRouter. Responses and Chat
Completions rely on implicit caching.

Codex subscription requests send the root conversation ID in `prompt_cache_key` and `session-id`
(ChatGPT cache affinity) and the current conversation ID in `thread-id`.
Nested subagents share their root's session and each has its own thread.

Compatible connection `config.sessionIdHeader` optionally names the HTTP header
that receives the same conversation ID (for example `x-session-id` for OpenRouter).
Header names are validated and normalized; authentication/framing headers are
rejected. No template interpolation or global SDK-header mutation is involved.
All compatible transports use this setting. Go uses the shared session-header
helper with `x-opencode-session`, Mistral with `x-affinity`, and LiteLLM with
`x-litellm-session-id` on all three transports. Go's User-Agent and Mistral's
SSE Accept header remain connection-owned. LiteLLM session affinity additionally
requires gateway-side `session_affinity` configuration.

The Chat stream translator finalizes each choice once. Repeated empty terminal
choices in usage tails preserve usage without dispatching tools twice. An initial
empty/malformed tool finish, later substantive output, or conflicting finish
reason remains an error.

## Authentication and secrets

Provider plugins contribute configurable types through `providerTypes()`.
Global `providers.<id>` entries choose a type, optional display label, and the
type-owned config. The stable instance ID remains `ModelConfig.provider`; the
engine needs no extra identity field or execution path. OpenAI API, Anthropic API,
OpenCode Go, Mistral API/Vibe, and Codex OAuth support any number of named connections. Their
existing IDs are implicit default instances with the same scoped storage as
additional named connections.

Each connection owns its authentication method and provider construction. The
host scopes every secret slot to `provider-instance:<encoded ID>:<encoded slot>`
(`api-key` or `oauth`). Auth implementations receive only `ProviderSecrets` and
own local slot names, never physical store keys. Labels do not affect secret keys. API-key
sources may select `{stored: true}`, an exact `{env: "VARIABLE"}` reference, or
explicit environment precedence over storage via both fields. An environment-only
connection cannot accept or delete stored credentials. Named sign-in does not
change the global model selection; credential changes require restart. Codex
accounts have independent token records, caches and coalesced refreshes; logout
drains any rotation before deleting its session. Interactive login also excludes
new refresh admissions until the new account has been stored, so an old account's
rotation cannot overwrite it. Credential acquisition receives the invocation
signal. Cancelling one refresh waiter leaves other waiters running; cancelling
the final waiter drains the bounded rotation and persists any returned token
before returning cancellation. An already dispatched refresh may have consumed
the old token, so generation cancellation never aborts rotation. Login/logout
replace the auth owner and may abort its rotation. Logout excludes reads and
other mutations through durable deletion.

The CLI auth registry exposes built-in provider login methods. Their API keys
come from environment variables or secure stores. Codex uses PKCE OAuth,
refreshes sessions, and persists credentials through `@harness/secrets`. Windows
uses DPAPI; other supported environments may use the OS keyring or an explicitly
selected file store. Credential backends fail explicitly rather than silently
downgrade.

Compatible provider schemas live in `@harness/custom-providers/config`, with
strict endpoint/model/preset validation before I/O. Their API keys support the
same stored/environment sources as other instances. The inline literal option
supports a keyless local endpoint. Only the global `providers` envelope is
accepted. Old development configs and physical credential keys are not migrated;
rewrite the config and sign in again.

## Errors and observability

Adapters normalize confirmed context overflow into `ContextWindowExceededError`
and classify demonstrated transient transport failures into
`TransientModelFailure` (reason `rate_limit`, `overloaded`, `server`, `timeout`,
`connection`, with an optional provider-requested `retryAfterMs` normalized from
`Retry-After`/`retry-after-ms` headers or Gemini `RetryInfo` details). Anything
an adapter does not classify is permanent by construction, including documented
billing/quota errors. Other failures preserve their SDK error and cause chain;
the CLI renders nested causes without dumping stacks or request bodies. Context
builds record exactly what each logical call saw, and usage events/rows record
provider, model, tokens, and optional cost.

SDK error identity belongs to the adapter: OpenAI/Anthropic use their exported
error classes, not constructor-name reflection. Known quota codes take
precedence over retryable status or streamed error types. OpenCode's transport
subclasses classify the original error once under gateway policy, rather than
reclassifying an inner transport's normalized failure. A small set of neutral
helpers parses wait headers and known Node transport cause codes; arbitrary
`fetch failed`/network message text is not evidence of transience.
Codex's readable `detail` projection returns an HTTP error response with status,
headers and structured quota fields intact; HTTP rejection must not be thrown
from fetch and mistaken by the SDK for a connection failure.
An SDK connection-error class is retry evidence even when its underlying cause
is unrecognized; the adapter does not guess from the cause's prose. Configured
custom endpoints reject non-HTTP(S) schemes before constructing an SDK client.

Pinned Gemini Interactions hides its connection-error classes and discards the
timeout cause. Its adapter uses exact SDK error names under the explicit
`keepNames` payload build contract, covered by a bundled SDK regression.
This is an SDK-specific constraint, not a universal error classifier.

The `model-retry` plugin (`packages/model-retry`) owns one bounded retry over the
model-middleware chain for every model call: up to `attempts` total provider
invocations (default 5; 0/1 disables) with exponential full-jitter backoff from
`backoffMs` (default 1000 ms), capped at 60 s. A provider-requested wait is a
floor; when it exceeds the cap the failure surfaces immediately instead of
parking the turn. Retries re-issue only before the first yielded event,
cancellation ends backoff promptly, and provider-SDK built-in retries stay
disabled so attempts do not multiply. Each scheduled retry publishes a transient
`model.retry` event carrying the invocation purpose; the wire forwards it only
for agent and compaction calls — title naming and auto-approval review retries
are silent, and auto-approval exhaustion reports as its deny result.
The shared client reducer clears progress on text/reasoning deltas, finalized
model output (including tool-only output), compaction output, or turn
settlement. Unrelated tool results and plugin context do not clear it.

## Accepted invariants

- Provider adapters contain no agent loop, durable conversation state, workspace
  execution, approval, or compaction policy.
- Harness canonical items always render without provider payloads; payloads add
  fidelity but never replace canonical content.
- Model-call middleware applies consistently to agentic and non-agentic calls.
- Usage rows record each logical model invocation and its provider attempt count
  (`attempts`, absent on older records). The engine owns this counter separately
  from provider events: exhaustion and cancellation retain known attempts; a
  middleware short-circuit without a provider call records zero. Unobserved token
  usage — including failed/interrupted attempts — stays unknown.
- When an invocation made multiple provider calls, aggregate usage and cost are
  lower bounds even after successful recovery: earlier calls have unobserved
  spend. Keep the successful completion's usage as its context checkpoint;
  incomplete totals do not make that known checkpoint unknown. Agent throughput
  is unavailable when its earlier-attempt accounting is missing.
- Missing provider accounting is durable `null`; it is never presented or priced
  as zero usage.
- Hard catalog capacity and advisory request output caps remain distinct.
- Native web search is the only shipped provider-owned tool; local tool execution
  remains Harness-owned.

## Source map

- `packages/protocol/src/model.ts`: model contracts and normalized events.
- `packages/openai-core`, `openai-api`, `openai-codex`: OpenAI adapters/auth.
- `packages/anthropic-core`, `anthropic-api`: Anthropic adapter/auth.
- `packages/gemini-api`: native stateless adapter, discovery and auth.
- `packages/opencode-go`: OpenCode Go provider, Models.dev discovery and bundled fallback.
- `packages/mistral`: API/Vibe auth types, bounded catalogs and native mapping.
- `packages/custom-providers`: config-defined Responses/chat/Messages providers.
- `packages/litellm`: instance configuration, discovery normalization and gateway adapters.
- `packages/auth`, `packages/secrets`: login and credential persistence.

## Verification

Adapter tests cover native request shapes, tool/result round-trip, reasoning
payloads, stream translation, usage, cancellation-facing terminal errors, model
catalogs, and transport-specific differences. Live provider tests are opt-in and
skipped without credentials.

The opt-in Docker qualification exercises official LiteLLM v1.103.2 with real
virtual-key authorization, restricted catalogs, all three native gateway routes,
two-turn tools/usage, and synthetic encrypted reasoning/signature replay. Forced
Responses origins A and B plus a shared alias prove gateway item-ID restoration
and configured affinity using `encrypted_content_affinity`. Actual vendor
cryptographic acceptance remains credential-dependent. Packaged Windows tests
exercise secure named key storage, restart discovery, visible model metadata,
generation and reopening saved unavailable selections. See [testing guidance](../../TESTING.md).

LiteLLM gateways with the Gemini schema-result `$ref`/`$defs` failure need an
upstream version containing [PR #38284](https://github.com/BerriAI/litellm/pull/38284).
Harness keeps tool output unchanged and adds no local compatibility transformation.
The GUI can add a named LiteLLM instance through the existing global provider
configuration and credential boundaries; a server restart activates discovery.

Custom model labels flow through the existing ModelInfo catalog to GUI/TUI selectors. They do not replace the model key in API requests, settings identity or pinned conversation configuration; opaque checkpoint paths can therefore have readable names.

## Image request projection

Canonical image blocks carry mediaType and base64 data, stored unchanged inside
ordinary messages and tool results. Responses and Anthropic support native image
tool results. Gemini 3 uses native multimodal function responses; older Gemini,
Chat Completions receive attributed user images after
the complete tool-result batch. These projections exist only in adapters and do
not rewrite history. Custom, Codex, LiteLLM and OpenCode wrappers reuse their
transport mapping. Opaque provider replay and text-only request shapes remain.

Wire-format evidence: [Responses function calling](https://developers.openai.com/api/docs/guides/function-calling),
[Anthropic tool results](https://platform.claude.com/docs/en/agents-and-tools/tool-use/handle-tool-calls),
[Gemini multimodal function responses](https://ai.google.dev/gemini-api/docs/function-calling#multimodal-function-responses).
Request fixtures validate serialization, not live vendor/model acceptance.

The preliminary context estimate omits base64 and reserves 4,096 tokens per image.
This is a bounded heuristic rather than a vision tokenizer; actual provider usage
and the existing context-overflow recovery remain authoritative.

### Advertised image support

`ModelInfo.supportsImages?: boolean` preserves explicit support, explicit lack of
support and unknown (absent; null on public wire). Adapter contentTypes continues
to describe serialization support. The shared core check combines these facts:
new image delivery and the final effective provider request reject unsupported
adapters or explicit model false; unknown model metadata remains permissive.

| Connection         | Source of model image metadata                                                            |
| ------------------ | ----------------------------------------------------------------------------------------- |
| Mistral API/Vibe   | Configured supportsImages, otherwise capabilities.vision including aliases                |
| OpenCode Go        | Models.dev modalities.input, including bundled snapshot                                   |
| LiteLLM            | Configured supportsImages, otherwise agreed model_info.supports_vision                    |
| Anthropic          | Documented image support in the existing three-model roster                               |
| OpenAI/Codex       | Documented image support in the existing maintained roster                                |
| Gemini             | Documented image support for discovered general models; audio-only transcription excluded |
| Custom connections | Per-model supportsImages; omitted means unknown                                           |

Maintained OpenAI/Codex and Anthropic rosters record documented image support
beside their existing presets and limits. This requires no extra capability-fetch
endpoint or cache. A model-list API missing modality fields does not erase known
facts from those rosters. Gemini's general models have documented image support;
the existing discovery filter excludes image-generation, TTS and audio-only
transcription models unsuitable for the agent loop. Arbitrary unlisted models
remain unknown unless configuration supplies a claim.

Custom Responses, Chat Completions and Anthropic per-model metadata accepts
`supportsImages: true` or `false`; omission stays unknown. Mistral and LiteLLM's
existing per-model metadata also accept the field, with explicit configuration
overriding discovered metadata. LiteLLM merges it through the existing model
profile rather than carrying a parallel capability record. Example model entry:

```json
{ "supportsImages": false }
```

Sources: [OpenAI model catalog](https://developers.openai.com/api/docs/models),
[OpenAI image input](https://developers.openai.com/api/docs/guides/images-vision),
[Claude Opus](https://platform.claude.com/docs/en/models/opus-4-8/overview),
[Claude Sonnet](https://platform.claude.com/docs/en/models/sonnet-4-6/overview),
[Claude Haiku](https://platform.claude.com/docs/en/models/haiku-4-5/overview),
[Gemini image capabilities](https://ai.google.dev/gemini-api/docs/image-understanding#capabilities),
[Gemini Transcribe](https://ai.google.dev/gemini-api/docs/models/gemini-3.5-transcribe),
and [Models.dev modalities](https://github.com/anomalyco/models.dev#adding-model-metadata).

Switching models does not inspect history or reject the switch. If active context
still contains images, the next request fails clearly for a known text-only model,
with history intact. Selecting an image-capable or unknown model can continue.
Ordinary model-backed compaction sees images and summarizes normally; subsequent
requests start at that summary, so images before it no longer block text-only
models. No automatic compaction, image stripping, special captions or image cache
is added. The existing deterministic text fallback is unchanged.

Image replay also preserves native tool-result adjacency when historical raw
custom calls and ordinary function calls share a batch. Chat defers raw-result
user content and projected images until native results finish, including across
context entries rendered on the user side after adjacent tool results. Anthropic places native tool_result
blocks before raw/text/image content in its user batch. These are private request
projections; stored history remains unchanged.
