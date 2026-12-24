# dsh-auto-resume — hardening notes (2026-12-17)

Scope of this pass: review of `src/index.ts`, build reproducibility, lifetime of plugin state, and command registration. Deliberately kept: no request retries, no backoff, no attempt cap, no new config surface.

## Verified

- `npm test` — 22/22 pass; `npm run test:integration` (real Cordis + AgentLoop + GoalService + CommandRuntime + SubagentRuntime from the local DSH checkout, scripted adapter, no network) — 14/14 pass (v0.2.0 adds 8 subagent scenarios: inherited ON, stock OFF, child self-ON, explicit child OFF overriding root ON, root OFF cancelling an inherited hold, human message cancelling a held child, repeated failures without cap, deliberate child cancellation not revived).
- `npm run build` reproduces `dist/index.js` byte-for-byte (verified by diff against the pre-build artifact), now with `typescript@5.6.3` pinned as an exact `devDependency` — previously the build relied on whatever `tsc` happened to be on PATH (`npx tsc` silently pulled a bogus `tsc@2.0.4` package when none was local). `package-lock.json` is now committed-worthy for reproducible installs.

## Findings and actions

1. **Per-agent state map grew without bound** (`src/index.ts`). `onAgentDisposed` cleared a session's timers but never removed its entry from the internal `states` map, so a long-lived host with many short-lived chats accumulated one `SessionState` (plus a `Set` of own message ids) per dead agent. Fixed: `states.delete(id)` after clearing. Re-created lazily via `getState` if the id ever returns.
2. **Command registration disposal — left as-is on purpose.** `commands.register()` binds the registration to the plugin fiber via `ctx.effect` (see `ScopedLayers.effect` in `@deepseek-ai/dsh-scope`); tearing the plugin fiber down runs the disposer automatically. Calling the returned unregister a second time from our own effect cleanup would double-undo the layer mutation and risks throwing on dispose, so the plugin relies on Cordis-managed disposal and does not wrap it.
3. **Listener disposal — left as-is on purpose.** `ctx.on` subscriptions in this plugin ship inside the plugin fiber; the plugin's own `ctx.effect` teardown sets `disposed` and cancels timers, which makes the listeners inert even if they were to outlive the fiber.
4. **`ownIds` growth is bounded in practice** — one id is added per posted continuation and removed when the matching `agent/inbox/inserted` arrives; a missing insertion event only affects the one matching id, and entries are dropped entirely on dispose/dispose-effect. Not a leak worth a premature cap.
5. **No attempt cap / no retry** — intentional product decision: no request retries
   and no backoff; a permanent failure is re-poked every `delayMs` until
   `/autoresume off` (from v0.3.0 governed by `infiniteAttempts`). Unchanged.
6. **Deliberate cancellation never revives** — `agent/error` is not emitted for user cancels; covered by unit and integration tests. Unchanged.

## v0.2.0 — subagent support (2026-12-17)

Original v0.1.0 did **not** work on subagents: the timer-based revive lost a race with `SubagentManager.watchLocalSettlement`, which settles and disposes a failed local child as soon as it is idle (the manager only waits for inbox input when no failure was recorded). The delayed `followup` then hit a disposed agent.

