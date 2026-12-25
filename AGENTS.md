# Repository Agent Guide

This file provides guidance to AI coding agents working with this repository.

**Pending work:** [TODO.md](./TODO.md) tracks known pending tasks with their context and prerequisites. Check it before starting maintenance work; when you finish an item, delete it; when you discover follow-up work you aren't doing now, add it there.

## Mandatory rule: model-based decisions

**Regular expressions are strictly prohibited for making decisions about user intent or conversational behavior.** Do not use regex, keyword lists, substring matching, or equivalent lexical heuristics to decide whether a user is making a request, which action they want, whether to invoke a model/tool, or whether to create, edit, cancel, extend, or renew a task. This prohibition includes preliminary gates and fallback decision paths: a request must not be discarded before reaching the model because it lacks a particular word or phrasing.

Use an inexpensive model with the relevant conversation context and existing task state. Prefer **OpenAI Decision API** for supported classification tasks. Jev is available with an explicit classifier selection. Use **Luna** through the appropriate generation API when richer interpretation is needed. Validate structured model outputs and enforce permissions, persistence, scheduling limits, and other deterministic business constraints in code. Mechanical format parsing/validation is distinct from deciding the meaning of a user's request and must never be repurposed as an intent gate.

When touching an existing heuristic decision path, replace it with model-based interpretation and test paraphrases and multi-turn clarifications rather than adding more trigger words. Do not introduce new heuristic decision gates to save model calls.

## Project Overview

MGS Bot runs a shared conversation engine on **Bun** with pluggable chat and support providers. Telegram (**grammY**) is the default client. See [Messaging clients](docs/messaging.md) for the console and WhatsApp adapters. It features a multi-tier memory system (semantic facts, episodes, sensory buffer, relationships, monthly chapters), vector embeddings for semantic search, an emergent personality system, proactive follow-ups and check-ins, and responds naturally to text, `.txt` attachments, voice notes, audio files, photos/images, PDFs, and YouTube links. It can also generate images of its character, respond with TTS voice notes, and query public information and weather through a shared provider-independent lookup flow. A single chat provider can run the bot. Check enabled features offline with `bun run start --show-providers`.

## Commands

```bash
bun install          # Install dependencies
bun run start        # Run the configured client (default Telegram)
bun run start --channel console  # Run the text client in an isolated store
bun run dev          # Run the bot in watch mode
bun test             # Run the test suite (tests/)
bun run check:architecture # Check runtime imports and Bun pins
bun run typecheck    # TypeScript type check (tsc --noEmit)
bun run build        # Native AOT build (./mgsbot)
bun run build:aot    # Native AOT build under dist/
bun run build:linux  # Build on a Linux x64 host only
bun run benchmark:aot # Measure AOT against a disposable JIT reference
```

Headless profile/rules management (no chat setup needed):

```bash
bun run profile:init   # Write memory/bot_profile.json template
bun run profile:show   # Show current profile status
bun run profile:sync   # Apply bot_profile.json to bot config
bun run rules:init     # Write memory/bot_rules.json template
bun run rules:show     # Show current rules status
bun run promote:stats  # Promotion bar calibration + extraction-quality report
bun run memory:stats   # Background usage, embedding cache hits, memory prompt size
```

Releases: `bun run release:patch|minor|major` bumps the version, tags, and pushes. The tag workflow runs AOT tests and benchmarks on native runners, then packages `mgsbot-linux` (Linux x64), `mgsbot-macos` (macOS ARM64) and `mgsbot-windows.exe` (Windows x64), then publishes them as latest on `mio-gato-software/mgsbot`. Manual Release runs and `main` pushes do not publish release assets. Only native AOT executables ship. `v1.0.66` includes the weather queries; generic upgrade guidance is in [docs/deployment.md](docs/deployment.md).

## Public repository privacy

Documentation, comments, test fixtures and metadata are public. Use fictional names and synthetic conversations, reserved example domains and documentation-only addresses. Do not include an operator's real names, personal account URLs, emails, Telegram identifiers, IP addresses, host aliases, private filesystem paths, instance names, production logs or backup inventories. Product defaults such as the configurable weather reference are application settings, not evidence about a user's location.

Keep instance-specific operational records and deployment snapshots outside version control; root `deploy-notes/` and `deploy-backups/` are ignored. Review the complete files and final diff for personal information and secrets before public commits or PRs. Removing a value from the current tree does not remove it from published history; report earlier exposure separately instead of claiming it has been erased or rewriting history without authorization.

Development runs TypeScript directly. Release and Docker builds use Bun AOT, which checks reachable code. Run the full `bun run typecheck` before committing.

## Lint & Format

```bash
bun run lint         # Check lint + format issues
bun run lint:fix     # Auto-fix lint + format issues
bun run format       # Format only
```

**Rule: Always run `bun run lint:fix` and `bun run typecheck` after making changes.**

Biome uses its defaults (tabs for indentation, double quotes, recommended lint rules, auto-organized imports). `biome.json` only enables git-ignore integration (`vcs.useIgnoreFile`) so runtime data folders (`memory/`, `audios/`, `logs/`) are skipped — don't delete it, or lint will scan runtime JSON.

## Architecture

