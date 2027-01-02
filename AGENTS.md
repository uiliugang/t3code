# T3 Code

Minimal open-source GUI for coding agents: a Node WebSocket server wraps provider CLIs/agents (Codex, Claude Code, Cursor, OpenCode, Antigravity, Pi, ACP Registry) and serves web, desktop, and mobile clients.

## What makes T3 Code special?

### 1. Open at the core

Code, roadmap, and design thinking stay open; many users run forks.

### 2. Performance without compromise

Audit changes for WebSocket payload bloat, GPU-spiking CSS animations, and heavy list renders.

### 3. Remote ready

Every feature must work over local network, Tailscale, and T3 Connect (tunnel/relay in this repo).

### 4. Multi-surface

Support all 3 surfaces where reasonable: **web** (`app.t3.codes` and local `t3`), **desktop** (Electron + bundled server host), and **mobile** (iOS/Android React Native).

## A note from Theo

Fight for the smallest model that makes correct behavior obvious. Do not preserve or add machinery for its own sake—channel "measure twice, cut once" and YAGNI. Treat this doc as strong defaults overridable by explicit developer preference. Most contributions happen from inside a live (often remote) T3 Code instance, so guard against damaging the contributor's running server or data.

## Terminology

- **you** = agent; **we / us / maintainers** = T3 Code maintainers; **user** = person driving agents; **agent** = coding agent in T3 Code.
- Domain terms: [00_glossary.md](docs/internals/00_glossary.md).

## The four ways to hurt yourself

1. **Killing by pattern.** Never `pkill -f`, `pgrep | kill`, or `kill` a PID matched by name/path/worktree (your own argv contains this worktree, and other dev servers share this host). Kill only a PID captured at spawn, or your port's owner from `ss -H -ltnp` after verifying `/proc/<pid>/cwd` is your worktree.
2. **Writing to the live install.** `~/.t3/userdata` is the live database. Reading/copying from it is fine; never point a server at it, open it read-write, or clean it up.
3. **Baking in origins.** Never set `VITE_HTTP_URL` or `VITE_WS_URL` in dev; Vite proxies `/api`, `/ws`, `/oauth`, and `/.well-known`, and baking localhost breaks remote browsers.
4. **Unbounded loop scripts.** Cap ad hoc build/bundle/replay loops so RAM spikes don't kill other agents. On Linux, wrap with `systemd-run --user --scope --quiet --collect --slice-inherit -p MemoryMax=4G -p MemorySwapMax=0 -- timeout -k 10 300 <command>`. Elsewhere cap item count and runtime; after exit 137, shrink the job first.

## Hit every surface

Before calling frontend/feature work done, check and state which surfaces applied:

