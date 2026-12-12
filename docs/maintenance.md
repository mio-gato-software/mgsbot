# Memory maintenance and recovery

The default data root is `./memory`. Set `MEMORY_DIR` before startup to use another directory. The application resolves this once after loading its environment; do not change it while the process runs. Tests force a disposable root in `tests/preload.ts`, independently of inherited configuration.

Service logs and owner alerts record failure categories and available status codes. The separate `ENABLE_CHAT_LOG` option controls whether full conversations are written to the chat log. Set `CHAT_LOG_DIR` to choose a directory, which defaults to `./logs`. New entries include their chat ID. The bot creates directories with mode `0700` and limits daily log files to mode `0600` on systems that enforce POSIX permissions. Older daily files in that directory receive the same file permissions when logging resumes.

## Persistence contract

Stores accept legacy payloads without `schemaVersion` and the current v1 format. Successful writes validate both the existing file and the new payload. Missing files represent initial state; malformed JSON, invalid payloads, unreadable files, and unsupported schema versions raise an error. The damaged original remains in place. In-process locks serialize read/modify/write operations. Asynchronous atomic writes use unique temporary names, flush file contents, then rename.

Run only one bot process against a data root. Locks coordinate this process, not multiple processes or manual edits made concurrently with it.

If `bot_config.json` is damaged, preserve a copy and repair or restore it from a verified backup. Startup requires a readable configuration or a valid manual profile. The setup wizard and profile sync reject writes over a damaged configuration. An absent configuration still allows first-run setup or migration from `permanent.md`.

The owner commands `/off` and `/on` persist their state in `bot-power.json` within `MEMORY_DIR`. An unreadable power state pauses replies until the owner saves a new state with `/on` or `/off`.

## Promotion recovery

Sensory overflow is journaled in `promotion-spool/<chat_id>.json` before its messages are removed. Entries retain their original timestamps and importance policy. If the process exits between the journal write and sensory removal, the retry worker removes only matching source messages before applying the promotion.

The worker checkpoints its generated episode, facts, user-evidenced confirmations, and personality signals before applying them. Confirmation and personality evidence must quote verified text from the speaker, including own voice transcripts. Earlier queued records without that provenance still retain their episode and fact data. Full media text stays in sensory memory and the spool until extraction succeeds; only chat prompt previews are compacted. Facts and episodes are saved immediately. Relationship and chapter updates normally batch four promotions from the same month; importance-4/5 episodes and inactivity wipes flush immediately. The startup/hourly retry job flushes smaller pending batches, and an active drain also flushes entries waiting at least an hour. Shutdown leaves pending batches durably journaled for startup. `prepared.effectsApplied` means only narrative work remains. Generated narrative updates and their batch membership are checkpointed before narrative writes. Stable IDs and persisted receipts make replay safe after partial commits: episodes, semantic merges, personality changes, relationship counts, and chapter membership are not applied twice. If later promotions have changed a narrative store, a retry regenerates its still-unapplied summary from the current state before saving it. The entry is removed only after all effects succeed. Proactive messages use the same overflow path.

After ten failed attempts, the entry remains with `failed: true`, and the owner is alerted. To recover a paused entry:

1. Stop the bot and preserve a copy of the spool file.
2. Inspect the logged error and fix its cause (provider configuration, permissions, or invalid stored data).
3. Set that entry's `attempts` to `0` and remove its `failed` field. Preserve its ID, messages, and any `prepared` checkpoint.
4. Restart the bot. Startup retries pending entries; failed retries remain inspectable.

Do not delete a prepared entry to retry its messages as a new chunk: that discards the identity used to avoid repeated effects.

## Backups and restoration

Startup awaits a verified daily snapshot before embedding or personality migrations and before confidence decay. Hourly checks reuse the verification of the current daily snapshot within the same process. Each startup and newly published snapshot still receive full verification. Snapshots live in `backups/YYYY-MM-DD/`; `.complete.json` records content hashes. Temporary files, the health snapshot, regenerable embeddings and web evidence caches are excluded. Search budgets and promotion metrics remain in the snapshot. Snapshot copying coordinates with asynchronous persistence in the bot so a journal and its stores are captured at one persistence boundary.

