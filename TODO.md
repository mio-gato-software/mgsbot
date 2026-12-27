# TODO — Known Pending Work

Living document. Rules:

- **Before starting maintenance work**, scan this file — an item here may already describe the task, its context, and its prerequisites.
- **When you finish an item**, delete it (git history is the archive). Don't mark it "done" and leave it.
- **When you discover follow-up work** you are not doing right now, add it here with enough context that someone (or some agent) can pick it up cold: why it matters, what blocks it, suggested approach, date added.
- Keep entries honest about size and risk. "Small" means under an hour with tests passing.

## Pending

### Make the health check reflect the last verified memory backup

- **Why** — A failed hourly snapshot now alerts the owner, but `runtime-health.json` has no backup state. Docker can keep reporting healthy while the last verified snapshot is stale.
- **What to do** — Record the latest successful backup and a bounded failure state; make `--healthcheck` fail after a suitable stale interval (for example 24 hours). Preserve the startup guarantee and allow a fresh install's first backup.
- **Size** — Small to medium. Added 2026-12-26.

### Revalidate Browserbase Fetch destinations against DNS rebinding

- **Why** — The direct reader resolves and validates every destination address before pinning it. Browserbase Fetch checks the URL locally, then the provider resolves the hostname again; a short-TTL hostname could resolve to a private address there.
- **What to do** — Confirm and document whether Browserbase guarantees destination filtering, otherwise stop using Fetch for untrusted URLs or route it through a guarded transport. Test a hostname whose answer changes between validation and fetching.
- **Size** — Medium; depends on provider guarantees. Added 2026-12-26.

### Harden file modes for runtime secrets, metrics and temporary media

- **Why** — Under a default umask, `.env`, existing chat logs, promotion metrics and temporary media can be group/world-readable. The README recommends `umask 077`, but services do not always apply it.
- **What to do** — audit startup file modes, create private directories as 0700 and private files as 0600, and document how existing installations should correct their permissions without surprising an operator.
- **Size** — Small. Added 2026-12-26.

### Verify video delivery through the Telegram client and live Gemini analysis

- **Why** — The OpenAI reader recognized visual changes and sound in a synthetic clip. Automated tests simulate Telegram updates and Gemini responses.
- **What to do** — Use a private test bot, an isolated store and a Gemini account with video access. Try an MP4 longer than two minutes with a spoken phrase and a visible change. Check a group caption, a reply to the bot, a short clarification quoting the clip and a round video note. Verify that unrelated group posts trigger no uploads. Keep test records private.
- **Size** — Small with test accounts ready. Added 2026-12-26.

### Measure sustained AOT usage with a test account