```
index.ts                     ← Load configuration, handle CLI flags and select the messaging adapter
src/
  bootstrap.ts               ← Shared startup, backups, periodic jobs and graceful shutdown
  contracts/                 ← Incoming messages, capabilities, delivery, receipts and runtime interfaces
  core/engine.ts             ← Channel admission, per-chat queue, recovery and dispatch
  core/directory.ts          ← Opaque external IDs mapped to stable local keys
  core/dispatch.ts           ← Group routing and public link handling
  core/media.ts              ← Attachment evidence, text decoding and voice helpers
  adapters/telegram/         ← grammY polling, access middleware, commands, media handlers and delivery
  adapters/console/          ← Line-oriented text client
  adapters/whatsapp/         ← Signed Cloud API webhook and private text replies
  types.ts                   ← TypeScript interfaces for all memory/data structures (incl. TRAIT_NAMES)
  group-state.ts             ← In-memory cooldowns for spontaneous group replies
  web-content.ts             ← Public URL reading: optional Browserbase Fetch when BROWSERBASE_API_KEY is set,
                               direct-reader fallback, public-address/redirect validation, bounded extraction
  browser-reader.ts          ← Optional local/Browserbase CDP sessions for JavaScript-rendered public page text;
                               pinned resource fetching, explicit cleanup, labeled static fallback
  web-conversation.ts        ← Shared WEB_SEARCH / WEB_READ / WEATHER_LOOKUP loop; up to eight chained
                               batches per chat turn or twelve for scheduled research, independent of the chat provider
  web-search.ts              ← Bounded Brave search transport and source validation
  world-context.ts           ← Search/page caches, ambient headlines, and persisted daily lookup budgets
  core/conversation.ts       ← Main turn pipeline (named options and injectable generation/retrieval/delivery): sensory append, memory retrieval, prompt assembly,
                               provider call, response send, episode promotion, background evaluation
  response-plan.ts           ← Pure marker parsing into a structured delivery plan
  background-tasks.ts        ← Recurring jobs, overlap protection, and shutdown draining
  turn-stages.ts             ← Authorship-aware agenda routing and confirmed reply recording
  turn-memory.ts             ← Shared observed and addressed turn preparation and memory effects
  update-inbox.ts            ← SQLite admission journal for authorized inbound events
  proactive-delivery.ts      ← Per-chat reservation shared by follow-ups and check-ins
  chat-update-queue.ts        ← Bounded per-chat FIFO queues with concurrent execution across chats
  operation-deadline.ts       ← Shared operation signals and retry-budget ownership
  runtime-health.ts          ← Polling/turn progress in the JSON heartbeat and Docker health check
  pinned-web-request.ts       ← Direct HTTP transport pinned to validated public IPs
  runtime-paths.ts           ← MEMORY_DIR resolution; tests override it with a disposable root
  response-processor.ts      ← Validated response delivery and marker handling ([SILENCE], [REACT], [IMAGE], [TTS], [QUOTE_REPLY]),
                               image/TTS sending, Markdown fallback
  provider-options.ts        ← Provider metadata, env validation, /provider runtime status formatting
  embeddings.ts              ← Embedding generation (Gemini or OpenAI) with disk-persisted LRU cache
  personality.ts             ← Emergent personality: 8 fixed traits with momentum, growth events, prompt tiers
  identities.ts              ← User identity tracking: canonical names, aliases, name change handling
  commitments/               ← Explicit finite reminders/research, durable scoped preferences, request interpretation, calendar and crash-aware delivery
  check-ins.ts               ← Proactive check-in messages: cadence-driven weekly scheduling, strategy rotation
  follow-ups.ts              ← Proactive follow-up detection, scheduling, and delivery (timezone-aware)
  image-scheduler.ts         ← Weekly character image schedule (week start, random target date/time)
  config.ts                  ← Bot configuration state (bot_config.json, bot_profile.json, legacy permanent.md migration)
  setup.ts                   ← Interactive in-chat personality setup conversation
  wizard.ts                  ← Browser-based .env setup wizard (--setup flag / missing credentials)
  bot-state.ts               ← Runtime on/off state (/on, /off) and sleep-hour check
  bot-rules.ts               ← Optional headless behavior/style rules (memory/bot_rules.json)
  appearance.ts              ← Locates base character image for image generation
  janitor.ts                 ← Daily semantic-memory janitor: reviews same-subject fact clusters via
                               the background model, soft-retires contradictions/duplicates
  holidays.ts                ← Holiday calendar (hardcoded per year, needs annual update)
  daily-weather.ts           ← Ambient Open-Meteo weather for the configured reference location, cached by part of day in memory/daily-weather.json
  weather.ts                 ← Provider-independent current/hourly Open-Meteo queries, geocoding, reference-country preference and bounded caches
  chat-logger.ts             ← Daily conversation log to text files (logs/ folder), toggled via ENABLE_CHAT_LOG
  bot-time.ts                ← Centralized timezone utilities via dayjs (BOT_TIMEZONE env var, default: America/Santo_Domingo)
  chat-actions.ts            ← Sustained chat-action indicators: refresh loop (actions expire ~5s),
                               per-modality switching (typing/upload_photo/record_voice), proactive typing pulse
  utils.ts                   ← atomicWriteFile(), withRetry(), env file parsing, misc helpers
  ai/
    typed-classifier.ts      ← Shared classification questions and confidence gates
    deepseek-classifier.ts   ← Flash JSON transport for typed classifiers
    decisions-classifier.ts  ← OpenAI Decision API transport for typed classifiers
    typesafe-classifier.ts   ← Optional TypeSafe/Jev transport for typed classifiers
    core.ts                  ← generateResponse() + background work through the selected adapter
    google-client.ts         ← Gemini SDK client with operation cancellation and application-owned retries
    catalog.ts               ← Chat credentials, default models and platform priority
    platform.ts              ← AI_PLATFORM + independent support-axis model/provider resolution
    classifiers.ts           ← Lightweight LLM classifiers (routing decisions)
    evaluation.ts            ← Background memory evaluation: semantic facts, personality signals, follow-ups
    vision.ts                ← Image description, YouTube analysis
    documents.ts             ← PDF analysis via OpenAI, Gemini, DeepSeek, fal, Anthropic or OpenRouter
  prompt/
    pipeline.ts              ← Section pipeline: ordered, mode-aware prompt assembly
    assemble.ts              ← assembleSystemPrompt() entry point
    context.ts               ← PromptContext construction from memory/state
    retrieval.ts             ← Shared context retrieval for conversation and proactive messages
    history.ts               ← buildMessages(): sensory buffer → ChatMessage[] with time-gap markers
    modes.ts                 ← SIMPLE_ASSISTANT_MODE / full-access mode checks
    types.ts                 ← Prompt section interfaces
    sections/                ← One file per prompt section: header, identity, personality, memory,
                               activity, mention, image, voice, rules
  memory/
    promotion.ts             ← Durable promotion worker: prepared checkpoints and idempotent effects
    storage.ts               ← Validated JSON reads/writes; corruption and future schemas fail closed
    schemas.ts               ← Runtime schemas for persisted memory
    index.ts                 ← Re-exports + store initialization
    sensory.ts               ← Per-chat recent messages buffer (max 10, FIFO, boundary-aware overflow promotion)
    promotion-spool.ts       ← Per-chat journal of unpromoted message chunks (sensory overflow +
                               inactivity-wipe remainders), retried at startup/hourly
    promotion-policy.ts      ← Promotion importance bars (env-tunable) + meetsPromotionBar() gate
    promotion-metrics.ts     ← Per-decision telemetry (memory/metrics/): what each bar dropped and
                               how the background model is extracting (see promote:stats)
    episodes.ts              ← Per-chat episode summaries with embeddings (max 20)
    semantic.ts              ← Global semantic facts: dedup, confidence decay, permanent facts
    relationships.ts         ← Per-chat relationship memory (summary, tone, dynamics, open threads)
    chapters.ts              ← Per-chat monthly narrative chapters built from episodes
    queries.ts               ← normalizeName(), computeTextScore(), query embeddings
    locks.ts                 ← withChatLock(): per-chat async serialization
  providers/
    types.ts                 ← ChatProvider interface and ChatMessage type
    index.ts                 ← Provider factory: createChatProvider(), switchChatProvider(), getChatProviderInfo()
    openai-compatible.ts     ← Base class for OpenAI-wire-format providers: fetch, retry, errors, token logging
    gemini.ts                ← Gemini chat provider; conversational tools run in the shared application lookup flow
    openrouter.ts            ← OpenRouter provider (extends openai-compatible)
    azure.ts                 ← Azure OpenAI provider (extends openai-compatible)
    alibaba.ts               ← Alibaba DashScope provider (extends openai-compatible)
    fireworks.ts             ← Fireworks AI provider (extends openai-compatible, adds vision)
    anthropic.ts             ← Anthropic API provider implementation
    openai.ts                ← OpenAI provider implementation (OpenAI SDK, Responses API)
    deepseek.ts              ← DeepSeek provider implementation (OpenAI SDK)
    fal.ts                   ← fal.ai provider implementation
  stt/                       ← Speech-to-text providers: openai, gemini, deepseek, fal, lemonfox (+ index factory)
  image/                     ← Image generation providers: gemini, openai, fal (+ index factory)
  tts/                       ← Text-to-speech providers: cartesia, elevenlabs, inworld, lemonfox, openai, fal (+ index factory)
scripts/                     ← One-off maintenance utilities: migrate-memory, reembed-memory, merge-person-facts
tests/                       ← bun test suite (config, handlers, locks, memory, prompt, provider-options,
                               response-markers, sensory, utils)
memory/                      ← Runtime data (gitignored)
  bot_config.json            ← Bot setup state (name, birthYear, gender, personality, isConfigured)
  bot_profile.json           ← Optional manual profile (headless alternative to chat setup)
  bot_rules.json             ← Optional manual behavior/style rules
  permanent.md               ← Legacy personality file (migration source only)
  semantic.json              ← Global semantic facts with embeddings, categories, confidence decay
  identities.json            ← User ID → canonical name + alias tracking
  personality.json           ← Evolving personality traits and growth events
  follow-ups.json            ← Pending/sent proactive follow-ups
  check-ins.json             ← Proactive check-in weekly slots and state per DM chat
  commitments.json           ← Versioned reminders/research, standing preferences, clarification drafts and receipts
  embedding-cache.sqlite     ← LRU cache of vector embeddings (max 5000, SHA256-keyed)
  embedding-config.json      ← Last embedding provider/model/dim used; startup re-embeds if this changes
  daily-weather.json         ← Ambient weather cached by bot-local date/period and reference-location configuration
  world-context/             ← Temporary shared headlines, per-chat search/page evidence and lookup budgets
  episodes/<chat_id>.json    ← Per-chat episode summaries with embeddings (max 20)
  sensory/<chat_id>.json     ← Per-chat recent messages (max 10) + image scheduling
  promotion-spool/<chat_id>.json ← Per-chat unpromoted chunks awaiting promotion retry
  metrics/promotion-YYYY-MM.jsonl ← Promotion decisions: bar outcomes + extraction quality
  relationships/<chat_id>.json ← Per-chat relationship memory
  chapters/<chat_id>.json    ← Per-chat monthly chapters
  base.{png,jpg,jpeg}        ← Optional reference image for character image generation
audios/                      ← Downloaded audio files and generated TTS
logs/
  <YYYY-MM-DD>.txt           ← Daily conversation logs (gitignored)
```