Only verified staging copies are renamed into the dated location. Interrupted staging directories are not completed backups. Legacy or incomplete dated directories are preserved under a hidden `.incomplete` name when replaced. Seven dated snapshots are retained; preserved incomplete directories are for manual inspection and cleanup.

For a restoration drill, unpack an external snapshot into a disposable directory and run `bun run backup:verify /path/to/restored-snapshot`. Pass the directory containing `.complete.json`. The command checks every file against the manifest and validates recognized fact, identity, follow-up, check-in, agenda and per-chat stores. It prints a count or a store category without exposing stored messages. Configuration and other ancillary files are checked by the manifest. This check reads the restored copy and leaves the running bot’s data alone. Record the verification date and backup retention outside the public repository.

For actual recovery, stop the bot, preserve the damaged data root, and restore a verified snapshot as a complete set into a new root. Validate it before restarting with that root. Restoring only one file can discard promotion receipts while retaining other effects. Keep an independently managed copy outside the runtime volume; the repository's local snapshots cannot protect against loss of that volume. Links are preserved as links, so their external targets need separate backup coverage.

## Lifecycle and verification

Updates enter a queue capped at 100 accepted turns, with at most four chats executing concurrently and FIFO ordering within each chat. Waiting turns do not occupy execution slots. When the queue is full, polling applies backpressure. Chat generation has a 60-second total deadline, embeddings 20 seconds, background generation 120 seconds, and each update six minutes (including longer media operations). OpenAI and Gemini SDK requests default to 30 seconds with SDK retries disabled; image generation retains a five-minute request allowance. Nested application retries share the outer retry budget, and network requests inherit operation cancellation. Timeouts produce a brief retry notice; expired turns cannot later send their reply.

Telegram polling writes each authorized batch to `update-inbox.sqlite` before the runner advances the offset. Only unstarted entries retain message content. One process must own the inbox. On restart the bot rechecks access and queues these messages in arrival order before polling. Starting a handler clears its payload. If that handler was interrupted, the receipt is marked uncertain to avoid repeating a possible external effect. An interrupted request can therefore require a new user message. Completed, discarded and uncertain IDs are pruned on subsequent admissions after 48 hours. Daily memory snapshots exclude this transport journal to prevent replay of stale updates. Preserve it in place across upgrades.

When a follow-up and check-in are due together, the follow-up has priority. Both use one nonblocking reservation per chat and retain their own durable send receipts. A recent check-in intent also protects the quiet period after an interrupted send.

The `runtime-health.json` heartbeat under the resolved `MEMORY_DIR` records heartbeat freshness, successful polling, completed turns, and the oldest active turn. The Docker health check rejects stalled polling even while the event loop is alive, permits polling to pause under queue backpressure, and rejects overdue active turns.

Use a separate `MEMORY_DIR` for each instance. External monitors should read `runtime-health.json` from the intended instance’s data directory and correlate polling with the service PID, executable hash, restart count and journal. Keep actual service identifiers and verification logs in private operator records.

The direct public-page reader resolves and validates every destination before connecting to the checked numeric address. HTTP Host and TLS server name preserve the original hostname; redirects and Browserbase fallback use the same connection policy.

Follow-ups retain the source user-turn timestamp. The background model interprets plans, duplicate topics and whether later user messages resolve them. Only later messages with verified speaker provenance can resolve a scheduled follow-up; legacy entries use their detection timestamp. Proactive and regular text delivery retry plain text only after a Telegram formatting rejection, never merely because a transport acknowledgement was lost. An unconfirmed follow-up send is retained as expired for inspection and is not automatically resent on the next tick; confirmed API rejections remain eligible for the existing bounded retry policy. Facts with private-chat provenance stay in that chat, including older facts previously marked as shared. Facts with unknown provenance are withheld from groups. Retrieval, promotion, deduplication, and maintenance respect these boundaries.

`BackgroundTasks` owns recurring jobs, suppresses overlapping runs of the same job, and tracks background work for shutdown. Shutdown stops timers and polling, leaves admitted but unstarted turns pending, cancels active provider operations, drains tracked work, and flushes the embedding cache. The existing ten-second watchdog still bounds shutdown; unfinished promotions survive in the journal when it expires.

