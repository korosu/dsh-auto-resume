# Changelog

All notable changes to `@korosu/dsh-auto-resume` are documented here.

## 0.5.3 — 2026-12-25

Patch release restoring compatibility with DeepSeek Harness `0.4.0-alpha.1`. Runtime behaviour, configuration and commands are unchanged.

### Fixed

- `engines.dsh` now accepts `0.4.x` prereleases (`>=0.3.0-rc.3 <0.4.1-0`), so DSH no longer disables the plugin as incompatible. The existing `0.3.0-rc.3` lower bound is kept; the plugin was verified against both versions.
- The simulated-restart integration fixture now resumes sessions through the public `ctx.agents.resume({ resumeSessionId })` API with an `agents` injection. DSH `0.4.0-alpha.1` removed the private `agentLoop.resume(ownerCtx, options)` method the fixture used.
- Audited the host APIs, events, Cordis injections and client contribution contracts used by the plugin against the DSH `dsh-v0.3.0-rc.3` → `dsh-v0.4.0-alpha.1` diff and upgrade guides. No runtime source change was needed; legacy dotted Cordis service keys remain for `0.3.x` compatibility and are normalized by `0.4.0-alpha.1`.

### Tests

- Added revival regression tests for startup-restore failures and marker cleanup, a managed subagent's maintenance hold, cancellation and failure recovery, and a failed fallback model selection that still continues on the current model.
- Updated the README verification notes and removed the changelog pointer from the README intro.

### Verification

- `npm run build` — pass.
- `npm test` — 95/95 (85 host + 10 client).
- Integration suite — 39/39 against real DSH `0.4.0-alpha.1` packages and 39/39 against `0.3.0-rc.3` packages installed from npm.

## 0.5.2 — 2026-12-24

Patch release fixing a race in the startup-recovery integration test. Runtime behaviour and configuration are unchanged.

### Fixed

- The simulated-restart test now flushes DSH session persistence before disposing the first host. DSH
  materializes a new session lazily; on slower filesystems the model request could start before the first
  append reached disk, leaving no stored session for the recovery pass to resume.
- Linux CI now builds DSH's native flock addon as well as its host libraries, so the persistence flush
  exercises the same locking path as a real host.

## 0.5.1 — 2026-12-24

Patch release containing reliability fixes from the 0.5.0 review. Configuration and commands are unchanged.

### Fixed

- Parked messages are restored through DSH's canonical `next-turn` / `next-step` inbox targets when
  `followup` or `steer` is refused, so a queued human message is no longer lost. Both the primary and
  fallback failures are logged.
- Finite fallback chains now stop when no remaining model can be applied. Infinite mode still warns
  and continues on the current route.
- `/autoresume on|off` reports `explicit, saved` only after the durable write succeeds; a failed write
  reports `explicit` without `saved`.
- Disabling `restoreInterruptedOnStartup` cancels pending restart revives and invalidates in-flight
  scans, so a revive cannot be scheduled after the setting is turned off.
- `reviveOnMaxTokens` is enforced during startup recovery, and turning it off also cancels restart
  revives derived from a `max-tokens` cut-off.
- Only running root sessions get startup markers. Stale subagent markers are cleared, and cleared
  marker intents no longer accumulate.

### Changed

- Extracted configuration/routes, DSH structural contracts, and TODO restoration into `src/config.ts`,
  `src/contracts.ts`, and `src/todos.ts`. TODO snapshots are folded incrementally and historical
  lookups no longer rewind the cache.
- Clamped delays to the JavaScript timer limit (2,147,483,647 ms).
- CI now rebuilds `dist/`, checks it matches the committed artifacts, and runs real DSH integration
  tests in a separate job.
- Added regression coverage for every fix above, including a real refused-followup integration test.

### Verification

- `npm run build` — pass; repeated build is byte-stable.
- `npm test` — 87/87 (77 host + 10 client).
- `npm run test:integration` — 39/39 against DSH `0.3.0-rc.3`.