The application runs one channel account per process. Keep transport SDKs inside the corresponding adapter. The default Telegram client preserves the original memory paths. Other clients use separate channel roots. `bun run check:architecture` checks transitive imports, including type-only dependencies. `src/conversation.ts` is a compatibility entry point for existing Telegram callers.

### Chat Provider System

`generateResponse()` delegates to a pluggable chat provider selected by `CHAT_PROVIDER` env var, defaulting through `AI_PLATFORM`. The provider is a cached singleton implementing the `ChatProvider` interface. Available chat providers: `gemini`, `openrouter`, `anthropic`, `azure`, `alibaba`, `fireworks`, `openai`, `deepseek`, and `fal`. The provider can be switched at runtime via the `/provider` Telegram command (DM only, owner only).

Each feature has an independent provider setting.

| Axis | Env var | Controls | Default / fallback |
| --- | --- | --- | --- |
| Chat | `CHAT_PROVIDER` | Main conversation replies and `/provider` runtime switching | From `AI_PLATFORM`; first configured entry in `src/ai/catalog.ts` |
| Speech-to-text | `STT_PROVIDER` | Voice/audio transcription | Platform, then remaining available STT providers |
| Text-to-speech | `TTS_PROVIDER` | `[TTS]...[/TTS]` and random voice replies | `openai` -> `elevenlabs` -> `inworld` -> `lemonfox` -> `fal` -> `cartesia` |
| Images | `IMAGE_PROVIDER` + model env | Character image generation/editing | First available among platform, OpenAI, Gemini or fal |
| Vision | `VISION_PROVIDER` | Photo analysis | Inline when supported unless a different provider or vision model is selected |
| Documents | `DOCUMENT_PROVIDER` | PDF analysis | Platform |
| Embeddings | `EMBEDDING_PROVIDER` | Semantic search | Gemini or OpenAI when available |
| Background | `BACKGROUND_PROVIDER` | Extraction and planning | Platform, with optional fal override |
| Decisions | `CLASSIFIER_PROVIDER` | Intent and routing | Flash on DeepSeek, otherwise Decisions when available or the platform classifier |