- **Entry points:** Chat view, Settings, command palette, keybindings.
- **Clients:** Web, desktop (Electron/IPC), mobile (`apps/mobile`); shared logic in `packages/client-runtime`.
- **Providers:** Make an explicit decision for every provider adapter (even "not supported").
- **Agents:** Expose user-triggered capabilities as service methods reachable by MCP tools and scheduled tasks, not inline handlers.
- **Contracts:** Put wire changes in `packages/contracts`.
- **Reverse states:** Every way in needs a way out and visibility (snooze/unsnooze, close/reopen).
- **Connection modes:** Local, remote/relay, tunnel; multi-device and multi-environment.
- **Languages:** Translate user-facing copy in `apps/{web,mobile}/src/i18n/translations` (`vp run i18n:generate` / `vp run i18n:check`). See [14_i18n.md](docs/internals/14_i18n.md).
- **Docs:** Update inaccurate guidance per [Documentation](#documentation).

## Dev servers and test data

See [00_development.md](docs/operations/00_development.md) for ports, seeding (`vp run migrate-dev-db`), and [reusable dev auth](docs/operations/00_development.md#reusable-dev-credential).

- **Worktree setup:** Wait while `.t3/setup-running` names a live PID (don't run `vp i` concurrently); if no `.t3/setup-*` marker exists, run `vp i`.
- **Process lifecycle:** Start dev servers/Metro/builds in your own shell (never `systemd-run`, `nohup`, `setsid`, or `tmux` unless asked). Stop background tasks with your harness stop (`vp` doesn't forward SIGTERM to child Vite/server processes).
- **Sharing (`vp run dev --share`):** Wait for `pairingUrl:` and hand it to the user. Never run `tailscale serve`, open the URL, or consume the user's one-time link; mint another with `node apps/server/src/bin.ts pair`.
- **Test data:** Copy in (never symlink) and refresh `statev2.sqlite`, not `state.sqlite`; copy `secrets`/`settings.json` only if needed.
- **Extra checkouts:** Put `git worktree add` next to this worktree, not in `/tmp`, and remove when done.

## Verifying

- Run `vp run check:changed` before pushing. **Never run repo-wide tests** (`vp run -r test`) unless asked—CI owns the full suite.
- Iterate with `vp test run <files>` (use `-t "<name>"` for large files) and `vp run check <paths>` (format + lint + types + Effect rules; without paths it checks the whole repo, ~1 min & 12 GB RAM). Never run plain `vp lint`/`vp check` (fails on unknown `effecttsgo` plugin). Run `node -e` from the owning package.
- Commit a new test only when it clears the keep bar in [15_testing.md](docs/internals/15_testing.md) (zero new tests is valid; rarely add a standalone test file for one bug fix). Follow [15_testing.md](docs/internals/15_testing.md) for async draining (no sleeps/polling), browser tests (`await using screen = await render(...)`), and [Scenarios](docs/internals/15_testing.md#scenarios) (`vp run scenarios:prove`).
- Give user-visible UI changes an integrated real-client pass (`test-t3-app` for web, `test-t3-mobile` for mobile; primary agent only—subagents never launch dev servers). Inspect layout, hierarchy, and ergonomics; use free `Replay (dev)` unless a real provider is required (then cheapest model, e.g. Haiku/Luna). On mobile, run `vp run mobile:install <ios|android> [device-id]` before Metro.

## Evals

`evals/` validates model-facing text (instructions, MCP tool descriptions/schemas, generated titles). Before changing that text, read [evals/README.md](evals/README.md) and run its evals; for model behavior bugs, add a failing case first.

## Pull requests

- For code/bug-fix tasks (outside `plan` mode, Q&A, or explicit user hold): once independent review, real-client UI/mobile verification (if applicable), and `./vp run check:changed` pass, commit, push, open the PR, and call `watch_pull_request` until CI and review bots are green. **Never auto-merge** or **force-push** without explicit user authorization.
- Check `git remote get-url origin` before your first forge command (`origin` may not be GitHub; see [Forge mirror](docs/operations/00_development.md#forge-mirror-optional)).
- Conventional commit titles in plain language (`fix(web): new threads no longer spike CPU`); body states problem, fix, and model + harness at the end.
- UI changes need before/after screenshots (motion/timing needs short video) uploaded to GitHub; if upload fails, keep locally, note it in the PR, and continue. Never commit PR-only assets.
- One request = one PR (split only if asked; external PRs follow [CONTRIBUTING.md](CONTRIBUTING.md#one-problem)).
- Babysitting: call `watch_pull_request` and end your turn (no polling/sleep). Verify each bot finding against source, fix real issues, dismiss false positives with a reason, and stop once bots are green on HEAD.

## Documentation

Most code changes need no internal doc edits.

- `docs/internals/`: only cross-component architecture, constraints, and non-obvious traps—never feature catalogs, field/method/constant/timeout/migration enumerations, control-flow narration, or PR summaries. Put local rationale in a short nearby comment; rewrite or remove stale text instead of appending.
- `docs/user/`: shipped-product task guidance without implementation details or contributor tooling.
- `docs/operations/`: maintainer setup, release, and debugging runbooks.

## Plans and work artifacts

- Never commit plans, research notes, or scratch files (keep outside worktree). Track active work in GitHub issues/projects (external proposals in Ideas); merged PRs are the record.

## Where code lives

- `apps/server` — WebSocket, event-sourced orchestration (`Orchestrator` → `EventSink` → `EffectWorker`), providers, checkpointing. Read [02_effect-services.md](docs/internals/02_effect-services.md) and `.repos/effect/LLMS.md`.
- `apps/web` — React/Vite UI; `apps/desktop` wraps it; `apps/mobile` is React Native.
- `packages/contracts` — Effect/Schema wire contracts + small derived helpers (no heavy runtime).
- `packages/shared` — shared runtime utils, subpath exports, no barrel.
- `packages/client-runtime` — client connection/domain state shared by web and mobile.
- `.repos/` — vendored read-only refs; never edit or import (`vpr sync:repos`; if sparse, read via `git show origin/main:.repos/<path>`).

### Internal docs by area

Read the matching doc before changing code in that area (enforced in code review):

- **Architecture & orchestration:** [00_glossary.md](docs/internals/00_glossary.md), [01_architecture.md](docs/internals/01_architecture.md)
- **Server Effect services & errors:** [02_effect-services.md](docs/internals/02_effect-services.md)
- **Providers & ACP:** [03_providers.md](docs/internals/03_providers.md)
- **Auth, MCP, guest links, assets, security:** [04_environment-auth.md](docs/internals/04_environment-auth.md), [SECURITY.md](SECURITY.md)
- **Remote routes, peer links, previews:** [05_remote.md](docs/internals/05_remote.md)
- **T3 Connect & relay:** [06_t3-connect.md](docs/internals/06_t3-connect.md)
- **Server updates & crash recovery:** [07_server-updates.md](docs/internals/07_server-updates.md)
- **Client connection & sync runtime:** [09_connection-runtime.md](docs/internals/09_connection-runtime.md)
- **Web UI primitives, styles & React Compiler:** [10_web-ui.md](docs/internals/10_web-ui.md)
- **Mobile layout, navigation & dev lifecycle:** [11_mobile-layout.md](docs/internals/11_mobile-layout.md), [12_mobile-navigation.md](docs/internals/12_mobile-navigation.md), [13_mobile-development.md](docs/internals/13_mobile-development.md)
- **Translations & UI copy:** [14_i18n.md](docs/internals/14_i18n.md)
- **Writing & reviewing tests:** [15_testing.md](docs/internals/15_testing.md)
- **Wire budgets, server metrics & perf:** [16_performance-regressions.md](docs/internals/16_performance-regressions.md)
- **Repo & package scripts:** [17_scripts.md](docs/internals/17_scripts.md)

## Taste

- Complexity belongs at the adapter boundary; orchestration stays pure, UI stays dumb.
- Client mutations use `createEnvironmentRpcCommand`, declare protected methods in `CLIENT_GUARDED_RPC_SCOPES`, and gate UI with `permissionAtom` (server is authoritative). Keep raw RPC clients in `rpc/`.
- Server features are Effect services with `Effect.fn("Service.operation")` and thin transport handlers ([02_effect-services.md](docs/internals/02_effect-services.md)).
- `apps/web/src/components/ui` exports own their look (`shadcn/no-restyle`; [10_web-ui.md](docs/internals/10_web-ui.md)).
- Prefer inferred types over annotations; avoid `any`.
- Default to no comment; write one (1–4 lines) only for constraints, external quirks, or invariants (`t3code/no-low-value-comments`).
- React effects sync external systems only; derive in render and act in handlers. Any remaining effect needs `// oxlint-disable-next-line t3code/no-unreasoned-state-sync -- <why>`.
- No continuously repainting animations (GPU spikes on high-refresh displays).
- Don't over-index on dev-mode or maintainer-only security; read [SECURITY.md](SECURITY.md) before triaging.
- If a rule conflicts with the task, flag it and get human sign-off before breaking it.

## Enforced behavior constraints

- **Independent GitHub release timeouts:** Give each GitHub release page, including its response body, and the `/latest` fallback an independent 15-second timeout. — Enforced by [`npmRelease.test.ts`](apps/server/src/cloud/npmRelease.test.ts) (`gives each GitHub request its own timeout`, `bounds GitHub request ... with one timeout`; `vp test run apps/server/src/cloud/npmRelease.test.ts` and CI `test_server`).

## Enforced correction rules

- **Settings backup policy:** Every client-editable server setting has an explicit portable or local backup policy; internal theme defaults stay outside client patches. — Enforced by schema-exhaustive `applicationServerSettingsTransferPolicy` and `settingsTransfer.test.ts`.
- **Runtime cleanup:** Automatic terminal, server, and device retirement uses `ResourceCleanupService.cleanupRuntime`; validate current retirement under resource locks and process independent device claims independently. — Enforced by `t3code/no-runtime-cleanup-bypass`, required guard parameters, `ResourceCleanupService.test.ts`, and `ThreadSettlementService.test.ts`.
- **Repeated settlement:** Settlement actions survive repeated cleanup; discover surviving resources again instead of caching a whole thread as cleaned. — Enforced by `TerminalManager` owning `keepOnSettle`, plus terminal lifecycle and repeated settlement tests.
- **Device session release:** Every device host can release a named agent session after restart, without requiring a running hub or booting a device. — Enforced by required `DeviceHost.releaseAgentSession` capability and local/SSH/persisted-session regression tests.
- **Capability gating:** Hide a compatibility control only when the destination advertises its replacement capability; missing flags retain legacy behavior. — Enforced by `ExecutionEnvironmentCapabilities.threadTerminalCleanup`, descriptor tests, and legacy/current project-action browser tests.
- **UI translations:** Connection onboarding and sign-in recovery copy uses catalog translations; subagent counts and timed fold labels are translated at render time. — Enforced by `t3code/require-ui-translation` on migrated flows, typed `waitingOnSubagentsLabel` and `TurnFoldLabel`, plus locale-switch and timeline regressions.
- **Worktree dependency mode:** Resolve worktree dependency mode on the destination server with `worktreeDependencyEnvironment`; select the workspace resource containing the terminal cwd before legacy thread paths. — Enforced by `t3code/no-worktree-dependency-policy-bypass`, `Manager.test.ts`, `RuntimePolicy.test.ts`, and Codex/Claude launch protocol tests.
- **Worktree cleanup:** Cleanup must inspect large indexes without requiring newer Git flags, and retain local files inside uninitialized submodules. — Enforced by `ManagedWorktrees.test.ts` (older Git command rejection, large-index streaming, and submodule file retention cases).
