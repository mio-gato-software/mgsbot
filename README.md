# MGS Bot

MGS Bot is a self-hosted conversational assistant with a configurable character, long-term memory, reminders and research reports. Run one account per process. Telegram supports media and groups. The console and WhatsApp clients use the same conversation engine with separate stores.

[First install](#quick-start-with-telegram) · [Existing installation](#before-changing-an-existing-installation) · [Providers](#choose-models-and-providers) · [Character](#profile-rules-and-character-image) · [Visual reactions](#configure-sarcastic-image-reactions) · [Scheduling](#schedule-messages) · [Troubleshooting](#diagnose-a-configuration)

## Before changing an existing installation

For an agent configuring a running bot, start by identifying **the working directory, channel, service environment and data root**. A second process using the same token or store can interfere with delivery and recovery.

1. Inspect the service definition locally. Determine whether it starts a source checkout, a release binary or a container. Run commands from the application's working directory. Use `--help` to inspect the executable without starting it. There is no `--version` flag.
2. Resolve the channel and store using the table below. Preserve the existing `.env`, profile, rules and complete store. Before upgrades or migrations, stop the intended instance and make a verified private backup using the [deployment procedure](docs/deployment.md#upgrade-procedure).
3. Change the smallest relevant setting. Process environment values override `.env`, including values supplied by a service manager. Use uppercase keys, one assignment per line and comments on separate lines. Restart after environment changes.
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

Use **Bun 1.4.2** from [.bun-version](.bun-version). The runtime must include `Bun.Image`. On a fresh checkout, run the following in a POSIX shell.

```sh
git clone https://github.com/mio-gato-software/mgsbot.git
cd mgsbot
bun --version
bun install --frozen-lockfile
bun run check:architecture
umask 077
test -e .env || cp .env.sample .env
```

Edit the corresponding entries in `.env` locally. Replace all angle-bracket placeholders. This example gives the owner private access and makes the OpenAI platform explicit.

```dotenv
BOT_TOKEN=<token from @BotFather>
OWNER_USER_ID=<numeric Telegram user ID>
ALLOWED_GROUP_ID=
OPENAI_API_KEY=<OpenAI API key>
AI_PLATFORM=openai
BOT_TIMEZONE=America/Santo_Domingo
```

- Get the token from [@BotFather](https://t.me/BotFather). The owner ID is the human account's numeric ID. Leaving it empty disables DM access. Set `ALLOWED_GROUP_ID` to the exact signed group ID before inviting the bot. It leaves unauthorized groups.
- For a Google-only setup, set `GOOGLE_API_KEY` and `AI_PLATFORM=gemini` and leave the OpenAI key empty. At least one of these two platform keys is required even with another chat provider.
- The optional Telegram wizard runs with `bun run start --setup`. It saves `.env` and exits. Provision credentials before starting a headless service.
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
bun -e '
  import { validateProviderConfiguration, formatProviderStartupSummary } from "./src/provider-options.ts"
  const { errors, warnings } = validateProviderConfiguration()
  for (const message of warnings) console.warn(message)
  if (errors.length) {
    for (const message of errors) console.error(message)
    process.exit(1)
  }
  console.log(formatProviderStartupSummary().join("\n"))
'
```

Run the check in the intended process environment. It validates provider settings and reports the resolved choices. Credentials, account access to a model, channel delivery and webhook subscriptions still need a live check. For offline coverage with simulated transports, run `bun test tests/messaging-core.test.ts tests/whatsapp.test.ts tests/image-reactions.test.ts`.

## Choose models and providers

Use [.env.sample](.env.sample) for the complete setting names. Defaults come from [platform resolution](src/ai/platform.ts) and [provider validation](src/provider-options.ts). If both platform keys are present, Gemini wins unless `AI_PLATFORM` is set. Explicit settings for a particular feature take priority.

| Feature | Settings | Selection and important defaults |
| --- | --- | --- |
| Conversation | `CHAT_PROVIDER`, provider model variable | Follows the platform. OpenAI uses `OPENAI_MODEL=gpt-6.2-sol`, Gemini uses `GEMINI_MODEL=gemini-3.6-flash` |
| Memory extraction and other background work | `BACKGROUND_PROVIDER`, `BACKGROUND_MODEL` | Follows the platform. OpenAI uses `gpt-6-luna`. Also supports `fal`. Set `BACKGROUND_FALLBACK_TO_CHAT=false` to prevent ordinary fallback charges on the chat model |
| Intent and routing | `CLASSIFIER_PROVIDER`, `CLASSIFIER_MODEL` | Supported classifications default to `openai-decisions` with an OpenAI key. Select `typesafe` with `TYPESAFE_API_KEY` for Jev. Richer interpretation can use generation models |
| Semantic search | `EMBEDDING_PROVIDER`, `EMBEDDING_MODEL`, `EMBEDDING_DIM` | OpenAI uses `text-embedding-3-large`, Gemini uses `gemini-embedding-2`. Both default to 768 dimensions. Changing these can trigger a billable rebuild at startup. Review `AUTO_REEMBED` first |
| Photo analysis and PDFs | `VISION_PROVIDER`, `DOCUMENT_PROVIDER` | OpenAI or Gemini. Chat providers with inline vision can receive photos directly. YouTube analysis requires Gemini and `GOOGLE_API_KEY` |
| Speech recognition | `STT_PROVIDER` | Tries configured platform keys in platform order, followed by fal and Lemonfox. An explicit provider selects only that one |
| Voice replies | `TTS_PROVIDER` | Automatic priority is ElevenLabs, Inworld, Lemonfox, OpenAI. Cartesia and fal require explicit selection. Check voice IDs in the sample |
| Generated photos | `IMAGE_PROVIDER` | OpenAI, Gemini or fal. OpenAI defaults to `gpt-image-2.6-sunburst`. [Visual reactions](#configure-sarcastic-image-reactions) require direct OpenAI |

### Use a different chat provider

Keep the platform key for supporting features. Add the credentials in the middle column and choose a model available to that account. For example, use `AI_PLATFORM=openai` and `CHAT_PROVIDER=openrouter` to keep OpenAI for image generation while sending conversations through OpenRouter.

| `CHAT_PROVIDER` | Additional settings | Model override |
| --- | --- | --- |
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

For character photos, add `base.png`, `base.jpg` or `base.jpeg` to the store. The normal schedule allows a weekly photo. In the owner's DM, `/allowphotorequest` grants one request and `/allowphotorequest group` targets the group. `FULL_ACCESS_MODE=true` enables unrestricted photo requests. A user can also ask for an edit to an attached photo or refer to a recent one.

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

- **Read a public link.** Direct reading works without a search key. `ENABLE_WEB_READING` controls page lookups. `BROWSERBASE_API_KEY` enables Browserbase. For JavaScript pages use `BROWSER_PROVIDER=browserbase` or [a local browser](docs/local-browser.md) with `BROWSER_PROVIDER=local`. Select `none` to disable rendering.
- **Search or check live facts.** Set `BRAVE_API_KEY` and leave `ENABLE_WEB_SEARCH=true`. For an event in progress the bot silently checks fresh sources before answering, including follow-up opinions. It can report uncertainty. Tracking ends on restart, replacement, confirmed completion or the fixed `ONGOING_EVENT_TIMEOUT_MINUTES` deadline (default 360, range 1–1440). There is no polling between questions.
- **Control usage.** `WEB_SEARCH_DAILY_LIMIT` and `WEB_READ_DAILY_LIMIT` default to 60 each. With search configured, set `ENABLE_NEWS_CONTEXT=false` to skip ambient headlines and `ENABLE_GROUP_NEWS=false` to disable weekly group posts. Set both if you want search only on demand.
- **Set local weather.** Open-Meteo needs no key. Use `WEATHER_CITY` and optional `WEATHER_COUNTRY`, or set both `WEATHER_LATITUDE` and `WEATHER_LONGITUDE`. Coordinates take precedence. `ENABLE_WEATHER_LOOKUP=false` turns off requested forecasts while ambient weather remains separate. See [weather examples](docs/weather.md).

## Diagnose a configuration

| Symptom | First check |
| --- | --- |
| Setup repeats or memory looks empty | Compare working directory, channel, `MEMORY_DIR` and `profile:show`. Keep the original store intact |
| Replies stop | Check the owner DM with `/on`. `/off` persists across restarts. Check group ID, sleep hours and the selected store's `runtime-health.json` |
| Several messages get one reply | Telegram groups compatible bursts of up to ten parts after 1.8 seconds of quiet or ten seconds total. Photos stay separate. See [rapid messages](docs/messaging.md#rapid-messages) |
| No voice, photos, agenda or lasting memory | Check `SIMPLE_ASSISTANT_MODE`. It keeps recent conversation in RAM and disables these features. Operational files and lookup budgets remain. `ENABLE_TUTOR_MODE=true` separately selects English practice and transcription |
| Wrong model or unexpected costs | Check service overrides, key capitalization, `/provider` and the startup summary. Run `bun run memory:stats` for measured usage and embedding cache hits, and `bun run promote:stats` for memory extraction decisions |
| A reminder was missed | Verify access, saved timezone, pause state, expiry and owner alerts. Review the [agenda recovery guide](docs/agenda-and-preferences.md) before editing state |
| A backup or store validation fails | Preserve the files and follow [maintenance and recovery](docs/maintenance.md). Startup verifies a daily backup before migrations. Verify a restored snapshot with `bun run backup:verify /path/to/snapshot` |

### Data and maintenance

Keep one writer per store. Preserve the entire data root, including the Telegram admission journal `update-inbox.sqlite`, across upgrades. The daily snapshots exclude this journal to avoid stale replay. Keep independent backups outside the volume. The owner can inspect permanent facts with `/memories`, search with `/memories <text>` and retire one with `/memories forget <id>`. Daily chat logs are opt-in with `ENABLE_CHAT_LOG=true`. Retention defaults to 30 days.

For source changes, read [AGENTS.md](AGENTS.md) and [TODO.md](TODO.md). Use `bun run dev` for watch mode. Run `bun run lint:fix`, `bun run typecheck`, `bun run check:architecture` and `bun test` before delivery. See [deployment and upgrades](docs/deployment.md) for release assets, verification and rollback.

Forks are welcome. This project is closed to contributions. [MIT license](LICENSE)