`/provider` only changes the chat axis. It does not change transcription, voice replies, image generation, embeddings, YouTube analysis, or fallback image analysis. Background memory work is pinned to `BACKGROUND_MODEL` on `BACKGROUND_PROVIDER` (defaults to `AI_PLATFORM`; also accepts `fal`, defaulting to `openai/gpt-6-luna` through `FAL_API_KEY`). Set `BACKGROUND_FALLBACK_TO_CHAT=false` to prevent failures from invoking the chat model so the chat model choice doesn't multiply background costs.

### Memory System

The memory system uses multiple tiers with vector embeddings for semantic search (`src/memory/`):

- **Semantic Store** (`memory/semantic.json`): Global knowledge base of `SemanticFact` objects with 768-dim embeddings. Categories: "person", "group", "rule", "event". Facts have `importance`, `confidence` (decays 0.02/day; below 0.1 marks `archivedAt`, preserving relevant historical recall), and `subject`. Deduplication via cosine similarity at 0.85 threshold. Mutable facts included in the bounded prompt for a successfully generated conversational reply are reinforced (small confidence bump, throttled to once/hour per fact via `lastRecalledAt`), so often-recalled facts fade more slowly — but retrieval is usefulness, not evidence: the bump is capped by `reinforcementCeiling()` (0.75, eroding 0.01/day as `lastConfirmed` ages) and never touches the decay clock, so a fact the bot only ever quotes back to itself still ages into archival. Only genuine reconfirmation through extraction (dedup merges or `confirmedFacts` with verified verbatim user evidence) moves `lastConfirmed` and lifts a fact above the ceiling. Facts can be marked `permanent: true` for immutable biographical data (birthplace, family, marriage) — these never decay and have no storage-count cap; retrieval selects up to 25 by relevance/participant names within the memory prompt budget. A daily janitor (`src/janitor.ts`, disable with `ENABLE_MEMORY_JANITOR=false`) reviews changed subjects with ≥6 active, non-archived facts via the background model (successful fingerprints persist in `janitor-reviews.json`) and soft-retires contradicted/duplicate facts (`supersededBy` + `validUntil`, never hard deletion).
- **Episodes** (`memory/episodes/<chat_id>.json`): Per-chat summarized conversations (max 20). Each episode has `summary`, `participants`, `timestamp`, `importance`, and an `embedding` for similarity search. Ordinary replies select up to 3 episodes by topic or calendar reference.
- **Sensory Buffer** (`memory/sensory/<chat_id>.json`): Per-chat recent messages (max 10, FIFO). Full media content is preserved for extraction; compaction is confined to prompt previews. Tracks `lastActivity`, `messageCountSincePromotion`. On overflow, the oldest 3–7 messages (split at the largest ≥30-min time gap, default 5) are promoted to an episode via AI summarization. Inactive chats (>3 days) spool remaining messages for promotion, then clear the buffer. Passively witnessed group messages (bot not addressed) are promoted only at a higher importance bar (default ≥3, `PASSIVE_PROMOTION_MIN_IMPORTANCE`). Bars live in `src/memory/promotion-policy.ts`; every decision is recorded by `src/memory/promotion-metrics.ts` so `bun run promote:stats` can replay the gate at each candidate bar instead of guessing (it also lists the chunks the current bar dropped).
- **Promotion Spool** (`memory/promotion-spool/<chat_id>.json`): Durable journal of sensory overflow and inactivity-wipe remainders, with checkpoints for partial promotion recovery. Facts/episodes apply immediately; relationship/chapter updates batch four same-month promotions, flushing smaller batches at startup/hourly, on inactivity wipes, or importance ≥4. `prepared.effectsApplied` checkpoints completed fact effects while narrative remains pending. Retried on the next promotion for that chat, at startup, and hourly; after 10 failed attempts a chunk is retained with `failed: true` and an owner alert, for operator recovery.
- **Relationships** (`memory/relationships/<chat_id>.json`): Per-chat relationship memory — an evolving summary of the relationship dynamic (tone, notable dynamics, open threads, interaction count).
- **Chapters** (`memory/chapters/<chat_id>.json`): Per-chat monthly narrative chapters built from episodes (id `chapter_<chatId>_<YYYY-MM>`, title, compact summary, importance 1–5). Keeps 18 chapters and retrieves up to two by explicit date/month/year or topic relevance. Recent chapters provide fallback context for proactive and scheduled messages.