Confidence decay is checked hourly and runs once per bot-local day. Facts below 0.1 confidence are marked `archivedAt` and retained as historical evidence; they leave routine subject context but remain eligible for relevant vector/keyword retrieval, with an explicit historical-age annotation. Superseded facts stay excluded. Genuine reconfirmation and retrieval reinforcement remain distinct: extraction receives short references scoped to the request. It resolves confirmation and replacement references to the supplied storage IDs before persistence. Confirmations require verbatim user evidence and apply once per promotion. Successful conversational generation reinforces only complete mutable facts included in the final prompt. Retrieval alone never resets confirmation clocks or unarchives a fact.

Permanent facts have no storage-count cap. Retrieval selects up to 25 by relevance and participant names. All memory prompt sections share a 12,000-character ceiling with per-section allowances; limits never truncate stored data. Ordinary replies use one embedding focused on the latest user message. The bot includes up to three episodes and two chapters when relevance or a calendar reference supports them. The calendar matcher recognizes English and Spanish month names, YYYY-MM dates, and years. Proactive messages and scheduled deliveries use the broader retrieval with recent chapters as fallback. Direct agenda replies skip conversational retrieval. Already deleted facts and already truncated transcripts cannot be reconstructed automatically.

The janitor persists successful cluster fingerprints in `janitor-reviews.json`, skipping unchanged clusters on subsequent days/restarts. Invalid model structures fail and remain eligible for a later review. `/optimize` remains available for an explicit confidence-decay/archive pass.

### Token usage and cache experiments

`bun run memory:stats` reads `metrics/usage-YYYY-MM.jsonl`. Add `--json` for machine-readable groups or `--since=YYYY-MM-DD` to start at midnight UTC. An ISO timestamp with an offset also works. Counts cover chat, lookup steps, report analysis, classifiers, vision, documents, background work and embeddings. Calls are grouped by operation and provider/model. A fallback or retry is counted at the transport that served it. The files contain counters without conversation text and follow `PROMOTION_METRICS` and `PROMOTION_METRICS_RETENTION_MONTHS`. Earlier files have less coverage.

Check the known-call counts before interpreting totals. A dash means unavailable. The cached share uses input only from attempts reporting both input and cache reads. Cache reads and writes are components of normalized input. Gemini thought tokens are separate from candidate tokens. OpenAI reasoning tokens are included in output. Reported cost sums available provider values within each group. Failed attempts may lack usage. Compare equivalent traffic windows against provider billing. Use `bun run promote:stats` for extraction quality.

- Direct OpenAI memory extraction on `gpt-6-luna` and `gpt-6.2-sol` marks the end of shared instructions before participants, facts and conversation data. It keeps the original message roles and text and uses explicit-only writes with the provider's default lifetime. Set `OPENAI_PROMPT_CACHE=false` to restore the original request shape and provider defaults. Other models and transports keep their native caching behavior.
- `OPENAI_LOOKUP_PROMPT_CACHE=true` optionally marks the system prefix before the changing lookup budget on the same direct chat models. This includes turn-specific context. A single-step turn may never reuse it. Leave this off until cache writes and reads can be compared. The main cache switch must also be enabled.
- `AGENDA_STABLE_PREFIX=true` independently moves the clock after the agenda instructions for **all** providers. Supported direct OpenAI background models also mark that boundary when explicit caching is enabled. The default keeps the clock in place. Validate interpretation, time resolution, voice provenance, permissions and follow-up clarifications before opting in.
- Concurrent identical embedding misses share one request while each waiter retains its own deadline. Joined requests are reported separately from disk hits and excluded from provider calls. Shared work is cancelled when the last waiter leaves.

Run `bun run lint:fix`, `bun run typecheck`, and `bun test --coverage` before delivery. Integration tests inject providers and Telegram delivery; they require no real provider traffic. The full API defaults remain in the provider metadata registry. Conversation options are named, retrieval is shared with check-ins, and response marker parsing is separate from delivery.
