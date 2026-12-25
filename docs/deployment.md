# Standalone deployment and upgrades

The public repository documents the application, not a particular operator's infrastructure. Host addresses, SSH aliases, account names, instance names, backup inventories, process IDs and production conversations belong in private operator records outside version control. The root `deploy-notes/` and `deploy-backups/` directories are ignored for that purpose.

Run `sh scripts/check-private-files.sh` from the repository root after staging changes and before pushing. It checks the Git index against the repository ignore rules. CI runs the same check. Review outgoing diffs for personal information and credentials in tracked files.

## Installation layout

Docker excludes local dotenv files and private runtime and deployment directories from its build context. Provide configuration and state through runtime mounts.

Run the executable from the installation directory containing its `.env` and persistent data. Relative paths resolve from that working directory. `MEMORY_DIR` can select a separate data root. Save an empty allowed group in the setup wizard to disable group access on restart. Give each instance its own directory, credentials, data and service; in-process locks do not coordinate multiple bot processes against one store.

Environment values supplied by the service or shell take precedence over `.env`. Telegram applies saved owner overrides last, including intentional blanks. A valid Telegram token and owner ID allow [private first-key setup](../README.md#configure-from-telegram). An explicit `--setup` saves the configuration and exits so it can take effect at the next start.

For chat configuration, give the service exclusive write access to `.env.d/` in its working directory. The supplied Compose file persists it in the `private-settings` volume. Back it up separately with restricted permissions. Do not remove this volume during upgrades. The file is bound to the Telegram bot ID and owner. Before changing owners, stop the service, move its private settings file to secure storage and provision the new owner separately. To recover from broken overrides, stop the instance, move that file aside, check the server configuration with `--show-providers` and restart. Restore the file only for the matching account and owner.

A headless installation can use `memory/bot_profile.json` and `memory/bot_rules.json`; absence of `bot_config.json` is normal in that configuration. Preserve existing profiles and memory during upgrades instead of initializing replacements. See the [README](../README.md#profile-rules-and-character-image) for first-time setup and [maintenance guide](maintenance.md) for recovery.

In the examples below, `mgsbot.service` is a generic service name. Substitute the actual service only in your private deployment configuration. The commands assume a user-level systemd unit; system-level services use the system manager instead.

```bash
systemctl --user show mgsbot.service \
  -p WorkingDirectory -p ExecStart -p FragmentPath \
  -p ActiveState -p MainPID -p NRestarts
```

## Release assets

[GitHub Releases](https://github.com/mio-gato-software/mgsbot/releases) publishes `mgsbot-linux` for Linux x64, `mgsbot-macos` for macOS ARM64 and `mgsbot-windows.exe` for Windows x64. Rename the asset to the executable name expected by your service. The binaries do not require Bun on the target machine.

Weather queries are included from [v1.0.66](https://github.com/mio-gato-software/mgsbot/releases/tag/v1.0.66), alongside the agenda and browser-backed research. Chained search/page/weather queries with up to four batches per turn are included from [v1.1.0](https://github.com/mio-gato-software/mgsbot/releases/tag/v1.1.0). Set the installation's reference location as described in [weather configuration](weather.md); that setting does not establish a participant's location.

Pushing source to `main` does not publish a release. The tag-triggered release workflow validates the source and builds all three assets before publication. An updater that queries `https://api.github.com/repos/mio-gato-software/mgsbot/releases/latest` receives the latest published release, not untagged source changes.

## Native builds and performance

The release workflow and Docker use Bun 1.5 [ahead-of-time compilation](https://bun.com/docs/compiler/aot). Bun marks AOT as experimental. The release workflow builds on three native runners. A failure in any platform's tests, compilation or benchmark blocks publication. The job with release write access verifies that all three executables are present before publishing.

| Runner | Target | Release asset |
| --- | --- | --- |
| `ubuntu-24.04` | Linux x64 | `mgsbot-linux` |
| `macos-15` | macOS ARM64 | `mgsbot-macos` |
| `windows-2025` | Windows x64 | `mgsbot-windows.exe` |

Run **Actions → Release → Run workflow** to build, test and compare the three platforms without publishing. Only a `v*` tag push publishes a release. Each runner uploads its own AOT executable. The temporary comparison binary is never eligible for upload or deployment.

### Building locally

Install development dependencies with `bun install --frozen-lockfile`. Use `bun run build` for the current host or `bun run build:aot` to write a separate executable under `dist/`. Both use the same AOT options. Run `bun run build:linux` on Linux x64. Bun rejects a cross-platform target. Use the native runner for another OS or architecture.

```sh
bun run typecheck
bun test --aot --timeout 20000
bun run build:aot
./dist/mgsbot-aot --help
./dist/mgsbot-aot --show-providers
```

The executable loads configuration at runtime. Keep credentials, profiles, memory, HTTP plugin manifests and media files in the installation directory or their configured locations. Docker compiles in a build stage and runs the native executable as the unprivileged `bun` user. Its health probe runs `mgsbot --healthcheck` against the selected channel's heartbeat and exits without starting a second bot.

### Reading the benchmark

Each native job writes a table to the GitHub Actions run summary. Run `bun run benchmark:aot` to reproduce it locally. This builds the AOT executable under `dist/` and the previous JIT format in a temporary directory using the same Bun version and source. The script deletes the comparison binary and disposable stores on exit. Windows measurements use PowerShell 7 (`pwsh`).

- Build time includes one compilation per format and excludes dependency installation. File sizes use MiB.
- Each format runs five times in alternating order. The table reports medians for elapsed time from process launch to the first reply, time to process 500 turns after 100 warm-up turns and resident memory at the end of those turns (working set on Windows).
- The workload uses the console in simple mode with fixed replies from a loopback server. The script checks that every reply arrives and the bot exits cleanly. Compare results within each runner. Host load and filesystem speed affect timings. These measurements cannot predict real provider latency or memory growth over days.
- Percentage change is relative to the JIT measurement. Negative values mean a smaller binary, less time or less memory.

### Compatibility

- AOT checks reachable TypeScript and can take longer to build. Keep the full typecheck. The compiler warns about a dynamic worker in grammY's optional distribution helper, optional terminal colors in `debug` and patterns compiled at runtime. The current Telegram runner uses `run` and `sequentialize`. Recheck packaging before adding worker threads. Code generated at runtime, including optimized Zod validators, can run more slowly.
- **Production defaults.** [Bun 1.5](https://bun.com/blog/bun-v1.5#upgrading-to-1-5) defaults builds and ordinary `Bun.serve()` launches to production. The setup wizard and WhatsApp webhook use loopback and explicit handlers. Use `bun run dev` for watch mode. The bot reads its own logging level at runtime so `NODE_ENV=development` and `LOG_LEVEL` still work in compiled builds.

## Upgrade procedure

1. Identify the intended release or source commit. Validate a source build with lint, typecheck and tests. Record source identity and the executable's SHA-256 in private deployment notes; builds made with different Bun versions or flags can have different hashes.
2. Download or copy the executable to a staging filename in the installation directory. Compare the complete file's SHA-256 with the expected build hash or GitHub asset digest after transfer finishes. Run `--help`, which exits without polling. There is no `--version` flag; an unknown flag can start the application.
3. Stop only the intended service and confirm its main PID is zero. With restrictive permissions, back up the executable, service definition, `.env`, `.env.d/` if present, full memory directory and any instance-local updater. Verify the stopped-state archive and checksums before replacing files. Keep those records outside the public repository.
4. Atomically rename the staged executable to the name expected by the service and preserve executable permissions. Start the service. On startup failure, restore the previous executable and restart; do not automatically restore an older memory snapshot over newer conversations.
5. Check stable service PID, restart count, the running `/proc/<PID>/exe` hash, startup logs and successful Telegram polling. Compare configuration and memory with the snapshot. Normal confidence decay can change bookkeeping; existing fact identities and contents should remain intact. Check independent instances separately.

An instance-local `update.sh`, when provided by the operator, may automate downloading and replacing the executable. Inspect its repository, asset selection and rollback behavior before use. Such a script is not distributed as a repository-managed updater here and is not a substitute for a verified stopped-state backup. Publishing a release does not itself restart or replace a running bot.

Read `runtime-health.json` from the instance’s `MEMORY_DIR` (default `./memory`). Older releases write to a shared path under `/tmp`. Update any external monitor when upgrading, and correlate polling with the intended service and executable.