- Plugin now detects a resident managed child via optional `ctx.subagents.rootOf(agent)` (root !== agent).
- **Inheritance:** a managed child without an explicit `/autoresume on|off` inherits the toggle of its tree root; `status` reports the effective value. Root OFF cancels pending revives of children that only inherited it.
- **Hold:** on `agent/error` for an eligible child the plugin records a pending token; synchronously in the `agent/status` idle listener (which runs before the manager's awaiting-`whenIdle` microtask) it calls `agent.runMaintenance(...)`. The manager's `runMaintenance` close attempt throws "already has active work" and retries; the hold waits `delayMs` (abort-aware, cancellable by human input/OFF/dispose), then arms the goal if any and calls `agent.followup(continue)` from inside the slot. The queued follow-up latches `wakeRequested`; when maintenance ends the driver starts the continue turn and the manager now waits for real activity instead of settling an error.
- **Human during hold:** a message delivered to the child (`ctx.subagents.prompt` → `agent.followup`) is a foreign `agent/inbox/inserted`, increments the epoch, cancels the token and resolves `cancelWait`; maintenance ends and the latched human turn runs. A failed child never emits `agent/error` on user/parent cancel, so cancellation is not revived.
- **No change to top-level behaviour** — 6 original integration tests and 22 unit tests still pass; 8 new subagent integration tests pass against real `SubagentRuntime` + in-process spawn provider + JSONL persistence under the OS temp dir (never the user's profile), scripted adapter, no network.

## Open items (not addressed, by design or scope)

- Re-arming a goal is best-effort (`goal.resume` with public `id`/`revision`); any race surfaces as "plain continuation sent instead", never as a crash.
- `delayMs` is clamped to `0..2147483647` milliseconds (the JavaScript timer limit); values outside
  that range are resolved to the nearest supported delay instead of overflowing a timer.
- Since v0.3.0 explicit `/autoresume on|off` choices are durable in `ctx.storageDomain`
  (domain `dsh_auto_resume`); failover bookkeeping (streak, anchor, `stopped`) remains
  in-process and the applied model selection is durable in the session log.
- `dist/` is checked in; keep `npm run build` in the release path so the artifact never drifts from `src/`.

## v0.3.0 — settings, failover, durable toggles (2026-12-18)

- **Native Config + client page.** `src/index.ts` exports a Schemastery `Config` with seven
  volatile fields (`defaultEnabled` default `false`, `delayMs`, `continueText`,
  `failureThreshold`, `failureWindowMinutes`, `infiniteAttempts`, `fallbackModels`).
  `src/client.js` is a self-contained `__ModuleLoader__` bundle registering the
  `plugins.row.config` slot for `@korosu/dsh-auto-resume#dsh-auto-resume`; `scripts/copy-client.mjs`
  copies it to `dist/client.js` as part of `npm run build`. `package.json` exports `./client`
  and declares `dsh.client`.
- **Volatile reads.** Every event/command resolves config through `readValue()` on the
  volatile `.get()` refs, so saved settings apply to the running plugin without a restart.
  `internal/update` additionally reacts to `defaultEnabled` flips: sessions without an
  explicit choice follow the new default, and flipping it OFF cancels their pending
  revives. Explicit saved toggles are unaffected.
- **Storage domain name.** `ctx.storageDomain.open()` validates the unit name against
  `/^[a-z][a-z0-9_]*$/`; the original hyphenated name was rejected with
  `StorageError: malformed-medium invalid unit name`. The domain is therefore
  `dsh_auto_resume` (table `toggles`, version 1, `{enabled, explicit: true, updatedAt}`).
  Open/put failures are contained with a warning (fail-open to in-memory + live default).
- **Failover state** lives per agent (`streak`, `lastFailureAt`, `routeKey`, `stopped`,
  `anchorRoute`, `currentIndex`, `applyingSelection`). The plugin marks its own
  `model.select` call so the resulting `model/selection` session event is not mistaken for a
  manual user model change. A manual change resets the streak, clears `stopped` and
  re-anchors; a successful `turn/end` (`completed`/`max-tokens`) resets the streak and clears
  `stopped`; a foreign inbox message cancels only the pending revival.
- **Tests:** `npm test` = 43 host unit tests + 5 headless client tests = 48/48;
  `npm run test:integration` = 23/23 against real Cordis/AgentLoop/GoalService/
  CommandRuntime/SubagentRuntime/JSONL persistence/real storage-domain, with a scripted
  adapter and throwaway temp storage roots (no network, no user profile data touched).
- **Live check:** the plugin was hot-reloaded in the development profile (no DSH restart);
  `Config.listConfigs` reports `status: "schema"` with all seven volatile fields.
  Browser-side visual rendering of the page was not checked (no browser control session).

## v0.3.1 — output-limit cut-offs (max-tokens) (2026-12-19)

- A model reply truncated at the output token limit ends the turn normally with
  `turn/end` reason `max-tokens`; it does not emit `agent/error`. Such a cut-off is now a second
  revival trigger: after `delayMs` the plugin sends `continueText` on the current model, re-arms an
  active disarmed goal, and claims the same maintenance hold for a managed child at its
  running→idle transition before the subagent manager settles it.
- max-tokens is not counted as a failure: it resets `streak`/`stopped` (like `completed`), never
  increments the streak, and never switches models even when the streak is at the threshold. A
  session with `defaultEnabled: true` and no prior state now gets its state created on a cut-off
  (`onSessionEvent` no longer returns early for a missing state).
- New volatile `Config.reviveOnMaxTokens` boolean, default `true`; resolved as `value !== false`
  (missing value means ON). The client page shows a checkbox after `infiniteAttempts`; turning it OFF
  via `internal/update` cancels pending max-tokens revivals, and a revival checks the live value
  before continuing. Error-triggered revivals are unaffected.
- Cancellation is unchanged: a foreign inbox message cancels a pending cut-off continuation without
  resetting the streak; a manual user cancel (`turn/end` aborted) never revives.
- **Tests:** `npm test` = 49 host unit tests + 6 headless client tests = 55/55;
  `npm run test:integration` = 29/29 (6 new max-tokens tests: normal session, toggle OFF, goal
  re-arm, manual cancel, inherited subagent, human prompt to a held child). Scripted adapter only
  (finish reason `{ kind: 'max-tokens' }`), no network.

## v0.4.0 — parked input, durable running markers, startup restore, subagent command popup (2026-12-20)

- **Parked queued input (Q2).** Stock DSH parks `nextTurn`/`nextStep` messages after a failed turn and
  does not wake them. The plugin no longer skips revival when the inbox is non-empty on `agent/error`:
  after `delayMs` it snapshots and removes parked messages via `inbox.remove`, sends `continueText`,
  then re-queues them with `agent.steer` (next-step) and `agent.followup` (next-turn), preserving their
  order and message objects. A repeated failure parks and restores them again. OFF leaves the inbox
  untouched. `stillWanted`/`reviveNow` accept queued input for error revivals (not max-tokens).
- **Running markers.** Root sessions (not `session.header.origin === 'subagent'`) keep a durable marker
  in storage domain `dsh_auto_resume_running`, table `running`, keyed by root session id, value
  `{ updatedAt }`. Written on `turn/start` while enabled, kept on failed/max-tokens turns and on
  `aborted` + reason `disposed`, cleared on completed turns and when disabled. Writes are chained;
  failures warn and are retried on the next state change. Subagent sessions are never marked.
- **Opt-in startup restore (Q1).** New volatile `restoreInterruptedOnStartup` boolean, default `false`.
  When ON, after storage is ready (and whenever the setting flips ON live) the plugin scans markers,
  skips disabled/running sessions, resolves the rest via `sessionController.resolveAgent`, checks the
  latest turn is interrupted (`interrupted`/`error`/`max-tokens`/`aborted disposed`), then schedules a
  `restart` revive: `continueText` on the current model, goal re-arm, no streak increment, no fallback
  switch. Default OFF: explicit toggles and markers persist, but nothing is auto-resumed. Subagents are
  left to their parent. Failover bookkeeping still starts fresh after a restart.
- **Manual subagent toggle.** The host catalog is intentionally empty for subagent sessions in the Web
  UI, so the client registers a `commandUi` contribution `autoresume` available only for subagent
  sessions. Bare `/autoresume` opens a popup (On / Off / Status) which executes the host command via
  `remote.commands.execute(sessionId, '/autoresume on|off|status', [])`. `effectiveEnabled` now also
  consults persisted explicit toggles before `defaultEnabled`, so startup restore works for saved ON.
- **Settings page:** new checkbox `restoreInterruptedOnStartup` ("Restore interrupted sessions on
  startup?", default OFF).
- **Tests:** `npm test` = 59 host unit tests + 6 headless client tests = 65/65;
  `npm run test:integration` = 33/33 (3 new parked-input tests: root queue, OFF untouched, child queue;
  1 full restart-recovery test using real storage-domain, JSONL session logs and a test
  `sessionController.resolveAgent` fixture; the existing max-tokens/failover/subagent tests still pass).
  Scripted adapter only, throwaway temp storage/session roots, no network.

## v0.5.0 — todo restoration (2026-12-22)

- `restoreTodos` (default ON) remembers the last visible `todo/write` list when a turn ends
  abnormally and appends the official `todo/write` event in a microtask on the next `turn/start`.
  Nothing is injected into the model prompt. The fold stops at the abnormal turn's `seq`, so a later
  `turn/start` cannot erase the snapshot.
- The todo reader now uses a per-session `WeakMap` cursor and advances incrementally. A historical
  lookup before the cursor returns the correct fold without rewinding the cache; a replaced or
  shortened log resets it. Sanitization and the official event shape are unchanged.

## v0.5.1 — review fixes (2026-12-24)

- **Queued input is never dropped silently.** When `agent.followup` / `agent.steer` refuses a parked
  message, the fallback calls `inbox.append` with DSH's canonical `next-turn` / `next-step` target
  (not the internal camelCase name). Both failures are logged; neither is swallowed.
- **Finite failover cannot loop past its limit.** If `infiniteAttempts` is OFF and every remaining
  candidate is unavailable or cannot be applied, the session is marked `stopped`, its running marker
  is cleared, and no continuation is sent. With infinite attempts ON the plugin still warns and
  continues on the current route with a fresh streak.
- **Durability is reported only after a confirmed write.** A failed toggle `put` keeps the in-memory
  choice but reports `explicit` (without `saved`); status checks pending dirty writes too.
- **Startup recovery respects live settings.** Turning `restoreInterruptedOnStartup` OFF cancels a
  scheduled restart and invalidates an in-flight scan after its asynchronous agent resolution.
  `max-tokens` sessions are eligible only while `reviveOnMaxTokens` is ON, including startup recovery;
  turning that setting OFF also cancels an already scheduled restart derived from a cut-off turn.
- **Running markers are root-only.** `/autoresume on` never writes a marker for a subagent, and stale
  child markers are cleared when observed by the event handler or scan. Successfully deleted false
  marker intents are removed from the desired-state map.
- **Configuration and structure.** Delays are clamped to the timer limit. Config/route helpers,
  structural DSH contracts, and todo folding live in `src/config.ts`, `src/contracts.ts`, and
  `src/todos.ts`; `src/index.ts` remains the Cordis runtime composition.
- **CI.** The unit job rebuilds and rejects a dirty `dist/`; a separate Node 24 job checks out DSH
  `dsh-v0.3.0-rc.3`, installs with its frozen pnpm lockfile, builds host libraries, and runs the real
  integration suite.
- **Tests:** `npm test` = 77 host + 10 headless client = 87/87; `npm run test:integration` = 39/39.
  New regressions cover both inbox fallbacks, finite vs infinite unavailable candidates, failed
  durable writes, startup cancellation and async scan races, max-tokens startup gating, root-only
  markers, incremental/historical todo reads, timer clamping, and a real parked-message fallback.
