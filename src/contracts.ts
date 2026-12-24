/**
 * Structural boundary with the DSH host.
 *
 * These interfaces intentionally describe only the small surface this plugin
 * uses. Keeping them here (instead of importing the host's large peer graph)
 * lets the plugin stay installable on its own; every method mirrors the DSH
 * 0.3.0-rc.3 contracts. Inbox targets are the canonical hyphenated DSH values.
 */

import type { Route } from './config.js'
import type { TodoItem } from './todos.js'

export type InboxTarget = 'next-turn' | 'next-step'

export interface AgentModelLike {
  current?(): unknown
  select?(selection: Route): void
}

export interface AgentLike {
  readonly id: string
  readonly status?: string
  readonly inbox?: {
    readonly nextTurn?: readonly unknown[]
    readonly nextStep?: readonly unknown[]
    append?(target: InboxTarget, message: unknown): void
    remove?(messageId: string): boolean
  }
  readonly model?: AgentModelLike
  whenIdle(): Promise<void>
  followup(message: unknown): void
  steer?(message: unknown): void
  runMaintenance?<T>(job: (signal: AbortSignal) => Promise<T>): Promise<T>
}

export interface GoalViewLike {
  readonly id: string
  readonly revision: number
  readonly phase: string
  readonly activation: string
  readonly roundsStarted: number
  readonly maxGoalRounds: number
}

export interface GoalsServiceLike {
  get(agent: AgentLike): GoalViewLike | undefined
  resume(agent: AgentLike, ref: { id: string; revision: number }): unknown
}

export interface SubagentsServiceLike {
  rootOf(agent: AgentLike): unknown
  selectModel?(childId: string, selection: Route, authority: unknown, signal: AbortSignal): Promise<unknown>
}

export interface LlmServiceLike {
  resolveCallConfig(config: Route, signal?: AbortSignal): Promise<unknown>
}

export interface ToggleRecord {
  readonly enabled: boolean
  readonly explicit: true
  readonly updatedAt: number
}

export interface TableLike {
  entries(): IterableIterator<[string, unknown]>
  get?(key: string): unknown
  put(key: string, value: unknown): Promise<void>
  delete?(key: string): Promise<boolean>
}

export interface DomainLike {
  table(name: string): TableLike
  close(): Promise<void>
}

export interface CommandInvocationLike {
  readonly agent?: unknown
  readonly rawInput?: unknown
}

export interface CommandResultLike {
  readonly kind: 'success' | 'error'
  readonly text?: string
}

export interface CommandDefinitionLike {
  readonly name: string
  readonly description: string
  readonly input?: { readonly hint?: string }
  readonly handler: (invocation: CommandInvocationLike) => Promise<CommandResultLike> | CommandResultLike
}

export interface PluginContext {
  readonly commands: {
    register(definition: CommandDefinitionLike): () => void
  }
  on(event: string, listener: (...args: any[]) => unknown): () => void
  effect?(execute: () => () => void): unknown
  get?(service: string): unknown
  /** Cordis: run a child fiber once the listed services are available. */
  inject?(deps: string[], callback: (scope: any) => unknown): unknown
  readonly logger?: { warn?: (...args: unknown[]) => void }
}

export interface PendingRevive {
  timer: ReturnType<typeof setTimeout> | undefined
  readonly epoch: number
  /** What scheduled this revive: a real error, max-tokens, or startup recovery. */
  readonly trigger: 'error' | 'max-tokens' | 'restart'
  /** Startup recovery found a turn cut off by max-tokens, not a failure. */
  readonly fromMaxTokens?: boolean
  /** True when the errored agent is a live managed in-process subagent. */
  readonly isChild: boolean
  readonly root?: AgentLike
  readonly rootId?: string
  /** Set when this child currently inherits its tree root's toggle. */
  readonly inheritedFromRoot: boolean
  holdStarted?: boolean
  /** Resolves the hold's delay wait early (human activity, OFF, dispose). */
  cancelWait?: () => void
}

export interface ParkedInput {
  readonly message: unknown
  readonly target: 'nextTurn' | 'nextStep'
}

export interface SessionState {
  /** Meaningful when `explicit` is true; otherwise the effective value is live. */
  enabled: boolean
  /** True once the user ran /autoresume on or off for this chat itself. */
  explicit: boolean
  epoch: number
  pending?: PendingRevive
  readonly ownIds: Set<string>
  /** Consecutive failures on the current route (series with TTL). */
  streak: number
  lastFailureAt: number | null
  /** Route the current failure series belongs to (provider/model/effort). */
  routeKey: string | null
  /** Stopped after chain exhaustion (only when infiniteAttempts is false). */
  stopped: boolean
  /** The route the switching episode started from. */
  anchorRoute: Route | null
  /** Position of the current route in the rebuilt cycle (informational). */
  currentIndex: number
  /** Non-zero while this plugin is applying its own model selection. */
  applyingSelection: number
  /**
   * Todo list visible at the end of an abnormally ended turn; re-appended as a
   * todo/write session event when the next turn starts (revived or manual).
   */
  pendingTodoRestore?: TodoItem[]
}
