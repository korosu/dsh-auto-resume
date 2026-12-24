# Changelog

All notable changes to `@korosu/dsh-auto-resume` are documented here.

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
