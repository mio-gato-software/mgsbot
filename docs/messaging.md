# Messaging clients

One Bun process runs one client account. The client authenticates events and delivers replies. The shared engine handles conversation, memory, model selection, lookup, response planning and scheduling. Changing `CHAT_PROVIDER` changes the AI provider independently of the messaging client.

## Rapid messages

The queue collects up to ten consecutive live messages from one sender in the same chat, thread and reply target. Each compatible message restarts a five-second wait. The turn closes after five seconds of quiet, ten seconds from the first message, or when an incompatible event arrives, whichever comes first. The bot sees the messages in order and can give one response to the whole turn. Events already in progress stay separate. An explicit queue drain flushes pending messages immediately.

In Telegram, you can send a question and then a single photo, supported image file, video or video note while the queue is still waiting. The file ends the wait. Before any download, the classifier checks the text, file type, caption and reply context. If it confirms a connection, the bot receives the text and caption in order with the file. If the connection is unclear or classification fails, the two turns stay separate. A file sent alone starts processing without an extra wait. Albums and subsequent files stay separate.

Telegram also groups voice notes and addressed audio files. Uncaptioned voice notes can share a turn with text in DMs and replies to the same bot message. Mixed turns follow the stricter voice rules for dictated addresses and cannot take an additional attachment. Audio files remain reference material. Commands, forwarded messages, web links, other attachments and setup stay separate. Each original event keeps its own replay receipt.

## Catching up in Telegram groups

After startup or a polling failure, consecutive group texts sent before recovery can share one brief reply across speakers and reply targets in the same thread. Stickers do not interrupt the batch. The queue collects up to 100 updates for up to ten seconds, closing after 1.8 seconds of quiet or at the next incompatible update. Live messages, DMs, commands, forwards, links and media keep their ordinary handling. Pausing with `/off` or the sleep schedule does not create a backlog.

Each message keeps its own author, time and replay receipt. A mention or reply to the bot anywhere in the batch can prompt a response. Otherwise a model evaluates the exchange as a whole and can leave it unanswered. The bot uses bounded excerpts to summarize what still matters. The combined turn is text-only and cannot change tasks or preferences on anyone's behalf. Send such requests individually once the bot is online.

## Run a client