- **Why** — The [release benchmark](docs/deployment.md#reading-the-benchmark) measures synthetic console traffic. It cannot establish long-running memory use or delivery latency with live providers.
- **What to do** — With a dedicated Telegram test account and isolated store, exercise polling, restart, image processing, backups and SQLite recovery. Track resident memory, CPU, delivery failures and response times over sustained traffic. Keep credentials and observations private.
- **Size** — Medium. Added 2026-12-25.

### Check group participation with live model replies

- **Why** — Offline tests exercise the assembled prompt and delivery decisions. The local provider requests failed before returning usable model replies.
- **What to do** — With a working chat provider and an isolated fictional character, replay a direct call after a closed exchange, repeated pressure after a refusal, a short clarification, and correct and incorrect challenges to a fact. Compare with a private conversation. Check whether silence, disagreement and corrections fit the context. Disable delivery and keep results private.
- **Size** — Small. Added 2026-12-21.

### Verify visual reactions with a test Telegram account and OpenAI GIF access

- **Why** — Offline tests cover the cooldown, API request formats, preview generation and delivery receipts. They cannot measure whether the model catches a visual joke or confirm GIF access for a particular account.
- **Prerequisites** — A private test bot, a separate store, an OpenAI project with GIF access and a small generation budget.
- **What to do** — Try a neutral photo and a synthetic teasing meme in the same conversation. Check the configured style, repeat during cooldown, restart and repeat again. After the interval, try animated output and inspect the Telegram loop. Keep private observations outside the repository.
- **Size** — Small with a one-minute test cooldown and accounts ready.
- Added 2026-12-14.

### Verify the WhatsApp adapter with an eligible Cloud API test account

- **Why** — Signed webhook fixtures, a local server and simulated API receipts cover the application flow. They cannot verify a real subscription or the recipient identifiers enabled for a particular Meta app.
- **Prerequisites** — Confirm the use case is permitted under the current WhatsApp terms. Use an authorized test account, a consenting test recipient and an HTTPS callback. See [Messaging clients](docs/messaging.md).
- **What to do** — Verify the subscription, send a private test message, confirm one reply and compare its acceptance receipt with the device result. Check each sender identifier format available to the account. Keep credentials, identifiers and payloads out of the repository.
- **Size** — Small once the account, authorization and endpoint are available.
- Added 2026-12-12.

### Compare prompt reuse and decision quality on representative traffic

- **Why:** extraction can now mark an explicit prefix on supported direct OpenAI models. Lookup caching and moving the agenda clock are separate opt-in experiments. Synthetic tests establish message integrity but cannot establish actual savings or model decision quality.
- **What to do:** compare matched windows with `bun run memory:stats --since=YYYY-MM-DD`, including read/write coverage, cost, retry rates and latency per transport. Replay synthetic multi-turn, time, permissions, voice and group cases with an isolated store and disabled delivery before enabling any order change. Evaluate grouping static tool instructions separately from dynamic weather time, speaker, memory and lookup budgets. Keep real usage and evaluation data private.
- **Size:** Medium once representative traffic and model evaluation are available.
- Added 2026-12-12.

### Check deduplication candidate coverage in multi-participant chats

- **Why:** the first participant can fill the extractor's saved-fact list before later participants are considered. Corrections or confirmations later in the same block may lack the relevant prior facts.
- **What to do:** compare the current selector with one that shares the existing candidate budget across participants and categories. Test paraphrased corrections, confirmations and deduplication across participants, preserving chat scope. Use representative traffic to calibrate recall and compare input usage.
- **Size:** Small once representative examples are available.
- Added 2026-11-17.

### Add explicitly authorized conversation observations for conditional behaviors

- **Why:** conditional behaviors support scheduled reports and independent finite watches of public events. Ordinary conversations are not event evidence.
- **What to do:** define what explicit opt-in would allow a chat observation to trigger delivery, then reuse the evaluator and receipts. Preserve source provenance, permissions, finite terms and budgets.
- **Size:** Medium; the shared evaluation and receipt infrastructure is available.
- Added 2026-11-07.

### Evaluate adaptive personality against actual conversation quality

- **Why:** earlier adaptive updates could saturate traits and learn from interactions between other people. The implementation now requires direct, verbatim user evidence, uses bounded smoothing with 30-day half-life toward neutral, and keeps configured identity/context above adaptive tendencies. Unit tests establish these mechanics, not whether responses feel noticeably better. Keep any evaluation conversations and deployment-specific results private.
- **What to do:** after deployment, compare matched serious, playful, repeated-question and explicit-boundary scenarios with adaptation enabled/disabled. Assess appropriateness and naturalness, not just trait movement. Monitor rejected/accepted evidence and repeated saturation; consider per-chat/person adaptation if global learning still transfers a relationship's tone to unrelated chats. Do not reset live personality history merely to demonstrate a difference.
- **Size:** Medium; needs representative conversations and human evaluation. `ENABLE_ADAPTIVE_PERSONALITY=false` provides an operational comparison/disable switch.
- Added 2026-10-22.

### Keep declined group favors from changing character preferences

- **Why:** group willingness and lasting character preferences both run before ordinary reply generation. A mixed request that ends with a refusal must leave character preferences alone.
- **What to do:** when combining the two features, skip preference updates on the group refusal path and test a declined request that also asks the character to pick a favorite.
- **Size:** Small. Added 2026-11-23.

### Calibrate the promotion bars from recorded data

- **Why:** `PROMOTION_MIN_IMPORTANCE` (2) and `PASSIVE_PROMOTION_MIN_IMPORTANCE` (3) were picked a priori. Every promotion decision is now recorded to `memory/metrics/promotion-YYYY-MM.jsonl`, so the bars can be set from what they actually dropped instead of intuition — a bar that's too high silently loses context whose value only shows up weeks later.
- **What to do:** after a few weeks of traffic, run `bun run promote:stats`. Read the passive counterfactual table (what each bar would keep) and the "chunks the bar dropped" tail. If dropped passive chunks look like things the bot should have remembered, lower `PASSIVE_PROMOTION_MIN_IMPORTANCE` to 2 in `.env` and re-check; if kept passive chunks are mostly noise, raise it. Update the defaults in `src/memory/promotion-policy.ts` once a bar proves itself.
- **Size:** Small (reading a report + an env change); the waiting is the cost.
- Added 2026-07-24.

### Confirm extraction quality held after the move to `gemini-3.6-flash`

- **Why:** background memory work (fact extraction, narrative updates, janitor) is pinned to a cheap model, and cheap background work is worthless if it starts storing garbage. The metrics now track parse failures, facts per chunk, validator-rejected facts, and empty extractions per model, and a daily check alerts the owner when a model degrades — but there is no *baseline* yet, so the first weeks of data are the baseline.
- **What to do:** run `bun run promote:stats` after a couple of weeks and record the per-model numbers here (or in the commit message) so the next model swap has something to be compared against. Spot-check a handful of episodes/facts in `memory/` by hand: the metrics catch a model that stops answering, not one that answers plausibly but wrong.
- **Size:** Small.
- Added 2026-07-24.

### Confirm recurring storage of external production snapshots

- **Why:** an external recovery drill verified snapshot contents. Continued protection depends on copying newly verified snapshots outside the runtime volume on a recurring basis.
- **What to do:** confirm the off-volume destination, schedule, retention and monitoring for every production instance. Run `bun run backup:verify` against a fresh external copy and keep instance details in private operational records.
- **Size:** Small once the external destination is known.
- Added 2026-11-17.
