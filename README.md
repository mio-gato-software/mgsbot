# MGS Bot

MGS Bot is a self-hosted conversational assistant with a configurable character, long-term memory, reminders and research reports. Run one account per process. Telegram supports media and groups. The console and WhatsApp clients use the same conversation engine with separate stores.

[First install](#quick-start-with-telegram) · [Existing installation](#before-changing-an-existing-installation) · [Private settings](#configure-from-telegram) · [Providers](#choose-models-and-providers) · [Character](#profile-rules-and-character-image) · [Visual reactions](#configure-sarcastic-image-reactions) · [Scheduling](#schedule-messages) · [Troubleshooting](#diagnose-a-configuration)

## Before changing an existing installation

For an agent configuring a running bot, start by identifying **the working directory, channel, service environment and data root**. A second process using the same token or store can interfere with delivery and recovery.

1. Inspect the service definition locally. Determine whether it starts a source checkout, a release binary or a container. Run commands from the application's working directory. Use `--help` to inspect the executable without starting it. There is no `--version` flag.
2. Resolve the channel and store using the table below. Preserve the existing `.env`, private `.env.d/` settings, profile, rules and complete store. Before upgrades or migrations, stop the intended instance and make a verified private backup using the [deployment procedure](docs/deployment.md#upgrade-procedure).
3. Change the smallest relevant setting. Process environment values override `.env`, including values supplied by a service manager. Saved Telegram settings override both for fields explicitly set in chat. Use uppercase keys, one assignment per line and comments on separate lines. Restart after environment changes.
4. [Validate the configuration](#verify-without-starting-a-bot), then check the startup summary and a reply from the intended account. Report the selected channel, providers, settings changed and checks performed. Keep credentials, private IDs, messages, profiles and logs out of issue reports and commits.

### Select the right client and store

`--channel` overrides `MESSAGING_CHANNEL`. The default is `telegram`. Paths below are relative to `MEMORY_DIR`, which defaults to `./memory`. The same channel suffix applies to `CHAT_LOG_DIR`.

| Client | Command from source | Store | Capabilities |
| --- | --- | --- | --- |
| Telegram | `bun run start --channel telegram` | Original root | Owner DM, one optional group, media, commands, scheduled and proactive messages |
| Console | `bun run start --channel console` | `.channels/console` | Private terminal, one line per turn, text delivery while running. Ctrl+D drains and exits |
| WhatsApp | `bun run start --channel whatsapp` | `.channels/whatsapp/<account-and-owner-digest>` | Signed Cloud API webhook, one private sender, text replies within the 24-hour window |

Use the same channel for profile and rules commands, for example `bun run profile:show --channel console`. For standalone maintenance scripts set `MESSAGING_CHANNEL` explicitly. Changing WhatsApp account or owner selects another store. Follow the [WhatsApp setup and eligibility checklist](docs/messaging.md#whatsapp-cloud-api) for the five required values, HTTPS proxy, verification and subscription. The default listener is `127.0.0.1:8787/webhook`.

## Quick start with Telegram

Use **Bun 1.5.0** from [.bun-version](.bun-version). The runtime must include `Bun.Image`. On a fresh checkout, run the following in a POSIX shell.

```sh
git clone https://github.com/mio-gato-software/mgsbot.git
cd mgsbot
bun --version
bun install --frozen-lockfile
bun run check:architecture
umask 077
test -e .env || cp .env.sample .env
```

Edit the corresponding entries in `.env` locally. Replace all angle-bracket placeholders. This example gives the owner private access with a single AI key.

```dotenv
BOT_TOKEN=<token from @BotFather>
OWNER_USER_ID=<numeric Telegram user ID>
OPENAI_API_KEY=<OpenAI API key>
```

- Get the token from [@BotFather](https://t.me/BotFather). The owner ID is the human account's numeric ID. Leaving it empty disables DM access. Set `ALLOWED_GROUP_ID` to the exact signed group ID before inviting the bot. It leaves unauthorized groups.
- For a Google-only setup, replace the OpenAI line with `GOOGLE_API_KEY=<Google API key>`.
- For a [DeepSeek-only setup](#use-deepseek-flash), replace the OpenAI line with `DEEPSEEK_API_KEY=<DeepSeek API key>`.
- The optional Telegram wizard runs with `bun run start --setup`. It saves `.env` and exits. For [private setup](#configure-from-telegram) you can omit the AI key initially.
- Run `bun run start`. In the owner's DM, complete the first conversation or [prepare a profile](#profile-rules-and-character-image) before starting. Check `/help`, `/provider` and a short message. Restart once to verify that setup persists.

**Try the engine without Telegram.** With a platform key configured, the following makes a real, potentially billable text request. Console history is separate from Telegram.

```sh
printf 'Hello\n' | SIMPLE_ASSISTANT_MODE=true bun run start --channel console
```

**Other launch methods.** [Release binaries](https://github.com/mio-gato-software/mgsbot/releases) for Linux x64, macOS ARM64 and Windows x64 accept the same CLI flags and bundle the runtime. Run them from the directory containing `.env`. A published binary only includes changes in its release. From a checkout, `docker compose up -d --build` mounts `.env` read-only and persists `memory/`, `audios/` and `logs/`. Ensure those directories are writable by the container user. Mount any custom storage paths as well. Check `docker compose ps` for health.

## Verify without starting a bot

These commands inspect a source installation without polling Telegram or generating a reply. Profile and rule output can contain private instructions. Review it locally.

```sh
bun run start --help
bun run profile:show
bun run rules:show
bun run start --show-providers
```

Run the check in the intended process environment. It validates provider settings and reports the resolved choices. Credentials, account access to a model, channel delivery and webhook subscriptions still need a live check. For offline coverage with simulated transports, run `bun test tests/messaging-core.test.ts tests/whatsapp.test.ts tests/image-reactions.test.ts`.

## Configure from Telegram

Set `BOT_TOKEN` and `OWNER_USER_ID` on the server. With those two values alone, Telegram starts in setup mode. Open **/config** in the owner's private chat. Add one chat key and confirm to enable conversations. You can also open the menu while the bot is paused or before configuring its character.

- **¿Qué me falta?** checks local prerequisites and links to the relevant settings. With a working chat model, try “¿Qué me falta para que puedas enviarme notas de voz?” followed by “¿Y para entender las mías?”. The menu also works without AI. Diagnostics cannot verify account balance, model access or a credential's validity.
- **Imágenes programadas** checks the agenda, simple mode, image generation, timezone and sleep window together. Try “¿Qué me falta para recibir una imagen nueva cada mañana?” and “¿Y a las dos de la madrugada?”. Asking about setup does not request a delivery. The scheduler can generate a new image per occurrence. Repeated forwarding of a stored file is unsupported. Recurring schedules require explicit renewal after at most one calendar month.
- **Claves** or **/key** adds, replaces or removes credentials. Choose the provider, tap **Introducir clave**, then reply directly to that prompt with the value alone. The bot attempts to delete the incoming message. The key form bypasses the SQLite inbox, conversation history, chat logs and model calls. [Telegram cloud chats](https://telegram.org/faq#q-how-secure-is-telegram) lack end-to-end encryption. Use the server environment for secrets you want to keep off Telegram. Never paste credentials into ordinary messages, command arguments, model fields or the AI assistant.
- **Proveedores**, **Modelos**, **Voces** and **Funciones** let you choose individual settings. Try “Usa DeepSeek para el chat, Gemini para generar imágenes y activa el clima” in conversation or **Describir cambios**. The active chat provider, including a temporary `/provider` choice, explains the local checklist and drafts supported changes. Each of these can use an additional chat request. The model receives no key values from the settings store. Model names, voice IDs and keys use dedicated fields. Keep the platform automatic for OpenAI-first priority or explicitly select one before adding another key.
- **Revisar cambios** shows the proposed settings, missing dependencies and effective routes. Continue editing to combine changes. Only the confirmation button saves. Cancel, reopen /config or leave the draft idle for five minutes to discard it. On Linux and macOS the bot shuts down and starts again, which can interrupt active turns. Windows requires a manual restart. Changing embedding providers can incur re-indexing costs.
- **Restaurar valor del servidor** removes a chat override. **Quitar clave** disables an inherited key without changing the server file. **Ver ajustes guardados** also offers a reset of all chat overrides. The bot refuses to remove the last working configuration for chat. Server-only controls include account identity, access lists, network endpoints and filesystem paths.

Private Telegram settings take precedence over the process environment and `.env`. The bot stores them in a per-bot plaintext file under `.env.d/` with mode `0600` on Unix, separate from memory backups. Protect this directory like `.env`. See [deployment](docs/deployment.md) for recovery and Docker persistence.

## Choose models and providers

One chat key is enough. Choose a row from [the provider list](#use-a-different-chat-provider) and add its credentials. The wizard also accepts any of those keys. Blank key fields keep saved credentials. Expand **Optional provider choices** to assign features, or choose **Automatic** to remove a saved selector from `.env`.

1. The first configured provider in [catalog order](src/ai/catalog.ts) becomes the platform. The order is OpenAI, Gemini, DeepSeek, fal, OpenRouter, Anthropic, Azure, Alibaba and Fireworks.
2. Set `AI_PLATFORM` to keep a preferred platform when adding keys. For each feature the bot uses a compatible configured provider or leaves that feature unavailable.
3. Override just one feature with the settings below. Run `bun run start --show-providers` to verify the result. Remove old overrides to return to automatic selection. See [.env.sample](.env.sample) for individual model and voice settings.

When `AI_PLATFORM` is unset, the bot sends the owner a private startup alert on Telegram explaining the automatic choice, its priority and how to pin it. The console displays the same notice. WhatsApp permits replies only. Setting `AI_PLATFORM` silences this alert. Setting only `CHAT_PROVIDER` leaves the platform automatic and the alert identifies the separate chat choice.

**Upgrading with both OpenAI and Google keys** — Automatic selection now favors OpenAI. To keep Gemini as the platform, set `AI_PLATFORM=gemini`. To keep only existing Gemini vectors, set `EMBEDDING_PROVIDER=gemini` before restarting. Otherwise the provider change can trigger a billable memory rebuild. Explicit feature choices still win, including `TTS_PROVIDER` for a dedicated voice service.

| Feature | Environment settings | Default behavior |
| --- | --- | --- |
| Conversation | `CHAT_PROVIDER`, provider model variable | Follows the platform. OpenAI uses `OPENAI_MODEL=gpt-6.2-sol`, Gemini uses `GEMINI_MODEL=gemini-3.6-flash`, DeepSeek uses `deepseek-flash` |
| Memory extraction and other background work | `BACKGROUND_PROVIDER`, `BACKGROUND_MODEL` | Follows the platform. OpenAI uses `gpt-6-luna`. Other platforms use their chat model except fal, which uses `openai/gpt-6-luna`. Set `BACKGROUND_FALLBACK_TO_CHAT=false` to prevent ordinary fallback charges on the chat model |
| Intent and routing | `CLASSIFIER_PROVIDER`, `CLASSIFIER_MODEL` | DeepSeek uses Flash for structured decisions. Other platforms default to `openai-decisions` with an OpenAI key. Select `typesafe` with `TYPESAFE_API_KEY` for Jev. Richer interpretation can use generation models |
| Semantic search | `EMBEDDING_PROVIDER`, `EMBEDDING_MODEL`, `EMBEDDING_DIM` | OpenAI uses `text-embedding-3-large`, Gemini uses `gemini-embedding-2`. Both default to 768 dimensions. Changing these can trigger a billable rebuild at startup. Review `AUTO_REEMBED` first |
| Photo analysis and PDFs | `VISION_PROVIDER`, `VISION_MODEL`, `DOCUMENT_PROVIDER`, `DOCUMENT_MODEL` | Photos go straight to chat when the selected vision provider and model match. Otherwise chat receives a description. PDF adapters support OpenAI, Gemini, DeepSeek, fal, OpenRouter and Anthropic. YouTube analysis requires Gemini and `GOOGLE_API_KEY` |
| Telegram videos and video notes | `VIDEO_PROVIDER`, `VIDEO_MODEL`, `VIDEO_MAX_DURATION_SECONDS` | [Analyze clips](#analyze-telegram-videos) with OpenAI GPT-6.3 Astra or Gemini, independently of chat and photo analysis |
| Speech recognition | `STT_PROVIDER` | Selects the platform first, then OpenAI, Gemini, DeepSeek, fal, Lemonfox. Skips DeepSeek for unsupported MIME types or files over 8 MiB. Explicit selection restricts uploads to one provider |
| Voice replies | `TTS_PROVIDER` | Automatic priority is OpenAI, ElevenLabs, Inworld, Lemonfox, fal, Cartesia. Check voice IDs in the sample |
| Generated photos | `IMAGE_PROVIDER` | OpenAI, Gemini or fal. OpenAI defaults to `gpt-image-2.6-sunburst`. [Visual reactions](#configure-sarcastic-image-reactions) require direct OpenAI |

### Analyze Telegram videos

Send a Telegram video or round video note in a private chat. Add a caption or reply to the original clip with a question. Each explicit reply can trigger a new analysis and charge. In a group, mention the bot in the caption or reply to a bot message with the clip. You can also point back to your own clip when the bot asks which one you meant. Passive posts contribute only a marker and any caption. Simple mode skips media.

Set `VIDEO_PROVIDER=openai` with `OPENAI_API_KEY` for [GPT-6.3 Astra](https://developers.openai.com/api/docs/guides/tools-video-understanding), or `VIDEO_PROVIDER=gemini` with `GOOGLE_API_KEY` for [Gemini](https://ai.google.dev/gemini-api/docs/video-understanding). Leave `VIDEO_MODEL` unset to use `gpt-6.3-astra` or `gemini-3.6-flash` respectively. You can override the Gemini default with a video-capable model. Automatic selection follows a compatible platform, then available OpenAI and Google keys in that order. A failed analysis stays with the selected provider. YouTube links still use Gemini separately.

Clips are limited to 20 MiB and 300 seconds (five minutes) by default. Set `VIDEO_MAX_DURATION_SECONDS` to a positive integer to change the duration limit. The bot processes the MP4 in memory. It sends Gemini inline data or uploads a temporary file for OpenAI hosted video reads, requests deletion after analysis and sets a one-hour expiry. The chat provider receives text notes about the images and audio. Those notes can enter conversation history. Only the user's own caption or text reply can authorize agenda changes.

### Use DeepSeek Flash

With only `DEEPSEEK_API_KEY` set, Flash handles conversations, structured decisions, background memory work, [photos](https://api-docs.deepseek.com/guides/vision/) and [PDFs](https://api-docs.deepseek.com/guides/document_parsing/). Remove an old `DEEPSEEK_MODEL` override or set it to `deepseek-flash`. If Flash reports that the entire PDF is unreadable, the bot retries once with text-only parsing. This can incur a second charge. It requests deletion of each upload after analysis and sets a one-hour expiration. [Voice transcription](https://api-docs.deepseek.com/guides/asr/) accepts Ogg Opus or 16-bit PCM WAV up to 120 seconds and 8 MiB.

Memory retrieval still uses text, participants and dates. Vector search and similarity-based deduplication pause without an embedding provider. Existing vectors stay on disk. When you add a provider, review `AUTO_REEMBED` before restarting. Image generation and editing, voice replies, Telegram video analysis and YouTube analysis require other providers.

For a mixed installation, configure the corresponding keys and set only the overrides you need. This example keeps Flash for chat, decisions and PDF analysis, sends photos to Gemini, generates images with fal and uses OpenAI for embeddings.

```dotenv
AI_PLATFORM=deepseek
VISION_PROVIDER=gemini
IMAGE_PROVIDER=fal
EMBEDDING_PROVIDER=openai
```

With `AI_PLATFORM=deepseek`, image generation and embeddings default to an available OpenAI or Gemini key in that order. If neither is configured, a fal key enables image generation. To use Flash for decisions on a different platform, set `CLASSIFIER_PROVIDER=deepseek`. For background tasks alone, set `BACKGROUND_PROVIDER=deepseek`. Both DeepSeek paths use Flash independently of the chat model.

### Use a different chat provider

Every row supports chat, background work and decisions. Image input requires a vision-capable model on that account. Azure needs the URL and name of an available deployment. For example, use `AI_PLATFORM=openai` and `CHAT_PROVIDER=openrouter` to keep OpenAI for image generation while sending conversations through OpenRouter.

| `CHAT_PROVIDER` | Required credentials | Model override |
| --- | --- | --- |
| `gemini` | `GOOGLE_API_KEY` | `GEMINI_MODEL` |
| `openai` | `OPENAI_API_KEY` | `OPENAI_MODEL` |
| `anthropic` | `ANTHROPIC_API_KEY` | `ANTHROPIC_MODEL` |
| `openrouter` | `OPENROUTER_API_KEY` for direct access, or `OPENROUTER_TRANSPORT=fal` with `FAL_API_KEY` | `OPENROUTER_MODEL` |
| `azure` | `AZURE_API_KEY` and `AZURE_ENDPOINT` | `AZURE_MODEL` |
| `alibaba` | `DASHSCOPE_API_KEY` | `DASHSCOPE_MODEL` |
| `fireworks` | `FIREWORKS_API_KEY` | `FIREWORKS_MODEL` |
| `deepseek` | `DEEPSEEK_API_KEY` | `DEEPSEEK_MODEL` |
| `fal` | `FAL_API_KEY` | `FAL_MODEL` |

In Telegram, `/provider <name> [model]` switches conversation replies until restart. Other provider choices stay in effect.

## Profile, rules, and character image

For a headless setup run `bun run profile:init` and `bun run rules:init`. These create missing templates. Avoid `--force` on an existing installation. Binaries use `--init-profile`, `--init-rules`, `--show-profile` and `--show-rules`.

A valid `bot_profile.json` in the selected store takes precedence over the chat-created `bot_config.json`. The four identity fields are required. Language accepts `es` or `en` and defaults to `es`.

```json
{
  "botName": "Luna",
  "birthYear": 1995,
  "gender": "mujer",
  "personality": "Curiosa, cercana y de humor seco. Sabe cuándo dejar la broma.",
  "language": "es"
}
```

Check that `profile:show` reports the intended source and `Configured: yes`. Profile reads can be cached for a minute. `bun run profile:sync` explicitly copies the manual profile into `bot_config.json`. A manual profile works without that copy.

Edit `bot_rules.json` to set arrays of strings named `customInstructions`, `styleRules`, `relationshipRules`, `groupRules` and `newPersonRules`. Rules are read for each conversation. Use the profile for identity and the rules for behavior. [Adaptive traits and lasting preferences](docs/adaptive-personality.md) can be disabled separately with `ENABLE_ADAPTIVE_PERSONALITY=false` and `ENABLE_CHARACTER_PREFERENCES=false`.

In character mode, group tags, direct replies and calls by name reach the model even when the best response is silence. The model uses the recent exchange and `groupRules` to decide whether to join, answer, react or decline. It can let a conversation end or ignore repeated pressure while still answering a short clarification. Remove any custom rule requiring an acknowledgment on every mention if you want this behavior. Private conversations omit `groupRules`.

For character photos, add `base.png`, `base.jpg` or `base.jpeg` to the store. The bot treats selfies as portraits of its character in the requested scene. It can talk about a portrait in character and answer honestly if asked whether the scene actually happened. The normal schedule allows a weekly photo. In the owner's DM, `/allowphotorequest` grants one request and `/allowphotorequest group` targets the group. `FULL_ACCESS_MODE=true` enables unrestricted photo requests. A user can also ask for an edit to an attached photo or refer to a recent one.

### Configure sarcastic image reactions

In Telegram, select `IMAGE_PROVIDER=openai`, set `OPENAI_API_KEY` and keep simple mode off. Merge this property into the existing `bot_rules.json`. New templates leave the feature disabled.

```json
{
  "imageReactions": {
    "enabled": true,
    "when": "Cuando te manden una foto, un meme o un GIF para burlarse de ti. Ignora bromas sobre otras personas y fotos normales.",
    "style": "Sarcasmo seco y juguetón. Una ceja levantada, aplauso lento, estilo de caricatura editorial, sin insultos.",
    "format": "image",
    "cooldownMinutes": 30,
    "useCharacter": "auto"
  }
}
```

- **Trigger and style.** The conversation model interprets `when` in context. Describe the situation and exclusions. Use `style` for tone, art direction and gestures. Both fields require 1–1,500 characters.
- **Group context.** A meme teasing the bot about its favorite team can qualify even when a report is scheduled in that chat. Asking for the actual score still requires verification. Explicit requests for a saved report take priority over a visual reaction.
- **Character choice.** New templates use `"auto"`. The model decides for each still or GIF whether showing the character adds to the joke. It might show the bot taking a theatrical bow after a bad prediction, or use a melting trophy for a standalone gag. Without a base image, automatic reactions use a standalone scene. Set `useCharacter` to `true` to require the reference or `false` to never use it. Existing rules that omit this field keep the previous behavior of `false`.
- **Output.** The default `image` produces a still. Choose `gif` for a 512×512 loop of nine frames at 200 ms each. This requires [OpenAI GIF access](https://developers.openai.com/api/docs/guides/image-generation#generate-animated-gif-output) with `gpt-image-2.6-sunburst` or `gpt-image-2.6-flare`. Generation failures use the model's text alternative.
- **Cooldown.** Set a positive whole number of minutes. All participants and both formats share one interval per chat, persisted across restarts. An attempt reserves the interval before generation, even on failure. Successful delivery starts a full interval from delivery. Ten qualifying images in that window can produce at most one visual reaction. Ordinary replies and explicit photo permissions are independent.
- **Incoming animation.** When available on the bot's PATH, optional FFmpeg samples up to six frames from the first six seconds. For GIF documents, the bot can also extract a still with Bun. If decoding is unavailable it uses Telegram's preview or the available caption. A short visual joke can escape detection. The distributed Docker image does not install FFmpeg.
- **Check.** Inspect `bun run rules:show`, then try an ordinary photo and a teasing meme. In groups, reply directly to the bot or mention it. Passive group observation never initiates a reaction. To disable this feature, set `enabled` to `false`.

## Schedule messages

Set `BOT_TIMEZONE` to an IANA name before creating tasks. The default is `America/Santo_Domingo`. The sleep window is 23:30–06:00 in bot time and affects group participation and scheduled sends. Set `ENABLE_SLEEP_SCHEDULE=false` for round-the-clock operation.

| Goal | Configuration and verification |
| --- | --- |
| Explicit reminders and research | `ENABLE_COMMITMENTS` defaults on for Telegram and console. Ask “Remind me tomorrow at 9 to return the books”, then ask what is scheduled. Check the confirmed time and end date |
| Recurring reports | Daily and weekly schedules run for up to one calendar month. Renew explicitly. One-time reminders can be further ahead. Each chat supports 10 live tasks and 20 standing preferences |
| Shared group tasks | Creator and owner can manage entries. `ALLOW_GROUP_TASK_EDITS=true` extends task management to the allowed group. Preferences stay creator or owner controlled |
| Conditional action on a report | Stop the instance before `bun run behaviors:configure config.json`. Use the [agenda guide](docs/agenda-and-preferences.md) for the schema, finite watches, sources and delivery recovery |
| Follow up on a mentioned plan | Opt in with `ENABLE_FOLLOW_UPS=true` |
| Occasional owner check-ins | Opt in with `ENABLE_CHECK_INS=true`. `CHECK_INS_PER_WEEK` defaults to 2. Silence reduces frequency |

The process must be running to deliver messages. Scheduled workers check every 30 seconds. Occurrences over an hour late are skipped. After uncertain delivery, check the owner alert before scheduling a replacement.

## Web, weather and ongoing events

- **Add a specialized data source.** [HTTP tool plugins](docs/tool-plugins.md) provide optional public lookups for selected chats, reports and event watches. Install trusted manifests through `PLUGINS_DIR` and restart.
- **Read a public link.** Direct reading works without a search key. `ENABLE_WEB_READING` controls page lookups. `BROWSERBASE_API_KEY` enables Browserbase. For JavaScript pages use `BROWSER_PROVIDER=browserbase` or [a local browser](docs/local-browser.md) with `BROWSER_PROVIDER=local`. Select `none` to disable rendering.
- **Search or check live facts.** Set `BRAVE_API_KEY` and leave `ENABLE_WEB_SEARCH=true`. For an event in progress the bot silently looks up fresh sources before answering, including follow-up opinions. The chat model's reply is delivered as written, without a second model approving it, so a missing detail is explained in the reply itself. Tracking ends on restart, replacement, a question about the final outcome or the fixed `ONGOING_EVENT_TIMEOUT_MINUTES` deadline (default 360, range 1–1440). There is no polling between questions. A chat can compare up to three recent reports retained in memory during tracking. Comparisons refer only to earlier reports. Current progress and final results require fresh evidence.
- **Ask about standings.** The bot looks up current standings separately from live scores. It is instructed to explain provisional positions from a dated table and to require evidence before claiming a team has clinched a berth or been eliminated. Asking it to retry a failed question about a report keeps the original question. Asking for the report again runs the saved task.
- **Control usage.** `WEB_SEARCH_DAILY_LIMIT` and `WEB_READ_DAILY_LIMIT` default to 60 each. With search configured, set `ENABLE_NEWS_CONTEXT=false` to skip ambient headlines and `ENABLE_GROUP_NEWS=false` to disable weekly group posts. Set both if you want search only on demand.
- **Set local weather.** Open-Meteo needs no key. Use `WEATHER_CITY` and optional `WEATHER_COUNTRY`, or set both `WEATHER_LATITUDE` and `WEATHER_LONGITUDE`. Coordinates take precedence. `ENABLE_WEATHER_LOOKUP=false` turns off requested forecasts while ambient weather remains separate. See [weather examples](docs/weather.md).

## Diagnose a configuration

| Symptom | First check |
| --- | --- |
| Setup repeats or memory looks empty | Compare working directory, channel, `MEMORY_DIR` and `profile:show`. Keep the original store intact |
| Replies stop | Check the owner DM with `/on`. `/off` persists across restarts. Check group ID, sleep hours and the selected store's `runtime-health.json` |
| Several messages get one reply | Telegram groups up to ten compatible live messages until five seconds of quiet or ten seconds total. A photo or video can complete a pending text turn. See [rapid messages](docs/messaging.md#rapid-messages) |
| No voice, photos, agenda or lasting memory | Check `SIMPLE_ASSISTANT_MODE`. It keeps recent conversation in RAM and disables these features. Operational files and lookup budgets remain. `ENABLE_TUTOR_MODE=true` separately selects English practice and transcription |
| Wrong model or unexpected costs | Check service overrides, key capitalization, `/provider` and the startup summary. Run `bun run memory:stats` for measured usage and embedding cache hits, and `bun run promote:stats` for memory extraction decisions |
| A reminder was missed | Verify access, saved timezone, pause state, expiry and owner alerts. Review the [agenda recovery guide](docs/agenda-and-preferences.md) before editing state |
| A backup or store validation fails | Preserve the files and follow [maintenance and recovery](docs/maintenance.md). Startup verifies a daily backup before migrations. Verify a restored snapshot with `bun run backup:verify /path/to/snapshot` |

### Data and maintenance

Keep one writer per store. Preserve the entire data root, including the Telegram admission journal `update-inbox.sqlite`, across upgrades. The daily snapshots exclude this journal to avoid stale replay. Keep independent backups outside the volume. The owner can inspect permanent facts with `/memories`, search with `/memories <text>` and retire one with `/memories forget <id>`. Daily chat logs are opt-in with `ENABLE_CHAT_LOG=true`. Retention defaults to 30 days.

For source changes, read [AGENTS.md](AGENTS.md) and [TODO.md](TODO.md). Use `bun run dev` for watch mode. Run `bun run lint:fix`, `bun run typecheck`, `bun run check:architecture` and `bun test` before delivery. Release binaries and Docker use native AOT compilation. Run `bun run build` on the target platform or `bun run benchmark:aot` for a [memory and timing comparison](docs/deployment.md#native-builds-and-performance). See [deployment and upgrades](docs/deployment.md) for release assets, verification and rollback.

Forks are welcome. This project is closed to contributions. [MIT license](LICENSE)