The bot's own identity/personality prompt comes from `bot_config.json` (chat setup) or `bot_profile.json` (headless manual profile) — `memory/permanent.md` is legacy and only used as a one-time migration source.

Per-chat writes are serialized with `withChatLock()` (`src/memory/locks.ts`); state files are saved via `atomicWriteFile()` to avoid corruption on crash.

**Memory cost:** All memory prompt sections share a 12,000-character ceiling with per-section allowances. `src/memory/usage-metrics.ts` records counts and available provider usage by operation/model, including retries/fallbacks and embedding-cache hits. `bun run memory:stats` reads these records; unavailable token counts are not estimated.

**Storage maintenance:** `MEMORY_DIR` defaults to `./memory`; `bun test` forces a disposable root through `tests/preload.ts`. Loaders validate legacy and v1 data and preserve damaged files by refusing writes. Backups are staged, hashed, verified, then published; startup awaits a verified daily snapshot before migrations. Daily confidence decay is checked hourly during continuous uptime. See `docs/maintenance.md` for recovery.

**Embeddings** (`src/embeddings.ts`): Uses `EMBEDDING_PROVIDER` (`gemini-embedding-2` or `text-embedding-3-large`, both default 768-d). SQLite LRU cache (max 5000 entries) at `memory/embedding-cache.sqlite`. New embeddings are written individually and recency is flushed by the application lifecycle. The previous JSON cache is imported once. Importing the module starts no timer. Cache keys include model+dim so switching providers does not mix vectors. Startup compares `memory/embedding-config.json` to the current provider/model/dim and rewrites stale fact/episode vectors (`src/memory/reembed.ts`; disable with `AUTO_REEMBED=false`). Used for semantic fact dedup, episode relevance ranking, and memory retrieval.

**Identities** (`src/identities.ts`): Maps Telegram user IDs to canonical names with alias tracking. Handles name changes by adding old names as aliases. Prefix matching (e.g., the fictional "Lucía" matches "Lucía Ejemplo"). Used to link facts across name variations.

### Personality System

The bot develops emergent personality traits that evolve over conversations (`src/personality.ts`):

- **Traits**: A fixed set of 8 traits (`TRAIT_NAMES` in `src/types.ts`): warmth, humor, patience, curiosity, assertiveness, energy, vulnerability, playfulness. Each has `value` (0.0–1.0), `momentum`, and `lastReinforced` timestamp.
- **Updates**: Background evaluation requires direct-to-bot user feedback with verbatim evidence, verified against user text. A bounded exponential moving average (70% retained momentum, 30% new delta) drives slow convergence toward a target in [0.15, 0.85], rather than adding deltas forever. Tendencies decay toward neutral with a 30-day half-life. The configured identity and current situation take priority; neutral traits add no instructions. `ENABLE_ADAPTIVE_PERSONALITY=false` disables extraction/application/rendering of adaptive tendencies.
- **Growth events**: Records what caused trait changes (max 10 recent events kept).
- **Prompt rendering**: Each trait maps to a tier (low ≤ 0.33, mid, high ≥ 0.67) that selects the phrasing injected into the system prompt.
- Stored in `memory/personality.json` (legacy free-form trait files are migrated to the fixed set on load).

### Agenda and Standing Preferences

`src/commitments/` handles explicit requests independently of ordinary memory promotion. Enabled by default (`ENABLE_COMMITMENTS=false` disables it; also disabled in simple mode). The original user text or own voice-note transcript is interpreted before generation; referenced web/media content and quoted bot promises cannot authorize changes. Dictated links require written clarification. Successful persistence precedes conversational confirmation.

Tasks support one-time, daily and weekly schedules with selected weekdays/excluded weekends in the saved bot timezone. Recurrences are capped at one calendar month and require explicit renewal; one-time reminders can be further in the future. Each task keeps its objective, public search query and optional source domains. Standing source/style preferences remain active until changed/cancelled and match by topic within their chat. Creator or owner can manage entries; limits are 10 active tasks and 20 preferences per chat.

State lives in validated, versioned `memory/commitments.json` and is covered by ordinary backups. The lifecycle polls every 30 seconds, respects off/sleep/access controls, skips occurrences over an hour late and never floods a restart backlog. Persisted send intent prevents automatic retries after uncertain Telegram delivery; owner alerts report failures. Research uses current source-specific searches plus general fallback within the existing daily budget. See `docs/agenda-and-preferences.md` for operational details and limitations.