Install dependencies with `bun install --frozen-lockfile` and configure [one chat provider](../README.md#use-a-different-chat-provider). Run `bun run start --show-providers` to check feature availability offline. Choose a client with `--channel` or set `MESSAGING_CHANNEL` in the environment. The flag wins. Telegram remains the default.

| Command | Input | Delivery |
| --- | --- | --- |
| `bun run start --channel telegram` | Owner DM and optional group, including media and commands | Text, media, quotes, reactions, buttons, scheduled and proactive messages |
| `bun run start --channel console` | One local user, one line per message | Plain text, including scheduled and enabled proactive messages while running |
| `bun run start --channel whatsapp` | Signed Cloud API webhook, one authorized private sender | Plain text replies only, within 24 hours of an eligible incoming message |

Compiled binaries accept the same flags. See the [Telegram quick start](../README.md#quick-start-with-telegram) for token and access settings. The web setup wizard configures Telegram.

### Console

Start the console, type a message and press Enter. The first conversation sets up the character. Set `CONSOLE_USER_NAME` to change the displayed speaker name. End input with Ctrl+D to drain queued work and exit. Use a private terminal because any process with access to its standard input can act as the owner.

For a short test with the configured AI provider, skip character setup, long-term memory and scheduling.

```sh
printf 'Hello\n' | SIMPLE_ASSISTANT_MODE=true bun run start --channel console
```

This uses the configured AI service and can incur charges. For offline tests with simulated providers run `bun test tests/messaging-core.test.ts tests/whatsapp.test.ts`.

### WhatsApp Cloud API

Before connecting an account, check the [WhatsApp Business Solution Terms](https://www.whatsapp.com/legal/business-solution-terms) and [Business Messaging Policy](https://business.whatsapp.com/policy). The terms restrict some uses where a general-purpose AI assistant is the primary service. Confirm eligibility for the intended use and market before enabling the connection.

1. Configure a Meta app and a WhatsApp Business phone number. Keep secrets in the environment or the local ignored `.env` file.
2. Set `WHATSAPP_PHONE_NUMBER_ID` to the receiving phone number **ID** from Meta. Set `WHATSAPP_OWNER_USER_ID` to the exact authorized sender identifier. Digits select the incoming `from` field without a leading plus sign. A business-scoped identifier selects `from_user_id`. Changing either setting selects a different store.
3. Set `WHATSAPP_APP_SECRET` for signature verification, `WHATSAPP_ACCESS_TOKEN` for sending and a separate `WHATSAPP_VERIFY_TOKEN` for subscription verification. The port defaults to `WHATSAPP_PORT=8787`.
4. Start the client. Route a public HTTPS callback to `http://127.0.0.1:8787/webhook` through a reverse proxy on the same host. Preserve the verification query parameters, raw body and `X-Hub-Signature-256` header. Keep query strings, headers and message contents out of access logs.
5. [Verify the callback](https://developers.facebook.com/documentation/business-messaging/whatsapp/webhooks/create-webhook-endpoint) with the same verify token and subscribe the account to `messages`. Test with the authorized sender.

The adapter validates raw POST bodies with HMAC-SHA256 and limits them to 1 MiB. It ignores unrelated accounts, groups, non-text messages and expired events. Forwarded material stays separate from authored instructions. Replies use the [Graph API messages endpoint](https://developers.facebook.com/documentation/business-messaging/whatsapp/messages/send-messages) at version v27.0. A receipt records API acceptance only. There is no delivery or read-status tracking, template messaging, agenda, proactive outreach or owner alert delivery on this client.

## Storage and upgrades

The process resolves its roots before loading memory modules. The same relative suffix applies under `MEMORY_DIR` (default `./memory`) and `CHAT_LOG_DIR` (default `./logs`, when logging is enabled).

| Client | Relative suffix |
| --- | --- |
| Telegram | Original root |
| Console | `.channels/console` |
| WhatsApp | `.channels/whatsapp/<digest of account and owner>` |
| Custom client | `.channels/custom/<digest of channel name>` |

Keep one writer per store. For additional instances of the same client use separate roots. Each store has its own personality, facts, preferences, tasks, inbox and backup history. There is no automatic identity linking. A digest only determines a path. Protect the entire store, including `channel-directory.json`, which contains external identifiers.

Use the same selector for headless tools, for example `bun run profile:init --channel console` and `bun run profile:show --channel console`. Use `MESSAGING_CHANNEL` for maintenance scripts that read the environment directly.

Telegram keeps numeric chat keys, existing SQLite admissions and legacy `telegramMessageId` history. New history uses `messageId`. No bulk rewrite is required. Stop the previous process and verify a recent backup before upgrading. Each client snapshots its own root, excluding nested channel stores and the transient inbox. For rollback, stop the process, preserve the current store and restore the matching pre-upgrade snapshot following [storage maintenance](maintenance.md). Keep other channel directories intact and reconcile recent sends before resuming scheduled work. Restoring an old inbox can replay external effects.

## Implement another client

Start with [the console adapter](../src/adapters/console/index.ts) and the [channel contract](../src/contracts/channel.ts). A new text client needs an authenticated input source and a delivery implementation. It can run from its own entry point.

1. Set `MESSAGING_CHANNEL` to a unique channel name before importing runtime modules. Implement `MessagingAdapter` with opaque string account, owner and direct chat IDs plus an optional allowed group. Start with `textOnly` from [messaging.ts](../src/contracts/messaging.ts). Explicitly disable scheduled and proactive sends if the service forbids them.
2. Implement `canSend(target, purpose)` and `send(target, message, purpose, signal)`. Recheck time-sensitive policy immediately before sending. Respect cancellation and return a receipt on acceptance. Raise an error on failure. Only mark a rejection as definite if the provider proves the message was refused.
3. Construct `createMgsCore(adapter)`. Pass its `delivery` and a `start(health)` function to [startApplication](../src/bootstrap.ts) for startup, maintenance and shutdown. In `start`, await `engine.start(health)` before opening ingress. Return a runner exposing `size`, `task` and `stop`. Stop ingress before calling `engine.stop()`. A long-lived server can return `undefined` from `task()`. To expose the client through the bundled CLI, register its name and dynamic import in [index.ts](../index.ts).
4. Verify the transport before calling `engine.receive(message)`. Map original sender, chat type, stable message ID, timestamp in milliseconds and authorship. Use `transcript` only for the sender's own voice. Keep quoted material in `replyTo` and attachments in their reference fields. Download hooks must return dedicated temporary files safe for the engine to remove.
5. Acknowledge after `receive` resolves. It returns false for unauthorized messages and can throw on invalid input or storage failure. It waits for journal admission and queue capacity. Call `drain()` to await processing. The inbox deduplicates by account, chat and message, retains finished receipts for 48 hours and rechecks pending authorizations on restart. Interrupted sends are treated as uncertain to avoid automatic duplicates.

The [Telegram adapter](../src/adapters/telegram/index.ts) retains native polling, middleware, media handling, callbacks and numeric storage for compatibility. It maps turns into the same dispatch, conversation and delivery contracts. The legacy `src/conversation.ts` facade serves Telegram callers. Import [the engine](../src/core/engine.ts) for new clients.

Run `bun run check:architecture` to verify the shared modules have no transitive adapter or grammY dependency, including type-only imports. Add another transport SDK to that check when introducing one. The [channel probe](../tests/helpers/channel-probe.ts) exercises authorization, duplicate inputs, opaque IDs, attachments, restart and scheduled delivery.
