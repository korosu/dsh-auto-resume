# @korosu/dsh-auto-resume

[![npm](https://img.shields.io/npm/v/@korosu/dsh-auto-resume)](https://www.npmjs.com/package/@korosu/dsh-auto-resume)
[![test](https://github.com/korosu/dsh-auto-resume/actions/workflows/test.yml/badge.svg)](https://github.com/korosu/dsh-auto-resume/actions/workflows/test.yml)
[![license: MIT](https://img.shields.io/badge/license-MIT-yellow.svg)](LICENSE)

A [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) (`dsh`) plugin that keeps a chat
going after a failed turn or a reply cut off by the output token limit while you are away. When a turn
fails or ends with `max-tokens` and nobody has sent a new message, it waits, then sends one follow-up
(`continue` by default) or re-arms an active goal. After a configurable
number of consecutive failures it switches the session to the next model from your fallback list, and
can cycle back to the main model when the list runs out. Explicit toggles are saved per chat, and
managed in-process subagents inherit the setting from the root chat. If a message was queued while the
agent was still running and the turn then fails, the plugin sends its continuation first and re-queues
the parked message so it runs right after. Recovery of interrupted root chats after a DSH restart is
available as an opt-in setting (off by default).

This is an unofficial community plugin. It is not affiliated with DeepSeek.

## Commands

| Command | What it does |
| --- | --- |
| `/autoresume on` | Enables auto-resume for this chat (or one specific subagent), tries to save the choice durably, resets the failure streak and anchors the fallback cycle at the current model. |
| `/autoresume off` | Disables auto-resume, cancels a pending revival and saves the choice. In a root chat, pending revivals of children that only inherited the toggle are cancelled too. |
| `/autoresume status` | Shows the effective state and its source (`explicit, saved`, `explicit` or `default`), the current model, the failure streak and the next fallback — or why it stopped. |

The default for a chat without an explicit saved choice is the global `defaultEnabled` setting, which
is **OFF** by default.

A toggle is reported as `explicit, saved` only after storage confirms the write. If the write fails,
the new value still applies in memory for the current process, the status says `explicit` without
`saved`, and the next toggle or a later storage attach retries the pending write. Storage failures are
logged, never silently reported as durable success.

In a subagent chat the Web UI hides host slash commands. Type `/autoresume` (bare, without arguments)
there to open a small popup with **On / Off / Status**; it runs the same host command for that child
session. Only continuable in-process subagents have a normal composer.

## Install

```sh
dsh plugin --profile web add @korosu/dsh-auto-resume
```

Restart `dsh` afterwards. Replace `web` with the name of your profile. Check that the plugin is registered:

```sh
dsh plugin --profile web list
```

### Install from a local checkout

Pack the plugin and install the tarball by path:

```sh
npm install
npm pack
dsh plugin --profile web add ./korosu-dsh-auto-resume-<version>.tgz
```

## Usage

Turn auto-resume on for the chats where you want it, then leave the chat alone. The first time a turn
fails, the plugin counts the failure and waits `delayMs` (5 seconds by default). If no other message
arrives in the meantime, it revives the chat once:

1. if the failure streak has reached `failureThreshold` (3 by default), it switches to the next route
   from `fallbackModels` and resets the streak;
2. it best-effort re-arms an `active` + `disarmed` goal that still has rounds left;
3. it posts exactly one synthetic follow-up message (`role: "user"`, source
   `{ kind: "dsh-auto-resume" }`, text `continueText`).

It never retries the failed model request itself and has no backoff: each revival is one new turn after
`delayMs`. A permanently failing chat is revived once per delay until it is switched off or the
fallback chain is exhausted with `infiniteAttempts` disabled.

### Messages queued while the agent is working

If you send a message while the agent is still running, DSH puts it in the agent's inbox (next-turn for
`followup`, next-step for `steer`). When that turn then fails, stock DSH leaves the queued input parked
and never wakes it. With auto-resume **ON**, after `delayMs` the plugin snapshots and removes everything
parked in both queues, sends its `continueText` follow-up, and then re-queues the saved messages:
next-step messages through `agent.steer`, next-turn messages through `agent.followup`, preserving their
order and message objects (same id, content and source). The continuation runs first; the re-queued
messages are then claimed by the following turns of the repaired session. If the continuation fails
again, the saved messages are parked and restored again on the next revival, so they are not lost.
If `agent.followup` or `agent.steer` refuses the message, the fallback calls DSH's public
`inbox.append` with the canonical target (`next-turn` or `next-step`). A failed fallback is warned
explicitly instead of being swallowed.
With auto-resume **OFF** the inbox is left completely untouched (stock DSH behaviour).

A reply cut off by the model's output token limit ends its turn normally with reason `max-tokens`; it is
not an `agent/error` and is never counted as a failure. With `reviveOnMaxTokens` enabled (the default),
the same single `continue` follow-up is sent after `delayMs` on the **current** model — no streak
increment and no fallback switch. The turn still resets the failure streak and clears `stopped`, as a
successful turn does. For a subagent the plugin holds the child's maintenance slot exactly like in the
error path, so the cut-off child is not settled before the continuation is queued. A human message during
the delay or the hold cancels the pending continuation, and a manual cancel of a running turn is still
never revived.

## Settings

Open **Plugins → Installed → @korosu/dsh-auto-resume → Configure**. The page edits the plugin's native
volatile config; saving updates the running plugin in place, without restarting DSH.

| Field | Default | Meaning |
| --- | --- | --- |
| `defaultEnabled` | `false` | Global default for chats without an explicit `/autoresume on\|off`. Turning it OFF does not erase saved explicit choices; it cancels pending revivals that only used the default. |
| `delayMs` | `5000` | Fixed delay before a revival. |
| `continueText` | `continue` | Text of the synthetic follow-up message. |
| `failureThreshold` | `3` | Integer ≥ 1. The model switches on the first revival after this many consecutive failures. |
| `failureWindowMinutes` | `15` | `0` = no window. If more than this many minutes pass between failures, the streak restarts at 1. |
| `infiniteAttempts` | `true` | When the chain is exhausted, wrap back to the anchor model. OFF stops after the last fallback also failed. |
| `reviveOnMaxTokens` | `true` | Send a continuation when a reply ends with `max-tokens` (output token limit reached). Not a failure: never increments the streak and never switches models. OFF leaves cut-off turns untouched while the chat stays ON. |
| `restoreTodos` | `true` | Re-publish the last visible todo list after a failed or cut-off turn when the next turn starts (revived automatically or continued manually), so the todos panel comes back. The list is written as the official `todo/write` session event; nothing is added to the model prompt. |
| `restoreInterruptedOnStartup` | `false` | Opt-in recovery after a DSH/plugin restart: revive enabled root sessions whose latest turn was interrupted. See [Restart recovery](#restart-recovery-opt-in). |
| `fallbackModels` | `[]` | Ordered list of `{ provider, model, reasoningEffort? }` routes. |

The fallback editor supports adding routes from the live model catalog (grouped by provider, with
reasoning-effort variants) or entering a provider/model pair manually, plus reordering and removal.
Duplicate routes are rejected, and a saved route that is not advertised by the current catalog is
marked with a warning.

## How it works

### Failures and revival

- Every `agent/error` for an enabled agent counts. If the streak is empty, or the gap since the previous
  failure exceeds `failureWindowMinutes` (when not 0), the streak becomes 1; otherwise it increments.
- A successful `turn/end` (`completed` or `max-tokens`) resets the streak and clears `stopped`. Aborted,
  interrupted and failed turns do not reset it.
- After `delayMs` the plugin waits for the agent to become idle. If no foreign message arrived in the
  meantime and the agent is still live and enabled, it revives as described in [Usage](#usage). For an
  error revival, messages that were already parked in the inbox are snapshotted, removed, and re-queued
  after the continuation (see [Messages queued while the agent is working](#messages-queued-while-the-agent-is-working)).

### Output-limit cut-offs (max-tokens)

- A `turn/end` whose reason is `max-tokens` is the second revival trigger alongside `agent/error`.
  The plugin sends one `continueText` follow-up after `delayMs` on the current model, re-arms an active
  goal that the goal driver disarmed because of the cut-off, and holds a subagent's maintenance slot
  before the manager settles the child. `reviveOnMaxTokens: false` disables this trigger.
- It does not increment the streak, does not set `stopped` and never picks a fallback route, even when
  the streak has already reached `failureThreshold`; the turn is treated like a successful turn for
  streak bookkeeping. Turning `reviveOnMaxTokens` OFF while a cut-off revival is pending cancels it.
- The same cancellation rules apply: a foreign inbox message cancels a pending continuation (without
  resetting the streak), and `turn/end` with reason `aborted` from a manual cancel never schedules one.

### Todo list restoration (`restoreTodos`)

- DSH's `todos` projection shows the latest `todo/write` list written by the `todo_write` tool, and the
  projection resets it to `null` on every `turn/start`. That is why the tasks panel disappears when a
  failed or cut-off turn is followed by a new turn, even though the task itself is still there.
- With `restoreTodos` enabled (default), the plugin remembers the last visible list when a turn ends
  abnormally (`error`, `max-tokens`, `interrupted`, or `aborted` because of disposal), folding the
  session log up to that exact event. At revival time it also captures the list directly, which covers
  revival paths where the plugin never saw the end of the turn (for example startup recovery). The
  snapshot is kept per session even for chats with auto-resume OFF, so a manual continuation restores
  the panel as well.
- When the next `turn/start` arrives, the plugin appends the standard `todo/write` session event
  (`{ todos }`) in a microtask — after the event publication boundary closes and before the first model
  step. Nothing is injected into the model prompt; the UI receives the normal projection update push.
- The snapshot is consumed once. A normally completed turn, an explicitly emptied list, or
  `restoreTodos: false` means nothing is restored.

### Fallback chain

- The anchor is the model the session was on when the first switch happened. The cycle is
  `[anchor, ...fallbackModels]` without duplicates; the current route is skipped when picking the next
  one.
- With `infiniteAttempts: true` the cycle wraps from the last fallback back to the anchor and never
  stops — each visit gets a fresh threshold of attempts. With `infiniteAttempts: false`, exhausting the
  chain sets `stopped`; `/autoresume status` then shows
  `stopped: chain exhausted after N failures on provider/model`. `/autoresume on`, a manual model
  change, or a successful turn clears `stopped`.
- A candidate that fails `llm.resolveCallConfig` validation is skipped without burning attempts. If
  none can be applied, `infiniteAttempts: true` warns and continues on the current route with a fresh
  streak; `infiniteAttempts: false` warns and stops the session instead of continuing past the
  configured attempt limit.
- For a normal session the plugin validates with `ctx.llm.resolveCallConfig` and calls
  `agent.model.select(selection)` directly. It does not use `session-controller.selectModel`, which
  would also save the global default model. The choice is appended to the session as a durable
  `model/selection` event. For a subagent it uses
  `ctx.subagents.selectModel(childId, selection, { kind: 'user' }, signal)` inside the maintenance hold.
- The plugin stays on the fallback model after a successful turn. Only an explicit `/autoresume on`, a
  manual model change, or `agent/disposed` resets the anchor. A manual `model/selection` event (not
  made by the plugin) resets the streak, clears `stopped` and re-anchors the cycle.

### Cancellation

- Any non-plugin message inserted into the agent's inbox while a revival is pending — during the delay,
  while waiting for idle, or during the subagent hold — cancels that pending revival and any pending
  model switch. The plugin's own message id is never treated as human activity. Messages that were
  already parked in the inbox when the error happened do not cancel anything: the error revival parks
  and re-queues them after its continuation.
- A foreign message cancels only the pending revival. It does not reset the failure streak or clear
  `stopped`; the chat stays ON.
- `/autoresume off` cancels a pending revival and saves OFF. Deliberate cancellation of a running turn
  (user or parent cancel, or abort of the activation signal) does not emit `agent/error`, so it is
  never revived.

### Durable toggles

Explicit `/autoresume on|off` choices are stored through `ctx.storageDomain` (provided by the base
bundle) in domain `dsh_auto_resume`, table `toggles`, keyed by `agent.id` / session id, with value
`{ enabled, explicit: true, updatedAt }`. The underscore matters: the storage backend requires unit
names matching `/^[a-z][a-z0-9_]*$/`. If storage cannot be opened, the plugin warns and falls back to
in-memory toggles plus the live `defaultEnabled` value. Failover state (streak, anchor, `stopped`) is
in-process only; the applied model choice itself persists in the session log.

`storageDomain` is provided asynchronously during DSH boot (storage-domain itself waits for its
backends). The plugin waits for that service instead of checking once at activation: saved toggles
are loaded as soon as storage attaches, and an explicit toggle made before that moment is kept in
memory and written to storage once it opens. Only when the service never appears does the plugin fall
back to memory-only toggles, with a warning.

While a root session (not a subagent) is enabled, the plugin also keeps a running marker in domain
`dsh_auto_resume_running`, table `running`, keyed by root session id, value `{ updatedAt }`. The marker
is written on `turn/start` when the effective toggle is ON, kept across failed/max-tokens turns and an
`aborted` turn with reason `disposed`, and cleared on completed turns and when the session is disabled.
Subagent sessions are never marked. Markers only drive the opt-in startup recovery below.

### Restart recovery (opt-in)

`restoreInterruptedOnStartup` is **OFF** by default. Explicit toggles and running markers still survive
plugin reloads and DSH restarts, so `/autoresume status` keeps showing the saved ON/OFF state, but
nothing is auto-resumed after a restart unless this setting is enabled.

With it ON, the plugin scans the running markers once its storage is ready (and again whenever the
setting is turned ON live). It skips sessions that are no longer effectively enabled or are currently
running, resolves each remaining root session through the host `sessionController.resolveAgent`, checks
that the session's latest turn was interrupted (`interrupted`, `error`, `max-tokens` only while
`reviveOnMaxTokens` is ON, or `aborted` with reason `disposed`), then schedules a revive after `delayMs`: the continuation is sent on the current
model, an active disarmed goal is re-armed, and the restart revive is not counted as a failure (no
streak increment, no fallback switch). Subagent sessions are not marked and are not restored this way;
an interrupted child is left to its parent. Failover bookkeeping (streak, anchor, `stopped`) starts
fresh after a restart; the applied model selection itself is in the session log.
Turning `restoreInterruptedOnStartup` OFF cancels already scheduled restart revivals and invalidates an
in-flight scan, so an asynchronous `resolveAgent` cannot revive a session after the setting changed.
Turning `reviveOnMaxTokens` OFF likewise cancels a pending startup revival whose trigger was a
`max-tokens` cut-off. Only root sessions maintain running markers; `/autoresume on` in a subagent never
creates a root marker, and stale child markers are removed when observed.

### Subagents

Managed in-process subagents (`ctx.subagents` / the in-process spawn provider) are supported:

- **Inheritance.** A managed child without its own explicit choice inherits the effective toggle of its
  subagent tree root (including the global `defaultEnabled`). `/autoresume on` in the root makes failing
  children revive.
- **Per-child override.** `/autoresume on` or `/autoresume off` run in a child chat is explicit for that
  child and saved, winning over the root's toggle. In the Web UI, type `/autoresume` without arguments
  in the child chat and pick On / Off / Status from the popup; the host command is executed for that
  child session even though host slash commands are hidden for subagents.
- **Staying alive until the revival.** A failed local child is normally settled and disposed by the
  subagent manager as soon as it becomes idle. The plugin claims a maintenance slot for an eligible
  failed child at its running→idle transition (before the manager's settlement pass) and holds it for
  `delayMs`. The revival — including a failover model switch — runs inside that slot, so the manager
  sees a live follow-up turn instead of an error settlement. Each agent has its own streak and `stopped`
  state.
- **Human comes back.** A message delivered to the held child (for example via `ctx.subagents.prompt`)
  inserts into its inbox, cancels the pending revival and model switch, and releases the hold so the
  human's turn runs instead.
- **Root OFF.** Switching the tree root OFF cancels pending revivals of children that only inherited the
  toggle; children explicitly switched ON are kept.

Not covered: out-of-process subagents (ACP, DSH SDK, Codex, Claude Code and other external providers)
are not resident local Agents and cannot be revived.

## Updating

Install the new version the same way as the first install (remove and add it again if your `dsh` has no
update command), then restart `dsh`. Explicit saved toggles survive plugin reloads and DSH restarts;
running markers survive too; failover bookkeeping starts fresh after a restart. With
`restoreInterruptedOnStartup` OFF nothing is resumed at startup; turn it ON to revive interrupted
enabled root sessions automatically.

## Disable or remove

Disable without uninstalling by adding this to your profile's `cordis.patch.yml`:

```yaml
- id: dsh-auto-resume
  disabled: true
```

Remove it completely:

```sh
dsh plugin --profile web remove @korosu/dsh-auto-resume
```

## Limits

- Explicit toggles are durable across plugin reloads/HMR and DSH restarts. Failover bookkeeping is
  in-process; the applied model selection persists in the session. Startup recovery of interrupted
  sessions is opt-in (`restoreInterruptedOnStartup: false` by default) and applies to root sessions only;
  it needs the host `sessionController` service and working marker storage.
- Re-queuing parked messages relies on the host's public inbox removal (`inbox.remove`), `agent.steer`,
  `agent.followup` and `inbox.append`. If restoring one fails, the plugin warns and tries to append it
  back to its original queue using the canonical DSH target (`next-turn` / `next-step`); a second
  failure is also logged.
- No model-request retries and no backoff. With `infiniteAttempts: true` a permanently failing chat is
  revived once per `delayMs` until switched off; with it OFF the chain stops after the configured
  attempts.
- Paused, blocked, complete or already-armed goals are not touched by the goal re-arm step; the chat
  still gets the plain continuation.
- Output-limit cut-offs (`max-tokens`) are revived only while `reviveOnMaxTokens` is ON (default). They
  are not failures and never contribute to the failure threshold or fallback chain.
- The threshold counts every `agent/error`; there is no error-code classification (for example, a
  context overflow is counted like a provider outage).
- Subagent revival depends on the host's public `SubagentRuntime` / local provider
  (`ctx.subagents.rootOf`, `agent.runMaintenance`). If the optional `subagents` service is absent or a
  child is not a live managed resident, the plugin treats it as an ordinary agent.
- Built and tested against DeepSeek Harness 0.3.0-rc.3 and 0.4.0-alpha.1.

## Development

```sh
git clone https://github.com/korosu/dsh-auto-resume
cd dsh-auto-resume
npm install
npm test
```

`npm test` runs the unit tests (fake services) and headless checks of the browser bundle. It needs
neither a running `dsh` nor any model access.

```sh
npm run build             # tsc (host) + copies src/client.js to dist/client.js
npm run test:client       # headless client checks only
npm run test:integration  # real Cordis/AgentLoop/GoalService/CommandRuntime + SubagentRuntime + storage-domain with a scripted adapter
```

CI runs the unit/client suite on Node 22, rebuilds and rejects stale committed `dist/` artifacts, and
runs the real integration suite on Node 24 against the DSH `dsh-v0.3.0-rc.3` tag. The integration job
installs DSH with its frozen pnpm lockfile, builds its host libraries and native flock addon, then points
`DSH_SOURCE_CHECKOUT` at that checkout. The weekly schedule re-runs both jobs.

Release 0.5.3 was also verified locally against real DSH `0.4.0-alpha.1` packages installed from npm
(`@deepseek-ai/dsh-*` and `@deepseek-ai/cordis`): the integration suite passed against both that package
set and the `0.3.0-rc.3` set.

`test:integration` imports the built DeepSeek Harness libraries from a local checkout of the DeepSeek
Harness repository. Set `DSH_SOURCE_CHECKOUT` to its root (the directory containing
`vendor/cordis/lib/index.js` and `packages/core/agent-loop/lib/index.js`); when unset, the test looks for
a `DeepSeekHarness/deepseek-harness` or `github/DeepSeekHarness/deepseek-harness` checkout next to this
package or its parent directories. It uses an in-memory scripted model adapter and never calls a real
provider or touches your profile or persisted sessions; subagent tests use a throwaway JSONL persistence
root and storage/restart-recovery tests use throwaway JSON storage and JSONL session roots under the OS
temp directory. Headless client
tests exercise the browser bundle with a minimal hook runtime; they do not render CSS — visual
verification needs the running Web GUI.

## License

MIT.