### Follow-Up System

Proactive follow-up feature (`src/follow-ups.ts`), enabled via `ENABLE_FOLLOW_UPS=true`:

- Detects planned events/activities from conversations and schedules follow-up questions.
- Scheduling in `BOT_TIMEZONE` (default America/Santo_Domingo), within 8am–9:30pm reasonable hours.
- Rate limited: max 2 sends/day, 2-hour cooldown between sends (based on recorded `sentAt`).
- Expiration after 3 days. Cancelled only by later user mentions of the topic; the source planning turn and bot replies do not resolve it.
- Topic dedup: a newly detected event similar to any follow-up tracked in the last 14 days (any status) is skipped, so the same topic can't resurface week after week.
- Won't interrupt active conversations (15-min cooldown).
- Stored in `memory/follow-ups.json` (gitignored).

### Check-In System

Proactive check-in feature (`src/check-ins.ts`), enabled via `ENABLE_CHECK_INS=true`:

- Cadence-driven (not event-driven like follow-ups): bot reaches out ~2 times/week to chat like a real friend.
- Weekly slot scheduling: at the start of each Monday-based week, generates N random time slots with minimum 2-day gap.
- Time slots weighted toward morning (10-12) and evening (17-20) windows, clamped to 8am–9:30pm.
- If bot starts mid-week, only schedules slots for remaining days.
- Check-in strategies rotate to avoid repetition: `random_thought`, `memory_callback`, `sharing_moment`, `reaction`, `weather_vibe`, `curiosity`.
- Full context generation: loads sensory buffer, relevant episodes, semantic facts, and builds system prompt for natural messages.
- Topic freshness: the last 5 proactive messages plus recent follow-up events are injected into the prompt as topics NOT to bring up again.
- Silence-aware backoff: tracks consecutive proactive sends with no user reply (`unansweredStreak`). After 1 unanswered send, `memory_callback` is excluded and the prompt instructs a fresh, no-pressure, self-contained message (never mention the silence); after 2+, cadence drops to at most one check-in per week until the user writes again.
- Guards: won't send if bot is off/sleeping, active conversation in last 15 min (postpones by 1 hour), or follow-up was sent today.
- Only targets DM chats (chatId == OWNER_USER_ID).
- Configurable frequency via `CHECK_INS_PER_WEEK` env var (default: 2).
- Stored in `memory/check-ins.json` (gitignored).

### Bot Setup System

Four setup paths:

- **Env wizard** (`src/wizard.ts`): browser-based form for `.env` credentials. Runs on `--setup` or for interactive installations missing credentials without private setup available. Writes `.env` atomically, preserving unmanaged keys.
- **Telegram owner settings** (`src/adapters/telegram/settings.ts` and `src/settings/`): private /config and /key, even before the first AI key. Filter settings updates before inbox admission. Preserve the private `.env.d/` overlay with the same care as `.env` during upgrades.
- **In-chat setup** (`src/setup.ts` + `src/config.ts`): first-run conversation asks for bot name, birth year, gender, personality description. Saves to `memory/bot_config.json`. Bot won't respond normally until setup completes.
- **Headless profile/rules** (`src/config.ts` + `src/bot-rules.ts`): `profile:init`/`profile:sync` manage `memory/bot_profile.json` (overrides chat setup); `rules:init` manages `memory/bot_rules.json` for behavior/style rules.
- Migration: if legacy `memory/permanent.md` exists but config doesn't, it is auto-migrated into `bot_config.json`.

### Conversation Flow

1. Security middleware checks `ALLOWED_GROUP_ID` and `OWNER_USER_ID`
2. If not configured, enter interactive setup flow
3. Load sensory buffer for the chat; register/update user identity
4. In groups: recognize Telegram replies and tags. For other conversational turns, the group classifier uses the recent exchange, the time of the bot's last message, and the reply target. When the classifier would stay out of a message that calls the bot by name, a second model check confirms the addressee first. A clear continuation can resume after a pause. Open requests to the group for public information or practical help can get a reply without a mention or a spontaneous reply slot. They can use public lookup and the speaker's recent photo when the model identifies it as relevant. They bypass long-term memory retrieval and cannot authorize agenda changes. Spontaneous replies have their own cooldown. In ongoing group conversations, the prompt tells the bot to answer without introducing itself again.
5. Assemble prompt via the section pipeline (`src/prompt/`): bot identity/personality + relevant semantic facts + relevant episodes + relationship memory + sensory messages + activity/time context
6. Call the chat provider through the shared lookup flow. If it requests `WEB_SEARCH`, `WEB_READ` or `WEATHER_LOOKUP`, validate and execute up to eight chained lookup batches, send only the first notice, and retain transient evidence for subsequent decisions and the final answer. Chat turns have a four-minute loop deadline and a 32,000-character temporary-context ceiling; scheduled research allows twelve batches, six minutes and 64,000 characters without notices. Both reserve 30 seconds for the final answer and limit batches to 45 seconds; parent deadlines can shorten execution. Duplicates, malformed/private parameters and exhausted budgets close further lookups. Deliver with Markdown/plain-text fallback; only a successfully delivered bot reply is saved to the exchange.
7. Special response markers: `[SILENCE]` (no response), `[REACT:emoji]` (emoji reaction), `[IMAGE: prompt]` (new external subject in full-access mode), `[IMAGE_SELF: prompt]` (new scene using the configured character identity), `[IMAGE_EDIT: prompt]` (edit an available user image), `[TTS]text[/TTS]` (voice reply via TTS provider). A recent user image is context and never replaces the character reference for a self image.
8. Voice messages in DMs or direct group mentions are transcribed and processed normally. Passive group voice notes are transcribed only when `ENABLE_GROUP_VOICE_CONTEXT` is not `false` and duration is within `GROUP_PASSIVE_VOICE_MAX_SECONDS`; transcripts stored in sensory memory are capped by `GROUP_PASSIVE_VOICE_TRANSCRIPT_MAX_CHARS`. A transcribed group voice note can receive a reply when the classifier identifies the bot as the addressee or sees a clear continuation of an earlier exchange in context.
9. When receiving a voice message, the bot may respond with a voice note via `[TTS]` behavior and voice prompt guidance; it is not required to respond with voice every time.
10. Periodically: background memory evaluation (semantic facts + personality signals + follow-up detection)

### Image Generation

Once weekly (random day and time between 8am–11pm in `BOT_TIMEZONE`), the bot includes an `[IMAGE_SELF: ...]` marker. The prompt is sent to the configured image provider (`GEMINI_IMAGE_MODEL`, `OPENAI_IMAGE_MODEL`, or fal) along with the base character image, preserving its identity and visual medium. Weekly schedule tracked per-chat via `lastImageDate`, `imageTargetDate`, and `imageTargetTime` in sensory buffer. Photo requests gated by `allowPhotoRequest` flag (toggled via `/allowphotorequest` command).

### Sleep Schedule

Bot sleeps 11:30 PM – 6:00 AM in `BOT_TIMEZONE` (default America/Santo_Domingo). Controlled by `ENABLE_SLEEP_SCHEDULE` (default: `true`).

## Environment

Requires a `.env` file (see `.env.sample`). Key variables:

- `BOT_TOKEN` (required): Telegram bot token
- `CHAT_PROVIDER` defaults to the platform and also supports `openrouter`, `anthropic`, `azure`, `alibaba`, `fireworks` and `fal`
- `AI_PLATFORM` defaults to the first available key in `src/ai/catalog.ts` order. Each feature has its own provider setting.
- `OPENAI_API_KEY`: Enough on its own for most features. Default chat model is `gpt-6.2-sol`.
- `GOOGLE_API_KEY`: Optional with OpenAI or DeepSeek. Still required for Gemini chat/support and YouTube analysis.
- `GEMINI_MODEL`: Gemini chat model (default: `gemini-3.6-flash`)
- `BACKGROUND_MODEL`: Pinned model for background memory work — fact extraction, narrative updates, janitor (defaults to `gpt-6-luna`, `deepseek-flash` or `gemini-3.6-flash` from `BACKGROUND_PROVIDER`)
- `CLASSIFIER_PROVIDER` defaults to Flash on the DeepSeek platform. Otherwise it defaults to OpenAI Decision API (`openai-decisions`, `gpt-6-luna`) with `OPENAI_API_KEY`. Use `typesafe` to select Jev or another chat provider to select its classifier. Set `openai-decisions` or remove the selector when migrating an explicit Jev configuration. Unavailable or invalid typed results use the existing text classifier (`AI_PLATFORM`, `CLASSIFIER_MODEL`) or the task-specific model fallback. With OpenAI Decisions, Luna rechecks low-confidence decisions, silence on self-replies, and continuations with no prior bot reply. The second model can confirm a direct call or an actual continuation.
- For group turns directed at the bot, text-only prompts can use the configured background model when the chat model times out or is temporarily unavailable. Recovery requires a credentialed model distinct from the primary. When recovery is available, primary generation has a 30-second deadline per step. The backup receives the same prompt, including any lookup evidence.
- `TYPESAFE_API_KEY` and `TYPESAFE_MODEL` provide optional credentials and a model override for `CLASSIFIER_PROVIDER=typesafe` (default `jev-1.13.0`).
- `OPENROUTER_API_KEY` / `OPENROUTER_MODEL`: Required if using OpenRouter (default model: `anthropic/claude-sonnet-4.6`)
- `OPENROUTER_HTTP_REFERER` / `OPENROUTER_TITLE`: Optional attribution headers for OpenRouter requests
- `ANTHROPIC_API_KEY` / `ANTHROPIC_MODEL`: Required if using Anthropic (default model: `claude-sonnet-4-6`)
- `AZURE_API_KEY` / `AZURE_ENDPOINT` / `AZURE_MODEL`: Required if using Azure (default model: `Kimi-K2.5`)
- `DASHSCOPE_API_KEY` / `DASHSCOPE_MODEL`: Required if using Alibaba (default model: `qwen3.5-plus`)
- `FIREWORKS_API_KEY` / `FIREWORKS_MODEL`: Required if using Fireworks (default model: `accounts/fireworks/models/glm-5p3-flash`)
- `OPENAI_MODEL`: OpenAI chat model (default: `gpt-6.2-sol`)
- `OPENAI_IMAGE_MODEL` / `GEMINI_IMAGE_MODEL`: Independent image-generation models
- `DEEPSEEK_API_KEY` / `DEEPSEEK_MODEL`: DeepSeek Flash (`deepseek-flash`) covers chat, structured decisions, background work, photos, PDFs and short voice transcription. DeepSeek alone uses text and participant recall without rewriting existing vectors.
- `FAL_API_KEY` / `FAL_MODEL`: Required if using fal.ai chat (default model: `google/gemini-3.6-flash`)
- `ALLOWED_GROUP_ID` / `OWNER_USER_ID`: Access control
- `LEMON_FOX_API_KEY`: For TTS voice responses (if `TTS_PROVIDER=lemonfox`) and audio transcription (STT)
- `CARTESIA_API_KEY` / `CARTESIA_VOICE_ID`: Required for Cartesia TTS; `CARTESIA_MODEL` defaults to `sonic-3.6` and `CARTESIA_LANGUAGE` is optional
- `ELEVENLABS_API_KEY` / `ELEVENLABS_VOICE_ID`: For ElevenLabs TTS voice responses (default voice ID if not set)
- `INWORLD_API_KEY` / `INWORLD_VOICE_ID`: For Inworld TTS voice responses
- `TTS_PROVIDER`: `cartesia`, `elevenlabs`, `inworld`, `lemonfox`, `openai`, or `fal`. When unset, auto-detects in order: openai -> elevenlabs -> inworld -> lemonfox -> fal -> cartesia
- `STT_PROVIDER`: `openai`, `gemini`, `deepseek`, `fal`, or `lemonfox`. When unset, prefers the platform, then remaining configured providers in the listed order
- `ENABLE_GROUP_VOICE_CONTEXT`: Set `false` to stop transcribing passive group voice notes; direct voice replies/mentions still transcribe
- `GROUP_PASSIVE_VOICE_MAX_SECONDS`: Maximum duration for passive group voice-note transcription (default: `120`)
- `GROUP_PASSIVE_VOICE_TRANSCRIPT_MAX_CHARS`: Maximum transcript characters stored for passive group voice context (default: `1200`)
- `IMAGE_PROVIDER`: `gemini`, `openai`, or `fal` (defaults from `AI_PLATFORM`)
- `FAL_IMAGE_MODEL`: fal.ai image model, `nano-banana-pro` (default), `gpt-image-2`, or `google/nano-banana-2.1` (text and reference-image edit endpoints)
- `FAL_IMAGE_QUALITY`: fal.ai GPT Image 2 quality, `low`, `medium`, or `high` (default)
- `FAL_IMAGE_TIMEOUT_MS`: fal.ai generation timeout in milliseconds (default: `300000`)
- `SIMPLE_ASSISTANT_MODE`: Set `true` for text with up to ten recent messages per chat in RAM. This disables personality, multimedia, agenda, proactive sends, chat logging and durable conversational memory. The transport inbox, lookup budgets, operational state and backups remain active. Restart clears transient history and preserves existing character memory
- `ENABLE_FOLLOW_UPS`: Set `true` to enable proactive follow-ups in DMs
- `ENABLE_CHECK_INS`: Set `true` to enable proactive check-in messages in DMs (~2/week)
- `CHECK_INS_PER_WEEK`: Number of check-in messages per week (default: `2`)
- `ENABLE_CHAT_LOG`: Set `true` to enable daily conversation logging to `logs/` folder
- `ENABLE_SLEEP_SCHEDULE`: Set `false` to disable sleep schedule (default: `true`)
- `PROMOTION_MIN_IMPORTANCE` / `PASSIVE_PROMOTION_MIN_IMPORTANCE`: Promotion importance bars (default 2 / 3). Calibrate with `bun run promote:stats`
- `PROMOTION_METRICS` / `PROMOTION_METRICS_RETENTION_MONTHS`: Promotion decision telemetry (default on, 6 months)
- `ENABLE_MEMORY_JANITOR`: Set `false` to disable the daily semantic-memory janitor (default: `true`)
- `BOT_TIMEZONE`: IANA timezone for the bot (default: `America/Santo_Domingo`). Affects sleep schedule, time awareness, follow-ups, and weather.
- `WEATHER_CITY` / `WEATHER_LATITUDE` / `WEATHER_LONGITUDE`: Installation weather reference (default: Santo Domingo). A custom city alone is geocoded; exact coordinates require both values. This reference does not establish any participant's location.
- `WEATHER_COUNTRY`: Optional ISO two-letter preference for bare city names; inferred from the resolved reference when omitted. Explicit conversational countries override it; no local match falls back to global search.
- `ENABLE_WEATHER_LOOKUP`: Current conditions and hourly forecasts for today plus six destination-local days, enabled by default, independently of web search and chat provider. Uses the shared bounded lookup loop; see `docs/weather.md`.
- `SHOW_TRANSCRIPTION`: Set `true` to echo voice/audio transcriptions back as a `📝` reply (debug aid)
- `NODE_ENV`: Set `development` for verbose logging

## Tech Stack

- **Runtime:** Bun v1.5.0 (pinned in CI)
- **Bot framework:** grammY (`grammy` ^1.48.1)
- **AI:** OpenAI (`openai` ^7.82.1, default chat `gpt-6.2-sol`) and/or Google GenAI (`@google/genai` 3.12.0)
- **Language:** TypeScript (strict mode incl. `noUncheckedIndexedAccess`, ESNext target, bundler module resolution; checked via `bun run typecheck`)
- **Source code language:** English (variables, functions, comments, file names)
- **Linter/Formatter:** Biome (`@biomejs/biome` 2.6.12, config in `biome.json`)
- **Tests:** `bun test` (tests/ folder)
- **CI:** GitHub Actions (`ci.yml`: lint, typecheck, coverage tests and Docker build for `main` pushes/PRs; `release.yml`: validation, AOT tests and native builds on manual runs and `v*` tags)
- **Bot conversational language:** Adapts to user (default Spanish, configured during setup)
