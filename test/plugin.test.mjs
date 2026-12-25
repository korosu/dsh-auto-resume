import { test } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'

import { apply, inject, name } from '../dist/index.js'

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

async function waitFor(predicate, timeout = 1500, label = 'condition') {
  const start = Date.now()
  while (!predicate()) {
    if (Date.now() - start > timeout) throw new Error(`timed out waiting for ${label}`)
    await sleep(2)
  }
}

function createHarness(config, options = {}) {
  const listeners = new Map()
  const cleanups = []
  const services = { ...(options.services ?? {}) }
  const warnings = []
  let definition

  const ctx = {
    commands: {
      register(def) {
        definition = def
        return () => {
          if (definition === def) definition = undefined
        }
      },
    },
    on(event, listener) {
      const list = listeners.get(event) ?? []
      list.push(listener)
      listeners.set(event, list)
      return () => {
        const current = listeners.get(event) ?? []
        const index = current.indexOf(listener)
        if (index >= 0) current.splice(index, 1)
      }
    },
    effect(execute) {
      const cleanup = execute()
      cleanups.push(cleanup)
      return () => cleanup()
    },
    get(service) {
      return services[service]
    },
    logger: { warn: (...args) => warnings.push(args) },
    ...options.ctx,
  }

  apply(ctx, config)

  return {
    ctx,
    services,
    warnings,
    get definition() {
      return definition
    },
    emit(event, ...args) {
      for (const listener of [...(listeners.get(event) ?? [])]) listener(...args)
    },
    command(agent, rawInput) {
      assert.ok(definition, 'command was not registered')
      return definition.handler({
        commandId: 'cmd-autoresume',
        agent,
        rawInput,
        attachments: [],
        signal: new AbortController().signal,
      })
    },
    dispose() {
      for (const cleanup of cleanups) cleanup()
    },
  }
}

function createAgent(harness, id) {
  const agent = {
    id,
    status: 'idle',
    idle: true,
    waiters: [],
    sent: [],
    steered: [],
    inbox: {
      nextTurn: [],
      nextStep: [],
      remove(messageId) {
        for (const target of ['nextStep', 'nextTurn']) {
          const list = agent.inbox[target]
          const index = list.findIndex((message) => message && message.id === messageId)
          if (index >= 0) {
            list.splice(index, 1)
            return true
          }
        }
        return false
      },
      append(target, message) {
        // Match DSH's InboxTarget spelling: the getters are camelCase, but the
        // append method only accepts the hyphenated queue names.
        if (target !== 'next-turn' && target !== 'next-step') {
          throw new TypeError(`invalid inbox target: ${target}`)
        }
        const key = target === 'next-turn' ? 'nextTurn' : 'nextStep'
        agent.inbox[key].push(message)
        harness.emit('agent/inbox/inserted', { agent, message })
      },
    },
    whenIdle() {
      if (this.whenIdleImpl) return this.whenIdleImpl()
      if (this.idle) return Promise.resolve()
      return new Promise((resolve, reject) => this.waiters.push({ resolve, reject }))
    },
    followup(message) {
      if (this.followupError) throw this.followupError
      this.sent.push(message)
      // A real agent immediately wakes and eventually claims the message, so
      // the inbox is empty again after the turn. Emit the synchronous
      // insertion notification exactly like the real inbox does.
      harness.emit('agent/inbox/inserted', { agent: this, message })
    },
    steer(message) {
      if (this.steerError) throw this.steerError
      this.steered.push(message)
      harness.emit('agent/inbox/inserted', { agent: this, message })
    },
    setBusy(busy) {
      this.idle = !busy
      this.status = busy ? 'running' : 'idle'
      if (!busy) {
        const waiters = this.waiters.splice(0)
        for (const waiter of waiters) waiter.resolve()
      }
    },
    human(text = 'hi') {
      const message = Object.freeze({
        id: randomUUID(),
        role: 'user',
        source: { kind: 'user' },
        content: [{ type: 'text', text }],
      })
      harness.emit('agent/inbox/inserted', { agent: this, message })
      return message
    },
    /** Simulate a human message parked in the inbox (followup while running, or steer). */
    queue(text = 'queued', target = 'nextTurn', source = { kind: 'user' }) {
      const message = Object.freeze({
        id: randomUUID(),
        role: 'user',
        source,
        content: [{ type: 'text', text }],
      })
      this.inbox[target].push(message)
      harness.emit('agent/inbox/inserted', { agent: this, message })
      return message
    },
  }
  return agent
}

function createGoals(initial) {
  return {
    goal: { ...initial },
    calls: [],
    get(agent) {
      return this.goal
    },
    resume(agent, ref) {
      this.calls.push({ agent, ref })
      if (this.throwOnResume) throw this.throwOnResume
      this.goal = { ...this.goal, activation: 'armed', phase: 'active', revision: this.goal.revision + 1 }
      return this.goal
    },
  }
}

const activeDisarmedGoal = {
  id: 'goal-1',
  revision: 7,
  phase: 'active',
  activation: 'disarmed',
  roundsStarted: 2,
  maxGoalRounds: 5,
}

test('host plugin shape: name, required inject and autoresume command', () => {
  const h = createHarness({ delayMs: 10 })
  assert.equal(name, 'dsh-auto-resume')
  assert.deepEqual(inject, ['commands'])
  assert.equal(h.definition.name, 'autoresume')
  assert.equal(typeof h.definition.handler, 'function')
  assert.equal(typeof h.definition.description, 'string')
  h.dispose()
})

test('default OFF: errors never revive until the chat is toggled ON', async () => {
  const h = createHarness({ delayMs: 10 })
  const a = createAgent(h, 'session-a')
  assert.deepEqual(await h.command(a, ' status'), { kind: 'success', text: 'autoresume: OFF (default)' })
  h.emit('agent/error', { agent: a, error: new Error('boom') })
  await sleep(50)
  assert.equal(a.sent.length, 0)

  assert.deepEqual(await h.command(a, ' on'), { kind: 'success', text: 'autoresume: ON (explicit)' })
  h.emit('agent/error', { agent: a, error: new Error('boom') })
  await waitFor(() => a.sent.length === 1, 1500, 'revive')
  assert.equal(a.sent.length, 1)
  h.dispose()
})

test('revives exactly once after delayMs, only when idle, with a well-formed frozen continuation', async () => {
  const h = createHarness({ delayMs: 30 })
  const a = createAgent(h, 'session-a')
  await h.command(a, ' on')
  a.setBusy(true)

  h.emit('agent/error', { agent: a, error: new Error('provider down') })
  await sleep(15)
  assert.equal(a.sent.length, 0, 'must wait the fixed delay')
  await sleep(25)
  assert.equal(a.sent.length, 0, 'must wait for the agent to become idle')
  a.setBusy(false)

  await waitFor(() => a.sent.length === 1, 1500, 'revive after idle')
  await sleep(70)
  assert.equal(a.sent.length, 1, 'no duplicate continuation')

  const message = a.sent[0]
  assert.equal(message.role, 'user')
  assert.equal(typeof message.id, 'string')
  assert.ok(message.id.length > 0)
  assert.equal(message.source.kind, 'dsh-auto-resume')
  assert.notEqual(message.source.kind, 'user')
  assert.deepEqual(message.content, [{ type: 'text', text: 'continue' }])
  assert.ok(Object.isFrozen(message))
  assert.ok(Object.isFrozen(message.source))
  assert.ok(Object.isFrozen(message.content))
  assert.ok(Object.isFrozen(message.content[0]))
  assert.match((await h.command(a, 'status')).text, /^autoresume: ON/)
  h.dispose()
})

test('configuration: defaultEnabled, delayMs and continueText are honoured', async () => {
  const h = createHarness({ defaultEnabled: true, delayMs: 15, continueText: 'продолжай' })
  const a = createAgent(h, 'session-a')
  assert.match((await h.command(a, '')).text, /^autoresume: ON/)
  h.emit('agent/error', { agent: a })
  await sleep(5)
  assert.equal(a.sent.length, 0)
  await waitFor(() => a.sent.length === 1, 1500, 'configured revive')
  assert.deepEqual(a.sent[0].content, [{ type: 'text', text: 'продолжай' }])
  h.dispose()
})

test('a human message during the delay cancels the pending revive; a later error works again', async () => {
  const h = createHarness({ delayMs: 40 })
  const a = createAgent(h, 'session-a')
  await h.command(a, 'on')

  h.emit('agent/error', { agent: a, error: new Error('boom') })
  await sleep(10)
  a.human('I am back')
  await sleep(70)
  assert.equal(a.sent.length, 0)

  h.emit('agent/error', { agent: a, error: new Error('boom again') })
  await waitFor(() => a.sent.length === 1, 1500, 'revive after later error')
  await sleep(60)
  assert.equal(a.sent.length, 1)
  h.dispose()
})

test('a foreign message during the whenIdle wait cancels revive even if the inbox is empty afterwards', async () => {
  const h = createHarness({ delayMs: 10 })
  const a = createAgent(h, 'session-a')
  await h.command(a, 'on')
  a.setBusy(true)

  h.emit('agent/error', { agent: a, error: new Error('boom') })
  await sleep(35) // timer fired; revive is parked on whenIdle()
  a.human('still here')
  await sleep(10)
  a.setBusy(false)
  await sleep(50)
  assert.equal(a.sent.length, 0)
  h.dispose()
})

test('/autoresume off cancels a scheduled revive and turning it back on does not resurrect it', async () => {
  const h = createHarness({ delayMs: 30 })
  const a = createAgent(h, 'session-a')
  await h.command(a, ' on ')

  h.emit('agent/error', { agent: a, error: new Error('boom') })
  await sleep(10)
  assert.deepEqual(await h.command(a, ' OFF '), { kind: 'success', text: 'autoresume: OFF (explicit)' })
  await sleep(60)
  assert.equal(a.sent.length, 0)

  await h.command(a, 'on')
  await sleep(50)
  assert.equal(a.sent.length, 0, 'no pending revive after re-enabling')

  h.emit('agent/error', { agent: a, error: new Error('boom') })
  await waitFor(() => a.sent.length === 1, 1500, 'revive after re-enable')
  h.dispose()
})

test('/autoresume off while waiting for idle cancels the revive', async () => {
  const h = createHarness({ delayMs: 10 })
  const a = createAgent(h, 'session-a')
  await h.command(a, 'on')
  a.setBusy(true)

  h.emit('agent/error', { agent: a, error: new Error('boom') })
  await sleep(35)
  await h.command(a, 'off')
  a.setBusy(false)
  await sleep(50)
  assert.equal(a.sent.length, 0)
  h.dispose()
})

test('deliberate cancellation emits no agent/error and is never revived', async () => {
  const h = createHarness({ delayMs: 10 })
  const a = createAgent(h, 'session-a')
  await h.command(a, 'on')

  // Mirror the real loop: user cancellation ends the turn as aborted and
  // does not go through throwError/agent/error.
  a.setBusy(true)
  a.setBusy(false)
  h.emit('turn/end', { turn: 1, reason: { kind: 'aborted', reason: { kind: 'user' } } })
  h.emit('agent/status', { agent: a, status: 'idle' })
  await sleep(60)
  assert.equal(a.sent.length, 0)
  h.dispose()
})

test('the plugin own continuation is not human activity and repeated errors revive again (no attempt cap)', async () => {
  const h = createHarness({ delayMs: 10 })
  const a = createAgent(h, 'session-a')
  await h.command(a, 'on')

  h.emit('agent/error', { agent: a, error: new Error('first') })
  await waitFor(() => a.sent.length === 1, 1500, 'first revive')
  assert.match((await h.command(a, 'status')).text, /^autoresume: ON/)

  h.emit('agent/error', { agent: a, error: new Error('second') })
  await waitFor(() => a.sent.length === 2, 1500, 'second revive')
  await sleep(60)
  assert.equal(a.sent.length, 2)
  assert.notEqual(a.sent[0].id, a.sent[1].id)
  assert.match((await h.command(a, 'status')).text, /^autoresume: ON/)
  h.dispose()
})

test('a queued human message is parked, continue is sent, and the parked message is re-queued after it', async () => {
  const h = createHarness({ delayMs: 10 })
  const a = createAgent(h, 'session-a')
  await h.command(a, 'on')
  const queued = a.queue('queued human', 'nextTurn')

  h.emit('agent/error', { agent: a, error: new Error('boom') })
  await waitFor(() => a.sent.length === 2, 1500, 'revive with re-queued input')
  assert.equal(a.sent[0].source.kind, 'dsh-auto-resume')
  assert.deepEqual(a.sent[0].content, [{ type: 'text', text: 'continue' }])
  assert.equal(a.sent[1].id, queued.id)
  assert.equal(a.sent[1].source.kind, 'user')
  assert.equal(a.inbox.nextTurn.length, 0)
  assert.equal(a.inbox.nextStep.length, 0)
  h.dispose()
})

test('a parked next-step message is re-queued with steer after continue', async () => {
  const h = createHarness({ delayMs: 10 })
  const a = createAgent(h, 'session-a')
  await h.command(a, 'on')
  const queued = a.queue('steer me', 'nextStep')
  const queuedNext = a.queue('later', 'nextTurn')

  h.emit('agent/error', { agent: a, error: new Error('boom') })
  await waitFor(() => a.sent.length === 2 && a.steered.length === 1, 1500, 'revive with steer and followup')
  assert.equal(a.sent[0].source.kind, 'dsh-auto-resume')
  assert.equal(a.sent[1].id, queuedNext.id)
  assert.equal(a.steered[0].id, queued.id)
  assert.equal(a.inbox.nextStep.length, 0)
  assert.equal(a.inbox.nextTurn.length, 0)
  h.dispose()
})

test('with autoresume OFF a parked inbox is left untouched', async () => {
  const h = createHarness({ delayMs: 10 })
  const a = createAgent(h, 'session-a')
  const queued = a.queue('stay parked', 'nextTurn')

  h.emit('agent/error', { agent: a, error: new Error('boom') })
  await sleep(50)
  assert.equal(a.sent.length, 0)
  assert.equal(a.inbox.nextTurn.length, 1)
  assert.equal(a.inbox.nextTurn[0].id, queued.id)
  h.dispose()
})

test('goal re-arm: active + disarmed goal with budget is resumed via the public API, then continues', async () => {
  const h = createHarness({ delayMs: 10 })
  const a = createAgent(h, 'session-a')
  const goals = createGoals(activeDisarmedGoal)
  h.services.goals = goals
  await h.command(a, 'on')

  h.emit('agent/error', { agent: a, error: new Error('boom') })
  await waitFor(() => a.sent.length === 1, 1500, 'revive')
  assert.equal(goals.calls.length, 1)
  assert.equal(goals.calls[0].agent, a)
  assert.deepEqual(goals.calls[0].ref, { id: 'goal-1', revision: 7 })
  assert.equal(goals.goal.activation, 'armed')
  assert.deepEqual(a.sent[0].content, [{ type: 'text', text: 'continue' }])
  h.dispose()
})

test('paused, blocked, complete, already armed and exhausted goals are not resumed; plain continue is still sent', async () => {
  const variants = [
    ['paused', { ...activeDisarmedGoal, phase: 'paused' }],
    ['blocked', { ...activeDisarmedGoal, phase: 'blocked' }],
    ['complete', { ...activeDisarmedGoal, phase: 'complete' }],
    ['armed', { ...activeDisarmedGoal, activation: 'armed' }],
    ['exhausted', { ...activeDisarmedGoal, roundsStarted: 5, maxGoalRounds: 5 }],
  ]
  for (const [label, goal] of variants) {
    const h = createHarness({ delayMs: 8 })
    const a = createAgent(h, `session-${label}`)
    const goals = createGoals(goal)
    h.services.goals = goals
    await h.command(a, 'on')
    h.emit('agent/error', { agent: a, error: new Error('boom') })
    await waitFor(() => a.sent.length === 1, 1500, `revive for ${label}`)
    assert.equal(goals.calls.length, 0, `${label} must not be resumed`)
    assert.equal(goals.goal.phase, goal.phase, `${label} phase unchanged`)
    assert.equal(goals.goal.activation, goal.activation, `${label} activation unchanged`)
    assert.deepEqual(a.sent[0].content, [{ type: 'text', text: 'continue' }])
    h.dispose()
  }
})

test('goal resume failure is contained and the plain continuation is still sent', async () => {
  const h = createHarness({ delayMs: 8 })
  const a = createAgent(h, 'session-a')
  const goals = createGoals(activeDisarmedGoal)
  goals.throwOnResume = new Error('GOAL_INVALID_TRANSITION')
  h.services.goals = goals
  await h.command(a, 'on')

  h.emit('agent/error', { agent: a, error: new Error('boom') })
  await waitFor(() => a.sent.length === 1, 1500, 'fallback revive')
  assert.equal(goals.calls.length, 1)
  assert.equal(a.sent.length, 1)
  assert.ok(h.warnings.some((args) => String(args[0]).includes('could not re-arm goal')))
  h.dispose()
})

test('missing goal service or throwing goal get does not prevent the plain continuation', async () => {
  const h = createHarness({ delayMs: 8 })
  const a = createAgent(h, 'session-a')
  h.services.goals = {
    get() {
      throw new Error('goals unavailable')
    },
    resume() {
      throw new Error('must not be called')
    },
  }
  await h.command(a, 'on')
  h.emit('agent/error', { agent: a, error: new Error('boom') })
  await waitFor(() => a.sent.length === 1, 1500, 'fallback revive')
  assert.ok(h.warnings.some((args) => String(args[0]).includes('could not read goal state')))
  h.dispose()
})

test('per-session toggle isolation', async () => {
  const h = createHarness({ delayMs: 10 })
  const a = createAgent(h, 'session-a')
  const b = createAgent(h, 'session-b')
  await h.command(a, 'on')

  h.emit('agent/error', { agent: b, error: new Error('boom') })
  await sleep(50)
  assert.equal(b.sent.length, 0)
  assert.equal((await h.command(b, 'status')).text, 'autoresume: OFF (default)')
  assert.match((await h.command(a, 'status')).text, /^autoresume: ON/)

  h.emit('agent/error', { agent: a, error: new Error('boom') })
  await waitFor(() => a.sent.length === 1, 1500, 'revive a')
  assert.equal(b.sent.length, 0)

  await h.command(a, 'off')
  h.emit('agent/error', { agent: a, error: new Error('boom') })
  await sleep(50)
  assert.equal(a.sent.length, 1)
  assert.equal(b.sent.length, 0)
  h.dispose()
})

test('invalid command arguments are rejected with usage, supported ones are case/space tolerant', async () => {
  const h = createHarness({ delayMs: 10 })
  const a = createAgent(h, 'session-a')
  assert.deepEqual(await h.command(a, 'maybe'), { kind: 'error', text: 'Usage: /autoresume on|off|status' })
  assert.equal((await h.command(a, '')).text, 'autoresume: OFF (default)')
  assert.match((await h.command(a, ' On ')).text, /^autoresume: ON/)
  assert.match((await h.command(a, 'STATUS')).text, /^autoresume: ON/)
  assert.equal((await h.command(a, 'oFf')).text, 'autoresume: OFF (explicit)')
  assert.deepEqual((await h.command(undefined, 'on')).kind, 'error')
  h.dispose()
})

test('agent that is no longer live (replaced in agents service) is not revived', async () => {
  const h = createHarness({ delayMs: 10 })
  const a = createAgent(h, 'session-a')
  await h.command(a, 'on')
  h.services.agents = { get: () => ({ other: true }) }
  h.emit('agent/error', { agent: a, error: new Error('boom') })
  await sleep(50)
  assert.equal(a.sent.length, 0)

  h.services.agents = { get: (id) => (id === 'session-a' ? a : undefined) }
  h.emit('agent/error', { agent: a, error: new Error('boom') })
  await waitFor(() => a.sent.length === 1, 1500, 'revive live agent')
  h.dispose()
})

test('plugin dispose clears pending revives and unregisters nothing else', async () => {
  const h = createHarness({ delayMs: 30 })
  const a = createAgent(h, 'session-a')
  await h.command(a, 'on')
  h.emit('agent/error', { agent: a, error: new Error('boom') })
  await sleep(10)
  h.dispose()
  await sleep(70)
  assert.equal(a.sent.length, 0)
})

test('agent disposal clears a pending revive', async () => {
  const h = createHarness({ delayMs: 30 })
  const a = createAgent(h, 'session-a')
  await h.command(a, 'on')
  h.emit('agent/error', { agent: a, error: new Error('boom') })
  await sleep(10)
  h.emit('agent/disposed', { agent: a })
  await sleep(70)
  assert.equal(a.sent.length, 0)
})

test('followup failure is contained and a later error can revive', async () => {
  const h = createHarness({ delayMs: 8 })
  const a = createAgent(h, 'session-a')
  await h.command(a, 'on')
  a.followupError = new Error('inbox broken')
  h.emit('agent/error', { agent: a, error: new Error('boom') })
  await waitFor(() => h.warnings.some((args) => String(args[0]).includes('could not queue the continuation')), 1500, 'followup warning')
  assert.equal(a.sent.length, 0)

  delete a.followupError
  h.emit('agent/error', { agent: a, error: new Error('boom') })
  await waitFor(() => a.sent.length === 1, 1500, 'revive after followup fix')
  h.dispose()
})

test('whenIdle rejection is contained and a later error can revive', async () => {
  const h = createHarness({ delayMs: 8 })
  const a = createAgent(h, 'session-a')
  await h.command(a, 'on')
  a.whenIdleImpl = async () => {
    throw new Error('idle waiter broken')
  }
  h.emit('agent/error', { agent: a, error: new Error('boom') })
  await waitFor(() => h.warnings.some((args) => String(args[0]).includes('whenIdle failed')), 1500, 'whenIdle warning')
  assert.equal(a.sent.length, 0)

  delete a.whenIdleImpl
  h.emit('agent/error', { agent: a, error: new Error('boom') })
  await waitFor(() => a.sent.length === 1, 1500, 'revive after whenIdle fix')
  h.dispose()
})

function createModel(provider = 'main', model = 'm1') {
  const selection = { provider, model }
  return {
    selection,
    selected: [],
    current() {
      return this.selection
    },
    select(next) {
      this.selected.push(next)
      this.selection = next
    },
  }
}

function createModelAgent(h, id, provider = 'main', model = 'm1') {
  const a = createAgent(h, id)
  a.model = createModel(provider, model)
  return a
}

function createLlm(unavailable = []) {
  return {
    unavailable: new Set(unavailable),
    resolved: [],
    async resolveCallConfig(config) {
      const key = `${config.provider}/${config.model}`
      if (this.unavailable.has(key)) throw new Error(`model unavailable: ${key}`)
      this.resolved.push(config)
      return { ...config }
    },
  }
}

function createStorage(initial = {}, options = {}) {
  const rows = new Map(Object.entries(initial))
  const markerRows = new Map(Object.entries(options.markers ?? {}))
  const storage = {
    rows,
    markerRows,
    puts: [],
    markerPuts: [],
    markerDeletes: [],
    closed: false,
    async open(spec) {
      if (options.openError) throw options.openError
      if (!/^[a-z][a-z0-9_]*$/.test(spec.name)) throw new Error('invalid unit name')
      if (spec.name === 'dsh_auto_resume_running') {
        if (options.markersOpenError) throw options.markersOpenError
        assert.deepEqual(Object.keys(spec.tables), ['running'])
        assert.equal(spec.version, 1)
        return {
          table(name) {
            if (name !== 'running') throw new Error('unknown table')
            return {
              entries() {
                return markerRows.entries()
              },
              async put(key, value) {
                if (options.markerPutError) throw options.markerPutError
                markerRows.set(key, value)
                storage.markerPuts.push(key)
              },
              async delete(key) {
                storage.markerDeletes.push(key)
                return markerRows.delete(key)
              },
            }
          },
          async close() {
            storage.closed = true
          },
        }
      }
      if (spec.name !== 'dsh_auto_resume') throw new Error(`unexpected domain ${spec.name}`)
      assert.deepEqual(Object.keys(spec.tables), ['toggles'])
      assert.equal(spec.version, 1)
      return {
        table(name) {
          if (name !== 'toggles') throw new Error('unknown table')
          return {
            entries() {
              return rows.entries()
            },
            async put(key, value) {
              if (options.putError) throw options.putError
              rows.set(key, value)
              storage.puts.push(key)
            },
          }
        },
        async close() {
          storage.closed = true
        },
      }
    },
  }
  return storage
}

function fallbackConfig(extra = {}) {
  return {
    delayMs: 8,
    failureThreshold: 3,
    failureWindowMinutes: 15,
    infiniteAttempts: true,
    fallbackModels: [
      { provider: 'fallback', model: 'f1' },
      { provider: 'backup', model: 'b1', reasoningEffort: 'high' },
    ],
    ...extra,
  }
}

function readModelOf(a) {
  return a.model.selection
}

test('native Config declares all volatile settings and defaults defaultEnabled to false', async () => {
  const { Config } = await import('../dist/index.js')
  assert.ok(Config && typeof Config.toJSON === 'function')
  const schema = Config.toJSON()
  const props = Config.dict
  for (const key of ['defaultEnabled', 'delayMs', 'continueText', 'failureThreshold', 'failureWindowMinutes', 'infiniteAttempts', 'reviveOnMaxTokens', 'restoreTodos', 'restoreInterruptedOnStartup', 'fallbackModels']) {
    assert.ok(props[key], `Config must declare ${key}`)
    assert.equal(props[key].meta.volatile, true, `${key} must be volatile`)
  }
  assert.equal(props.defaultEnabled.meta.default, false)
  assert.equal(props.infiniteAttempts.meta.default, true)
  assert.equal(props.reviveOnMaxTokens.meta.default, true)
  assert.equal(props.restoreTodos.meta.default, true)
  assert.equal(props.restoreInterruptedOnStartup.meta.default, false)
  assert.equal(props.failureThreshold.meta.default, 3)
  assert.equal(props.failureWindowMinutes.meta.default, 15)
  assert.deepEqual(props.fallbackModels.meta.default, [])
})

test('threshold: switches to the first fallback at the T-th failure, on the next revive only', async () => {
  const h = createHarness(fallbackConfig())
  const a = createModelAgent(h, 'session-a')
  h.services.llm = createLlm()
  await h.command(a, 'on')

  h.emit('agent/error', { agent: a, error: new Error('1') })
  await waitFor(() => a.sent.length === 1)
  assert.deepEqual(readModelOf(a), { provider: 'main', model: 'm1' }, 'failure 1 keeps main model')
  assert.equal(a.model.selected.length, 0)

  h.emit('agent/error', { agent: a, error: new Error('2') })
  await waitFor(() => a.sent.length === 2)
  assert.equal(a.model.selected.length, 0, 'failure 2 keeps main model')

  h.emit('agent/error', { agent: a, error: new Error('3') })
  await waitFor(() => a.sent.length === 3)
  assert.equal(a.model.selected.length, 1, 'one model switch')
  assert.deepEqual(a.model.selected[0], { provider: 'fallback', model: 'f1' })
  assert.match((await h.command(a, 'status')).text, /model fallback\/f1 · failures 0\/3/)
  assert.match((await h.command(a, 'status')).text, /next fallback backup\/b1/)
  h.dispose()
})

test('threshold T=1 switches on the first revival and respects reasoningEffort', async () => {
  const h = createHarness(fallbackConfig({ failureThreshold: 1, fallbackModels: [{ provider: 'fallback', model: 'f1', reasoningEffort: 'high' }] }))
  const a = createModelAgent(h, 'session-a')
  h.services.llm = createLlm()
  await h.command(a, 'on')
  h.emit('agent/error', { agent: a, error: new Error('boom') })
  await waitFor(() => a.sent.length === 1)
  assert.deepEqual(a.model.selected, [{ provider: 'fallback', model: 'f1', reasoningEffort: 'high' }])
  h.dispose()
})

test('streak TTL: a gap longer than failureWindowMinutes restarts the count at 1', async () => {
  const h = createHarness(fallbackConfig({ failureWindowMinutes: 0.001 })) // 60 ms
  const a = createModelAgent(h, 'session-a')
  h.services.llm = createLlm()
  await h.command(a, 'on')

  h.emit('agent/error', { agent: a, error: new Error('1') })
  await waitFor(() => a.sent.length === 1)
  await sleep(120) // > 60 ms window
  h.emit('agent/error', { agent: a, error: new Error('2') })
  await waitFor(() => a.sent.length === 2)
  assert.equal(a.model.selected.length, 0, 'gap restarts streak: still on main after 2 errors')
  assert.match((await h.command(a, 'status')).text, /failures 1\/3/)

  h.emit('agent/error', { agent: a, error: new Error('3') })
  await waitFor(() => a.sent.length === 3)
  h.emit('agent/error', { agent: a, error: new Error('4') })
  await waitFor(() => a.sent.length === 4)
  assert.equal(a.model.selected.length, 1, 'three failures within the window switch')
  assert.deepEqual(a.model.selected[0], { provider: 'fallback', model: 'f1' })
  h.dispose()
})

test('failureWindowMinutes=0 means no time limit; rapid failures reach the threshold', async () => {
  const h = createHarness(fallbackConfig({ failureWindowMinutes: 0 }))
  const a = createModelAgent(h, 'session-a')
  h.services.llm = createLlm()
  await h.command(a, 'on')
  for (let i = 1; i <= 3; i++) {
    h.emit('agent/error', { agent: a, error: new Error(`boom ${i}`) })
    await waitFor(() => a.sent.length === i)
  }
  assert.equal(a.model.selected.length, 1)
  assert.deepEqual(a.model.selected[0], { provider: 'fallback', model: 'f1' })
  h.dispose()
})

test('successful turn/end resets the failure streak and clears stopped; aborted does not reset', async () => {
  const h = createHarness(fallbackConfig({ failureThreshold: 3, infiniteAttempts: false }))
  const a = createModelAgent(h, 'session-a')
  h.services.llm = createLlm()
  await h.command(a, 'on')
  for (let i = 1; i <= 2; i++) {
    h.emit('agent/error', { agent: a, error: new Error(`boom ${i}`) })
    await waitFor(() => a.sent.length === i)
  }
  assert.match((await h.command(a, 'status')).text, /failures 2\/3/)
  h.emit('session/event', { id: 'session-a' }, { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } })
  assert.match((await h.command(a, 'status')).text, /failures 0\/3/)

  for (let i = 1; i <= 2; i++) {
    h.emit('agent/error', { agent: a, error: new Error(`again ${i}`) })
    await waitFor(() => a.sent.length === 2 + i)
  }
  h.emit('session/event', { id: 'session-a' }, { type: 'turn/end', data: { turn: 2, reason: { kind: 'aborted', reason: { kind: 'user' } } } })
  assert.match((await h.command(a, 'status')).text, /failures 2\/3/, 'aborted does not reset the streak')
  h.emit('session/event', { id: 'session-a' }, { type: 'turn/end', data: { turn: 3, reason: { kind: 'max-tokens' } } })
  assert.match((await h.command(a, 'status')).text, /failures 0\/3/, 'max-tokens counts as a successful turn')
  h.dispose()
})

test('foreign human message cancels the pending revive but does NOT reset the failure streak', async () => {
  const h = createHarness(fallbackConfig({ delayMs: 40 }))
  const a = createModelAgent(h, 'session-a')
  h.services.llm = createLlm()
  await h.command(a, 'on')
  h.emit('agent/error', { agent: a, error: new Error('1') })
  await waitFor(() => /failures 1\/3/.test('x') || true)
  a.human('hello')
  await sleep(70)
  assert.equal(a.sent.length, 0)
  assert.match((await h.command(a, 'status')).text, /failures 1\/3/)
  h.emit('agent/error', { agent: a, error: new Error('2') })
  await waitFor(() => a.sent.length === 1)
  assert.match((await h.command(a, 'status')).text, /failures 2\/3/)
  h.dispose()
})

test('manual model change resets the streak, stopped state and re-anchors the cycle', async () => {
  const h = createHarness(fallbackConfig({ failureThreshold: 1, infiniteAttempts: false }))
  const a = createModelAgent(h, 'session-a')
  h.services.llm = createLlm()
  await h.command(a, 'on')
  h.emit('agent/error', { agent: a, error: new Error('1') })
  await waitFor(() => a.sent.length === 1)
  assert.deepEqual(readModelOf(a), { provider: 'fallback', model: 'f1' })
  // User manually picks another model in the UI: external model/selection event.
  a.model.selection = { provider: 'manual', model: 'mm' }
  h.emit('session/event', { id: 'session-a' }, { type: 'model/selection', data: { provider: 'manual', model: 'mm' } })
  assert.match((await h.command(a, 'status')).text, /model manual\/mm · failures 0\/1/)
  assert.match((await h.command(a, 'status')).text, /next fallback fallback\/f1/)
  h.dispose()
})

test('infiniteAttempts=true cycles main -> fallback1 -> fallback2 -> main without stopping', async () => {
  const h = createHarness(fallbackConfig({ failureThreshold: 1 }))
  const a = createModelAgent(h, 'session-a')
  h.services.llm = createLlm()
  await h.command(a, 'on')
  const expected = [
    { provider: 'fallback', model: 'f1' },
    { provider: 'backup', model: 'b1', reasoningEffort: 'high' },
    { provider: 'main', model: 'm1' },
    { provider: 'fallback', model: 'f1' },
  ]
  for (let i = 0; i < expected.length; i++) {
    h.emit('agent/error', { agent: a, error: new Error(`boom ${i}`) })
    await waitFor(() => a.sent.length === i + 1)
    assert.deepEqual(readModelOf(a), expected[i], `switch ${i + 1}`)
    assert.doesNotMatch((await h.command(a, 'status')).text, /stopped/)
  }
  assert.equal(a.sent.length, 4, 'never stops while infiniteAttempts is true')
  h.dispose()
})

test('infiniteAttempts=false stops after the chain is exhausted; status explains; re-enable clears stopped', async () => {
  const h = createHarness(fallbackConfig({ failureThreshold: 1, infiniteAttempts: false }))
  const a = createModelAgent(h, 'session-a')
  h.services.llm = createLlm()
  await h.command(a, 'on')
  h.emit('agent/error', { agent: a, error: new Error('1') })
  await waitFor(() => a.sent.length === 1)
  assert.deepEqual(readModelOf(a), { provider: 'fallback', model: 'f1' })
  h.emit('agent/error', { agent: a, error: new Error('2') })
  await waitFor(() => a.sent.length === 2)
  assert.deepEqual(readModelOf(a), { provider: 'backup', model: 'b1', reasoningEffort: 'high' })
  h.emit('agent/error', { agent: a, error: new Error('3') })
  await waitFor(() => /stopped: chain exhausted after 1 failures on backup\/b1/.test('x') || true)
  await sleep(30)
  assert.equal(a.sent.length, 2, 'no continuation after exhaustion')
  assert.deepEqual(readModelOf(a), { provider: 'backup', model: 'b1', reasoningEffort: 'high' })
  const status = (await h.command(a, 'status')).text
  assert.match(status, /^autoresume: ON \(explicit\) · stopped: chain exhausted after 1 failures on backup\/b1/)
  h.emit('agent/error', { agent: a, error: new Error('4') })
  await sleep(30)
  assert.equal(a.sent.length, 2, 'still stopped')
  await h.command(a, 'on')
  assert.match((await h.command(a, 'status')).text, /failures 0\/1/)
  h.emit('agent/error', { agent: a, error: new Error('5') })
  await waitFor(() => a.sent.length === 3, 1500, 'revive after re-enable')
  h.dispose()
})

test('empty fallback chain: infiniteAttempts=true keeps continuing on the current route forever', async () => {
  const h = createHarness(fallbackConfig({ failureThreshold: 1, infiniteAttempts: true, fallbackModels: [] }))
  const a = createModelAgent(h, 'session-a')
  h.services.llm = createLlm()
  await h.command(a, 'on')
  for (let i = 1; i <= 4; i++) {
    h.emit('agent/error', { agent: a, error: new Error(`boom ${i}`) })
    await waitFor(() => a.sent.length === i)
  }
  assert.equal(a.model.selected.length, 0)
  assert.doesNotMatch((await h.command(a, 'status')).text, /stopped/)
  h.dispose()
})

test('empty fallback chain: infiniteAttempts=false stops after T failures on the current route', async () => {
  const h = createHarness(fallbackConfig({ failureThreshold: 2, infiniteAttempts: false, fallbackModels: [] }))
  const a = createModelAgent(h, 'session-a')
  h.services.llm = createLlm()
  await h.command(a, 'on')
  h.emit('agent/error', { agent: a, error: new Error('1') })
  await waitFor(() => a.sent.length === 1)
  h.emit('agent/error', { agent: a, error: new Error('2') })
  await sleep(60)
  assert.equal(a.sent.length, 1, 'the T-th revival stops instead of continuing on an exhausted chain')
  assert.match((await h.command(a, 'status')).text, /stopped: chain exhausted after 2 failures on main\/m1/)
  h.emit('agent/error', { agent: a, error: new Error('3') })
  await sleep(40)
  assert.equal(a.sent.length, 1)
  h.dispose()
})

test('unavailable fallback candidates are skipped without burning attempts; last working fallback is used', async () => {
  const h = createHarness(fallbackConfig({ failureThreshold: 1 }))
  const a = createModelAgent(h, 'session-a')
  h.services.llm = createLlm(['fallback/f1'])
  await h.command(a, 'on')
  h.emit('agent/error', { agent: a, error: new Error('1') })
  await waitFor(() => a.sent.length === 1)
  assert.deepEqual(a.model.selected, [{ provider: 'backup', model: 'b1', reasoningEffort: 'high' }])
  assert.ok(h.warnings.some((args) => String(args[0]).includes('skipping unavailable fallback model fallback/f1')))
  h.dispose()
})

test('missing llm service or model API leaves continuation working on the current route', async () => {
  const h = createHarness(fallbackConfig({ failureThreshold: 1 }))
  const a = createModelAgent(h, 'session-a')
  await h.command(a, 'on')
  h.emit('agent/error', { agent: a, error: new Error('1') })
  await waitFor(() => a.sent.length === 1)
  assert.equal(a.model.selected.length, 0)
  assert.ok(h.warnings.some((args) => String(args[0]).includes('LLM service unavailable')))

  const b = createAgent(h, 'session-b')
  h.services.llm = createLlm()
  await h.command(b, 'on')
  h.emit('agent/error', { agent: b, error: new Error('1') })
  await waitFor(() => b.sent.length === 1)
  assert.equal(b.sent.length, 1, 'plain continuation still sent without model API')
  h.dispose()
})

test('durable toggles: explicit on/off survives a fresh plugin instance (simulated reload)', async () => {
  const storage = createStorage()
  const h1 = createHarness({ delayMs: 8 }, { services: { storageDomain: storage } })
  const a = createAgent(h1, 'session-a')
  const b = createAgent(h1, 'session-b')
  await h1.command(a, 'on')
  await h1.command(b, 'off')
  assert.equal(storage.rows.get('session-a').enabled, true)
  assert.equal(storage.rows.get('session-b').enabled, false)
  h1.dispose()

  const h2 = createHarness({ delayMs: 8 }, { services: { storageDomain: storage } })
  const a2 = createAgent(h2, 'session-a')
  const b2 = createAgent(h2, 'session-b')
  assert.match((await h2.command(a2, 'status')).text, /^autoresume: ON \(explicit, saved\)/)
  assert.match((await h2.command(b2, 'status')).text, /^autoresume: OFF \(explicit, saved\)/)
  h2.emit('agent/error', { agent: a2, error: new Error('boom') })
  await waitFor(() => a2.sent.length === 1, 1500, 'revive after reload')
  h2.dispose()
})

test('storageDomain arriving after plugin activation (Cordis inject) loads saved toggles and persists early choices', async () => {
  const storage = createStorage({ 'saved-on': { enabled: true, explicit: true, updatedAt: 1 } })
  let injectedDeps = null
  let injectCallback = null
  const h = createHarness({ delayMs: 8 }, {
    services: {},
    ctx: {
      inject(deps, cb) {
        injectedDeps = [...deps]
        injectCallback = cb
        return { dispose() {} }
      },
    },
  })
  assert.deepEqual(injectedDeps, ['storageDomain'])
  assert.equal(typeof injectCallback, 'function')
  const saved = createAgent(h, 'saved-on')
  const manual = createAgent(h, 'manual')
  // Events and commands issued before storageDomain activates wait for the
  // initial storage attach instead of silently running on memory-only defaults.
  h.emit('agent/error', { agent: saved, error: new Error('boom') })
  const pending = h.command(manual, 'on')
  assert.equal(storage.rows.has('manual'), false)

  h.services.storageDomain = storage
  injectCallback({ get: (name) => h.services[name] })

  const result = await pending
  assert.match(result.text, /^autoresume: ON \(explicit, saved\)/)
  assert.equal(storage.rows.get('manual').enabled, true)
  await waitFor(() => saved.sent.length === 1, 1500, 'saved toggle loaded from late storage')
  assert.match((await h.command(saved, 'status')).text, /^autoresume: ON \(explicit, saved\)/)
  h.dispose()

  const h2 = createHarness({ delayMs: 8 }, { services: { storageDomain: storage } })
  const manual2 = createAgent(h2, 'manual')
  assert.match((await h2.command(manual2, 'status')).text, /^autoresume: ON \(explicit, saved\)/)
  h2.dispose()
})

test('defaultEnabled=true makes new sessions ON by default; explicit off overrides it and is saved', async () => {
  const storage = createStorage()
  const h = createHarness({ delayMs: 8, defaultEnabled: true }, { services: { storageDomain: storage } })
  const a = createAgent(h, 'session-a')
  assert.match((await h.command(a, 'status')).text, /^autoresume: ON \(default\)/)
  await h.command(a, 'off')
  assert.match((await h.command(a, 'status')).text, /^autoresume: OFF \(explicit, saved\)/)
  h.emit('agent/error', { agent: a, error: new Error('boom') })
  await sleep(40)
  assert.equal(a.sent.length, 0)
  h.dispose()
})

test('live defaultEnabled update via internal/update: default sessions follow, explicit sessions stay, OFF cancels pending', async () => {
  const h = createHarness({ delayMs: 60, defaultEnabled: false })
  const a = createAgent(h, 'session-a')
  const b = createAgent(h, 'session-b')
  await h.command(b, 'on')
  assert.match((await h.command(a, 'status')).text, /^autoresume: OFF \(default\)/)

  h.emit('internal/update', { defaultEnabled: true, delayMs: 60 }, () => undefined)
  assert.match((await h.command(a, 'status')).text, /^autoresume: ON \(default\)/)
  assert.match((await h.command(b, 'status')).text, /^autoresume: ON \(explicit\)/)

  h.emit('agent/error', { agent: a, error: new Error('boom') })
  await sleep(15)
  h.emit('internal/update', { defaultEnabled: false, delayMs: 60 }, () => undefined)
  assert.match((await h.command(a, 'status')).text, /^autoresume: OFF \(default\)/)
  assert.match((await h.command(b, 'status')).text, /^autoresume: ON \(explicit\)/)
  await sleep(100)
  assert.equal(a.sent.length, 0, 'turning default OFF cancels pending revive for default session')
  h.emit('agent/error', { agent: b, error: new Error('boom') })
  await waitFor(() => b.sent.length === 1, 1500, 'explicit ON unaffected by default OFF')
  h.dispose()
})

test('storage open failure fails open with live default and warnings; toggle still works in memory', async () => {
  const storage = createStorage({}, { openError: new Error('disk broken') })
  const h = createHarness({ delayMs: 8 }, { services: { storageDomain: storage } })
  const a = createAgent(h, 'session-a')
  assert.match((await h.command(a, 'status')).text, /^autoresume: OFF \(default\)/)
  await h.command(a, 'on')
  assert.match((await h.command(a, 'status')).text, /^autoresume: ON \(explicit\)/)
  assert.ok(h.warnings.some((args) => String(args[0]).includes('could not open toggle storage')))
  h.dispose()
})

test('invalid stored toggle records are ignored with a warning; valid ones load', async () => {
  const storage = createStorage({ bad: { enabled: 'yes' }, good: { enabled: true, explicit: true, updatedAt: 1 } })
  const h = createHarness({ delayMs: 8 }, { services: { storageDomain: storage } })
  const bad = createAgent(h, 'bad')
  const good = createAgent(h, 'good')
  assert.match((await h.command(bad, 'status')).text, /^autoresume: OFF \(default\)/)
  assert.match((await h.command(good, 'status')).text, /^autoresume: ON \(explicit, saved\)/)
  assert.ok(h.warnings.some((args) => String(args[0]).includes('invalid stored autoresume toggle')))
  h.dispose()
})

test('short failure window relative to delayMs logs a warning', () => {
  const h = createHarness({ delayMs: 5000, failureWindowMinutes: 0.05 })
  assert.ok(h.warnings.some((args) => String(args[0]).includes('not longer than delayMs')))
  h.dispose()
})

test('persistence put failure is contained and the toggle still applies in memory', async () => {
  const storage = createStorage({}, { putError: new Error('disk full') })
  const h = createHarness({ delayMs: 8 }, { services: { storageDomain: storage } })
  const a = createAgent(h, 'session-a')
  const result = await h.command(a, 'on')
  assert.equal(result.kind, 'success')
  assert.match(result.text, /^autoresume: ON \(explicit\)/)
  assert.ok(h.warnings.some((args) => String(args[0]).includes('could not persist')))
  h.dispose()
})

function exposeAgent(h, ...agents) {
  h.services.agents = {
    get(id) {
      return agents.find(agent => agent.id === id)
    },
  }
}

test('max-tokens turn/end revives on the current model without counting as a failure or switching', async () => {
  const h = createHarness(fallbackConfig({ delayMs: 10, failureThreshold: 1 }))
  const a = createModelAgent(h, 'session-a')
  h.services.llm = createLlm()
  exposeAgent(h, a)
  await h.command(a, 'on')
  a.setBusy(true)
  h.emit('session/event', { id: 'session-a' }, { type: 'turn/end', data: { turn: 1, reason: { kind: 'max-tokens' } } })
  await sleep(30)
  assert.equal(a.sent.length, 0, 'must wait for the agent to become idle')
  a.setBusy(false)
  await waitFor(() => a.sent.length === 1, 1500, 'max-tokens revival')
  assert.deepEqual(a.sent[0].content, [{ type: 'text', text: 'continue' }])
  assert.equal(a.sent[0].source.kind, 'dsh-auto-resume')
  assert.deepEqual(readModelOf(a), { provider: 'main', model: 'm1' })
  assert.equal(a.model.selected.length, 0, 'max-tokens must not trigger a fallback switch')
  assert.match((await h.command(a, 'status')).text, /failures 0\/1/)
  h.dispose()
})

test('reviveOnMaxTokens=false disables max-tokens revival while the chat stays ON', async () => {
  const h = createHarness({ delayMs: 8, defaultEnabled: true, reviveOnMaxTokens: false })
  const a = createModelAgent(h, 'session-a')
  exposeAgent(h, a)
  h.emit('session/event', { id: 'session-a' }, { type: 'turn/end', data: { turn: 1, reason: { kind: 'max-tokens' } } })
  await sleep(40)
  assert.equal(a.sent.length, 0)
  assert.match((await h.command(a, 'status')).text, /^autoresume: ON/)
  h.dispose()
})

test('aborted turn/end never schedules a max-tokens revival', async () => {
  const h = createHarness({ delayMs: 8, defaultEnabled: true })
  const a = createModelAgent(h, 'session-a')
  exposeAgent(h, a)
  h.emit('session/event', { id: 'session-a' }, { type: 'turn/end', data: { turn: 1, reason: { kind: 'aborted', reason: { kind: 'user' } } } })
  await sleep(40)
  assert.equal(a.sent.length, 0)
  h.dispose()
})

test('a human message during the delay cancels a pending max-tokens revival; streak stays 0', async () => {
  const h = createHarness({ delayMs: 40, defaultEnabled: true })
  const a = createModelAgent(h, 'session-a')
  exposeAgent(h, a)
  h.emit('session/event', { id: 'session-a' }, { type: 'turn/end', data: { turn: 1, reason: { kind: 'max-tokens' } } })
  await sleep(10)
  a.human('I will handle it')
  await sleep(70)
  assert.equal(a.sent.length, 0)
  assert.match((await h.command(a, 'status')).text, /failures 0\/3/)
  h.dispose()
})

test('max-tokens revival re-arms an active disarmed goal and continues', async () => {
  const goals = createGoals({ ...activeDisarmedGoal })
  const h = createHarness({ delayMs: 8, defaultEnabled: true }, { services: { goals } })
  const a = createModelAgent(h, 'session-a')
  exposeAgent(h, a)
  h.emit('session/event', { id: 'session-a' }, { type: 'turn/end', data: { turn: 1, reason: { kind: 'max-tokens' } } })
  await waitFor(() => a.sent.length === 1, 1500, 'max-tokens revival with goal')
  assert.equal(goals.calls.length, 1)
  assert.deepEqual(goals.calls[0].ref, { id: 'goal-1', revision: 7 })
  h.dispose()
})

test('turning reviveOnMaxTokens off via internal/update cancels a pending max-tokens revival', async () => {
  const h = createHarness({ delayMs: 50, defaultEnabled: true })
  const a = createModelAgent(h, 'session-a')
  exposeAgent(h, a)
  h.emit('session/event', { id: 'session-a' }, { type: 'turn/end', data: { turn: 1, reason: { kind: 'max-tokens' } } })
  h.emit('internal/update', { delayMs: 50, defaultEnabled: true, reviveOnMaxTokens: false }, () => undefined)
  await sleep(80)
  assert.equal(a.sent.length, 0)
  h.dispose()
})

test('running markers follow turn/start and turn/end for root sessions only, and survive errors', async () => {
  const storage = createStorage()
  const h = createHarness({ defaultEnabled: true, delayMs: 5000 }, { services: { storageDomain: storage } })
  const a = createModelAgent(h, 'session-a')
  exposeAgent(h, a)
  await sleep(20)

  h.emit('session/event', { id: 'session-a', header: {} }, { type: 'turn/start', data: {} })
  await waitFor(() => storage.markerRows.has('session-a'), 500, 'marker on turn/start')
  h.emit('session/event', { id: 'session-a', header: {} }, { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } })
  await waitFor(() => !storage.markerRows.has('session-a'), 500, 'marker cleared on completion')

  h.emit('session/event', { id: 'child-1', header: { origin: 'subagent' } }, { type: 'turn/start', data: {} })
  await sleep(20)
  assert.equal(storage.markerRows.has('child-1'), false, 'subagent sessions are never marked')

  h.emit('session/event', { id: 'session-a', header: {} }, { type: 'turn/start', data: {} })
  await waitFor(() => storage.markerRows.has('session-a'), 500, 'marker before failure')
  h.emit('session/event', { id: 'session-a', header: {} }, { type: 'turn/end', data: { turn: 2, reason: { kind: 'error', error: {} } } })
  await sleep(20)
  assert.equal(storage.markerRows.has('session-a'), true, 'failed turn keeps the marker for startup recovery')
  h.dispose()
})

test('restoreInterruptedOnStartup defaults to OFF and does not touch marked sessions', async () => {
  const storage = createStorage({ 'session-a': { enabled: true, explicit: true, updatedAt: 1 } }, { markers: { 'session-a': { updatedAt: 1 } } })
  const h = createHarness({ delayMs: 10, defaultEnabled: false }, { services: { storageDomain: storage } })
  const a = createModelAgent(h, 'session-a')
  a.session = { id: 'session-a', header: {}, snapshotEvents: () => [{ type: 'turn/start', seq: 1, data: {} }] }
  let calls = 0
  h.services.sessionController = { async resolveAgent() { calls += 1; return { agent: a } } }
  exposeAgent(h, a)
  await sleep(40)
  assert.equal(calls, 0)
  assert.equal(a.sent.length, 0)
  assert.equal(storage.markerRows.has('session-a'), true)
  h.dispose()
})

test('restoreInterruptedOnStartup=true resolves marked interrupted sessions with saved explicit ON and revives them', async () => {
  const storage = createStorage({ 'session-a': { enabled: true, explicit: true, updatedAt: 1 } }, { markers: { 'session-a': { updatedAt: 1 } } })
  const h = createHarness({ delayMs: 10, defaultEnabled: false, restoreInterruptedOnStartup: true }, { services: { storageDomain: storage } })
  const a = createModelAgent(h, 'session-a')
  a.session = { id: 'session-a', header: {}, snapshotEvents: () => [{ type: 'turn/start', seq: 1, data: {} }] }
  const calls = []
  h.services.sessionController = { async resolveAgent(id) { calls.push(id); return { agent: a } } }
  exposeAgent(h, a)
  await waitFor(() => a.sent.length === 1, 1500, 'startup restore revive')
  assert.deepEqual(calls, ['session-a'])
  assert.equal(a.sent[0].source.kind, 'dsh-auto-resume')
  assert.deepEqual(a.sent[0].content, [{ type: 'text', text: 'continue' }])
  h.dispose()
})

test('startup restore clears the marker and does not revive a session whose latest turn completed', async () => {
  const storage = createStorage({ 'session-a': { enabled: true, explicit: true, updatedAt: 1 } }, { markers: { 'session-a': { updatedAt: 1 } } })
  const h = createHarness({ delayMs: 10, defaultEnabled: false, restoreInterruptedOnStartup: true }, { services: { storageDomain: storage } })
  const a = createModelAgent(h, 'session-a')
  a.session = { id: 'session-a', header: {}, snapshotEvents: () => [{ type: 'turn/end', seq: 2, data: { turn: 1, reason: { kind: 'completed' } } }] }
  const calls = []
  h.services.sessionController = { async resolveAgent(id) { calls.push(id); return { agent: a } } }
  exposeAgent(h, a)
  await waitFor(() => calls.length === 1, 1000, 'resolveAgent')
  await waitFor(() => !storage.markerRows.has('session-a'), 1000, 'stale marker cleared')
  await sleep(30)
  assert.equal(a.sent.length, 0)
  h.dispose()
})

test('startup restore ignores marked sessions that are OFF and clears their markers without restoring them', async () => {
  const storage = createStorage({}, { markers: { 'session-off': { updatedAt: 1 } } })
  const h = createHarness({ delayMs: 10, defaultEnabled: false, restoreInterruptedOnStartup: true }, { services: { storageDomain: storage } })
  let calls = 0
  h.services.sessionController = { async resolveAgent() { calls += 1; return { error: { code: 'unexpected' } } } }
  await waitFor(() => !storage.markerRows.has('session-off'), 1000, 'marker cleared for OFF session')
  assert.equal(calls, 0)
  h.dispose()
})

test('startup restore isolates resolveAgent failures and clears only not-found markers', async () => {
  const storage = createStorage({
    'session-throw': { enabled: true, explicit: true, updatedAt: 1 },
    'session-missing': { enabled: true, explicit: true, updatedAt: 1 },
    'session-broken': { enabled: true, explicit: true, updatedAt: 1 },
    'session-good': { enabled: true, explicit: true, updatedAt: 1 },
  }, {
    markers: {
      'session-throw': { updatedAt: 1 },
      'session-missing': { updatedAt: 1 },
      'session-broken': { updatedAt: 1 },
      'session-good': { updatedAt: 1 },
    },
  })
  const h = createHarness(
    { delayMs: 8, defaultEnabled: false, restoreInterruptedOnStartup: true },
    { services: { storageDomain: storage } },
  )
  const good = createModelAgent(h, 'session-good')
  good.session = {
    id: 'session-good',
    header: {},
    snapshotEvents: () => [{ type: 'turn/start', seq: 1, data: {} }],
  }
  const calls = []
  h.services.sessionController = {
    async resolveAgent(id) {
      calls.push(id)
      if (id === 'session-throw') throw new Error('session disk unreadable')
      if (id === 'session-missing') return { error: { code: 'session/not-found' } }
      if (id === 'session-broken') return { error: { code: 'gateway/internal', message: 'cannot open session' } }
      return { agent: good }
    },
  }
  exposeAgent(h, good)

  await waitFor(() => good.sent.length === 1, 1500, 'healthy marked session revived')
  assert.deepEqual(calls, ['session-throw', 'session-missing', 'session-broken', 'session-good'])
  assert.equal(storage.markerRows.has('session-throw'), true, 'unexpected resolution failure keeps the marker for a later retry')
  assert.equal(storage.markerRows.has('session-missing'), false, 'a deleted session must not be retried forever')
  assert.equal(storage.markerRows.has('session-broken'), true, 'other host errors keep the marker for a later retry')
  assert.ok(h.warnings.some((args) => String(args[0]).includes('could not restore session session-throw')))
  assert.ok(h.warnings.some((args) => String(args[0]).includes('could not restore session session-broken')))
  h.dispose()
})

test('startup restore clears a saved marker for a managed subagent without reviving it', async () => {
  const storage = createStorage(
    { 'child-1': { enabled: true, explicit: true, updatedAt: 1 } },
    { markers: { 'child-1': { updatedAt: 1 } } },
  )
  const h = createHarness(
    { delayMs: 8, defaultEnabled: false, restoreInterruptedOnStartup: true },
    { services: { storageDomain: storage } },
  )
  const root = createModelAgent(h, 'root-1')
  const child = createModelAgent(h, 'child-1')
  child.session = {
    id: 'child-1',
    header: { origin: 'subagent' },
    snapshotEvents: () => [{ type: 'turn/start', seq: 1, data: {} }],
  }
  h.services.subagents = {
    rootOf(agent) {
      return agent === child ? root : undefined
    },
  }
  let calls = 0
  h.services.sessionController = { async resolveAgent() { calls += 1; return { agent: child } } }
  exposeAgent(h, root, child)

  await waitFor(() => calls === 1, 1000, 'subagent resolution')
  await waitFor(() => !storage.markerRows.has('child-1'), 1000, 'subagent marker cleared')
  await sleep(30)
  assert.equal(child.sent.length, 0)
  h.dispose()
})

test('startup restore skips a marked session whose agent is already running', async () => {
  const storage = createStorage(
    { 'session-running': { enabled: true, explicit: true, updatedAt: 1 } },
    { markers: { 'session-running': { updatedAt: 1 } } },
  )
  const h = createHarness(
    { delayMs: 8, defaultEnabled: false, restoreInterruptedOnStartup: true },
    { services: { storageDomain: storage } },
  )
  const a = createModelAgent(h, 'session-running')
  a.status = 'running'
  a.idle = false
  a.session = {
    id: 'session-running',
    header: {},
    snapshotEvents: () => [{ type: 'turn/start', seq: 1, data: {} }],
  }
  let calls = 0
  h.services.sessionController = { async resolveAgent() { calls += 1; return { agent: a } } }
  exposeAgent(h, a)

  await h.command(a, 'status')
  await sleep(50)
  assert.equal(calls, 0, 'an already live running agent must not be resolved a second time')
  assert.equal(a.sent.length, 0)
  assert.equal(storage.markerRows.has('session-running'), true)
  h.dispose()
})

test('a running-marker storage failure is contained; toggles stay durable and a warning is logged', async () => {
  const storage = createStorage({}, { markersOpenError: new Error('marker disk broken') })
  const h = createHarness({ delayMs: 10 }, { services: { storageDomain: storage } })
  const a = createModelAgent(h, 'session-a')
  exposeAgent(h, a)
  const result = await h.command(a, 'on')
  assert.match(result.text, /^autoresume: ON \(explicit, saved\)/)
  assert.equal(storage.rows.get('session-a').enabled, true)
  assert.ok(h.warnings.some((args) => String(args[0]).includes('could not open running-marker storage')))
  h.dispose()
})

/** Minimal session log double that rejects re-entrant appends like the real Session. */
function createTodoSession(harness, id) {
  const events = []
  let publishing = false
  const session = {
    id,
    header: {},
    events,
    append(type, data = {}) {
      if (publishing) throw new Error('re-entrant append rejected')
      const event = { type, data }
      events.push(event)
      publishing = true
      try {
        harness.emit('session/event', session, event)
      } finally {
        publishing = false
      }
      return event
    },
    snapshotEvents() {
      return [...events]
    },
  }
  return session
}

const todoSample = [
  { content: 'read the code', status: 'in_progress' },
  { content: 'write the fix', status: 'pending' },
]

test('todo restore: the last visible checklist is re-published when the revived turn starts', async () => {
  const h = createHarness({ delayMs: 10, defaultEnabled: true })
  const a = createModelAgent(h, 'session-a')
  const session = createTodoSession(h, 'session-a')
  a.session = session
  exposeAgent(h, a)

  session.append('turn/start', { turn: 1 })
  session.append('todo/write', { todos: todoSample })
  h.emit('agent/error', { agent: a, error: new Error('provider down') })
  session.append('turn/end', { turn: 1, reason: { kind: 'error', error: { message: 'provider down' } } })
  await waitFor(() => a.sent.length === 1, 1500, 'revive sent')
  assert.equal(session.events.filter(event => event.type === 'todo/write').length, 1,
    'nothing is restored before the next turn starts')

  session.append('turn/start', { turn: 2 })
  await waitFor(() => session.events.filter(event => event.type === 'todo/write').length === 2, 500, 'todo restore')
  const writes = session.events.filter(event => event.type === 'todo/write')
  assert.deepEqual(writes[1].data.todos, todoSample)
  const restoredAt = session.events.indexOf(writes[1])
  const revivedStart = session.events.findIndex(event => event.type === 'turn/start' && event.data.turn === 2)
  assert.ok(restoredAt > revivedStart, 'the restored snapshot lands after the new turn/start')
  assert.ok(!h.warnings.some(args => String(args[0]).includes('could not restore the todo list')))

  // Consumed once: a later ordinary turn does not resurrect the old list again.
  session.append('turn/end', { turn: 2, reason: { kind: 'completed' } })
  session.append('turn/start', { turn: 3 })
  await sleep(20)
  assert.equal(session.events.filter(event => event.type === 'todo/write').length, 2)
  h.dispose()
})

test('todo restore: a manual continuation after a failed turn also restores the list (autoresume OFF)', async () => {
  const h = createHarness({ delayMs: 10, defaultEnabled: false })
  const a = createModelAgent(h, 'session-a')
  const session = createTodoSession(h, 'session-a')
  a.session = session
  exposeAgent(h, a)

  session.append('turn/start', { turn: 1 })
  session.append('todo/write', { todos: todoSample })
  session.append('turn/end', { turn: 1, reason: { kind: 'error', error: { message: 'provider down' } } })
  await sleep(20)
  assert.equal(a.sent.length, 0)
  assert.equal(session.events.filter(event => event.type === 'todo/write').length, 1)

  session.append('turn/start', { turn: 2 })
  await waitFor(() => session.events.filter(event => event.type === 'todo/write').length === 2, 500, 'manual todo restore')
  assert.deepEqual(session.events.filter(event => event.type === 'todo/write')[1].data.todos, todoSample)
  h.dispose()
})

test('todo restore: max-tokens cut-off restores the checklist on the revived turn', async () => {
  const h = createHarness({ delayMs: 10, defaultEnabled: true })
  const a = createModelAgent(h, 'session-a')
  const session = createTodoSession(h, 'session-a')
  a.session = session
  exposeAgent(h, a)

  session.append('turn/start', { turn: 1 })
  session.append('todo/write', { todos: todoSample })
  session.append('turn/end', { turn: 1, reason: { kind: 'max-tokens' } })
  await waitFor(() => a.sent.length === 1, 1500, 'max-tokens revive')
  session.append('turn/start', { turn: 2 })
  await waitFor(() => session.events.filter(event => event.type === 'todo/write').length === 2, 500, 'todo restore')
  assert.deepEqual(session.events.filter(event => event.type === 'todo/write')[1].data.todos, todoSample)
  h.dispose()
})

test('todo restore: restoreTodos=false disables the restore entirely', async () => {
  const h = createHarness({ delayMs: 10, defaultEnabled: true, restoreTodos: false })
  const a = createModelAgent(h, 'session-a')
  const session = createTodoSession(h, 'session-a')
  a.session = session
  exposeAgent(h, a)

  session.append('turn/start', { turn: 1 })
  session.append('todo/write', { todos: todoSample })
  h.emit('agent/error', { agent: a, error: new Error('provider down') })
  session.append('turn/end', { turn: 1, reason: { kind: 'error', error: { message: 'provider down' } } })
  await waitFor(() => a.sent.length === 1, 1500, 'revive sent')
  session.append('turn/start', { turn: 2 })
  await sleep(30)
  assert.equal(session.events.filter(event => event.type === 'todo/write').length, 1)
  h.dispose()
})

test('todo restore: a completed turn does not resurrect a stale checklist on the next turn', async () => {
  const h = createHarness({ delayMs: 10, defaultEnabled: true })
  const a = createModelAgent(h, 'session-a')
  const session = createTodoSession(h, 'session-a')
  a.session = session
  exposeAgent(h, a)

  session.append('turn/start', { turn: 1 })
  session.append('todo/write', { todos: todoSample })
  session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
  session.append('turn/start', { turn: 2 })
  await sleep(30)
  assert.equal(session.events.filter(event => event.type === 'todo/write').length, 1)
  h.dispose()
})

test('todo restore: an explicitly emptied list is not restored', async () => {
  const h = createHarness({ delayMs: 10, defaultEnabled: true })
  const a = createModelAgent(h, 'session-a')
  const session = createTodoSession(h, 'session-a')
  a.session = session
  exposeAgent(h, a)

  session.append('turn/start', { turn: 1 })
  session.append('todo/write', { todos: todoSample })
  session.append('todo/write', { todos: [] })
  h.emit('agent/error', { agent: a, error: new Error('provider down') })
  session.append('turn/end', { turn: 1, reason: { kind: 'error', error: { message: 'provider down' } } })
  await waitFor(() => a.sent.length === 1, 1500, 'revive sent')
  session.append('turn/start', { turn: 2 })
  await sleep(30)
  assert.equal(session.events.filter(event => event.type === 'todo/write').length, 2)
  h.dispose()
})

test('todo restore: a manual continuation restores the list even without an agents registry', async () => {
  const h = createHarness({ delayMs: 10, defaultEnabled: false })
  const a = createModelAgent(h, 'session-a')
  const session = createTodoSession(h, 'session-a')
  a.session = session
  // No exposeAgent(h, a): the host cannot resolve the live agent by id, and
  // the chat never had autoresume state. The todo snapshot is kept per session.
  session.append('turn/start', { turn: 1 })
  session.append('todo/write', { todos: todoSample })
  session.append('turn/end', { turn: 1, reason: { kind: 'error', error: { message: 'provider down' } } })
  await sleep(20)
  assert.equal(a.sent.length, 0)

  session.append('turn/start', { turn: 2 })
  await waitFor(() => session.events.filter(event => event.type === 'todo/write').length === 2, 500, 'todo restore')
  assert.deepEqual(session.events.filter(event => event.type === 'todo/write')[1].data.todos, todoSample)
  h.dispose()
})

test('parked followups and steers use canonical DSH inbox targets when followup/steer refuse them', async () => {
  const h = createHarness({ delayMs: 8 })
  const a = createAgent(h, 'session-a')
  await h.command(a, 'on')
  const later = a.queue('later', 'nextTurn')
  const urgent = a.queue('urgent', 'nextStep')
  a.followupError = new Error('followup refused')
  a.steerError = new Error('steer refused')

  h.emit('agent/error', { agent: a, error: new Error('boom') })
  await waitFor(
    () => h.warnings.some((args) => String(args[0]).includes('restoring it directly to the inbox'))
      && a.inbox.nextTurn.length === 1 && a.inbox.nextStep.length === 1,
    1000,
    'parked inputs restored directly to both inbox queues',
  )
  assert.equal(a.inbox.nextTurn[0].id, later.id)
  assert.equal(a.inbox.nextStep[0].id, urgent.id)
  assert.equal(a.inbox.nextTurn[0].content[0].text, 'later')
  assert.equal(a.inbox.nextStep[0].content[0].text, 'urgent')
  assert.equal(a.sent.length, 0)
  assert.equal(a.steered.length, 0)
  assert.ok(h.warnings.some((args) => String(args[0]).includes('restoring it directly to the inbox')))
  h.dispose()
})

test('finite fallback stops when every remaining candidate is unavailable', async () => {
  const h = createHarness(fallbackConfig({ failureThreshold: 1, infiniteAttempts: false }))
  const a = createModelAgent(h, 'session-a')
  h.services.llm = createLlm(['fallback/f1', 'backup/b1'])
  await h.command(a, 'on')
  h.emit('agent/error', { agent: a, error: new Error('1') })
  await waitFor(() => (h.warnings.some((args) => String(args[0]).includes('no fallback model could be applied and infinite attempts are disabled'))), 1000, 'finite stop warning')
  await sleep(30)
  assert.equal(a.sent.length, 0, 'no continuation on the exhausted route')
  assert.deepEqual(a.model.selected, [])
  assert.match((await h.command(a, 'status')).text, /^autoresume: ON \(explicit\) · stopped: chain exhausted after 1 failures on main\/m1/)
  h.emit('agent/error', { agent: a, error: new Error('2') })
  await sleep(30)
  assert.equal(a.sent.length, 0, 'the stopped state stays in force')
  h.dispose()
})

test('infinite fallback still continues on the current route when every candidate is unavailable', async () => {
  const h = createHarness(fallbackConfig({ failureThreshold: 1, infiniteAttempts: true }))
  const a = createModelAgent(h, 'session-a')
  h.services.llm = createLlm(['fallback/f1', 'backup/b1'])
  await h.command(a, 'on')
  h.emit('agent/error', { agent: a, error: new Error('1') })
  await waitFor(() => a.sent.length === 1, 1000, 'continuation after unavailable candidates')
  assert.equal(a.sent[0].source.kind, 'dsh-auto-resume')
  assert.deepEqual(a.model.selected, [])
  assert.match((await h.command(a, 'status')).text, /failures 0\/1/)
  assert.doesNotMatch((await h.command(a, 'status')).text, /stopped/)
  h.dispose()
})

test('a failed OFF save reports the in-memory value without claiming durability', async () => {
  const options = {}
  const storage = createStorage({}, options)
  const h = createHarness({ delayMs: 8 }, { services: { storageDomain: storage } })
  const a = createAgent(h, 'session-a')
  assert.match((await h.command(a, 'on')).text, /^autoresume: ON \(explicit, saved\)/)
  options.putError = new Error('disk full')

  const off = await h.command(a, 'off')
  assert.equal(off.kind, 'success')
  assert.equal(off.text, 'autoresume: OFF (explicit)')
  assert.equal((await h.command(a, 'status')).text, 'autoresume: OFF (explicit)')
  assert.equal(storage.rows.get('session-a').enabled, true, 'the last durable value is still ON')
  h.dispose()

  const reloaded = createHarness({ delayMs: 8 }, { services: { storageDomain: storage } })
  const b = createAgent(reloaded, 'session-a')
  assert.match((await reloaded.command(b, 'status')).text, /^autoresume: ON \(explicit, saved\)/)
  reloaded.dispose()
})

test('turning startup restore off cancels a restart that the scan already scheduled', async () => {
  const storage = createStorage(
    { 'session-a': { enabled: true, explicit: true, updatedAt: 1 } },
    { markers: { 'session-a': { updatedAt: 1 } } },
  )
  const h = createHarness(
    { delayMs: 70, defaultEnabled: false, restoreInterruptedOnStartup: true },
    { services: { storageDomain: storage } },
  )
  const a = createModelAgent(h, 'session-a')
  a.session = { id: 'session-a', header: {}, snapshotEvents: () => [{ type: 'turn/start', seq: 1, data: {} }] }
  let calls = 0
  h.services.sessionController = { async resolveAgent() { calls += 1; return { agent: a } } }
  exposeAgent(h, a)
  await waitFor(() => calls === 1, 1000, 'startup scan resolution')
  await sleep(15)
  h.emit('internal/update', { delayMs: 70, defaultEnabled: false, restoreInterruptedOnStartup: false }, () => undefined)
  await sleep(110)
  assert.equal(calls, 1)
  assert.equal(a.sent.length, 0, 'a scheduled restart must not outlive the opt-in setting')
  h.dispose()
})

test('turning startup restore off while resolveAgent is pending prevents a late revive', async () => {
  const storage = createStorage(
    { 'session-a': { enabled: true, explicit: true, updatedAt: 1 } },
    { markers: { 'session-a': { updatedAt: 1 } } },
  )
  const h = createHarness(
    { delayMs: 8, defaultEnabled: false, restoreInterruptedOnStartup: true },
    { services: { storageDomain: storage } },
  )
  const a = createModelAgent(h, 'session-a')
  a.session = { id: 'session-a', header: {}, snapshotEvents: () => [{ type: 'turn/start', seq: 1, data: {} }] }
  let calls = 0
  let release
  h.services.sessionController = {
    resolveAgent() {
      calls += 1
      return new Promise((resolve) => { release = resolve })
    },
  }
  exposeAgent(h, a)
  await waitFor(() => typeof release === 'function', 1000, 'pending resolveAgent')
  h.emit('internal/update', { delayMs: 8, defaultEnabled: false, restoreInterruptedOnStartup: false }, () => undefined)
  release({ agent: a })
  await sleep(50)
  assert.equal(calls, 1)
  assert.equal(a.sent.length, 0, 'the obsolete scan must not schedule a revive after disable')
  h.dispose()
})

test('startup restore does not revive a max-tokens turn when reviveOnMaxTokens is off', async () => {
  const storage = createStorage(
    { 'session-a': { enabled: true, explicit: true, updatedAt: 1 } },
    { markers: { 'session-a': { updatedAt: 1 } } },
  )
  const h = createHarness(
    { delayMs: 8, defaultEnabled: false, restoreInterruptedOnStartup: true, reviveOnMaxTokens: false },
    { services: { storageDomain: storage } },
  )
  const a = createModelAgent(h, 'session-a')
  a.session = {
    id: 'session-a',
    header: {},
    snapshotEvents: () => [{ type: 'turn/end', seq: 1, data: { turn: 1, reason: { kind: 'max-tokens' } } }],
  }
  let calls = 0
  h.services.sessionController = { async resolveAgent() { calls += 1; return { agent: a } } }
  exposeAgent(h, a)
  await waitFor(() => calls === 1, 1000, 'startup scan resolution')
  await sleep(60)
  assert.equal(a.sent.length, 0)
  assert.equal(storage.markerRows.has('session-a'), true, 'the marker is kept for a later startup with the setting enabled')
  h.dispose()
})

test('turning reviveOnMaxTokens off cancels a startup restart derived from a max-tokens turn', async () => {
  const storage = createStorage(
    { 'session-a': { enabled: true, explicit: true, updatedAt: 1 } },
    { markers: { 'session-a': { updatedAt: 1 } } },
  )
  const h = createHarness(
    { delayMs: 70, defaultEnabled: false, restoreInterruptedOnStartup: true, reviveOnMaxTokens: true },
    { services: { storageDomain: storage } },
  )
  const a = createModelAgent(h, 'session-a')
  a.session = {
    id: 'session-a',
    header: {},
    snapshotEvents: () => [{ type: 'turn/end', seq: 1, data: { turn: 1, reason: { kind: 'max-tokens' } } }],
  }
  let calls = 0
  h.services.sessionController = { async resolveAgent() { calls += 1; return { agent: a } } }
  exposeAgent(h, a)
  await waitFor(() => calls === 1, 1000, 'startup scan resolution')
  await sleep(15)
  h.emit('internal/update', { delayMs: 70, defaultEnabled: false, restoreInterruptedOnStartup: true, reviveOnMaxTokens: false }, () => undefined)
  await sleep(110)
  assert.equal(calls, 1)
  assert.equal(a.sent.length, 0, 'a max-tokens startup restart follows the live max-tokens setting')
  h.dispose()
})

test('/autoresume on never creates a startup marker for a running subagent', async () => {
  const storage = createStorage()
  const h = createHarness({ delayMs: 8, defaultEnabled: false }, { services: { storageDomain: storage } })
  const child = createModelAgent(h, 'child-1')
  child.status = 'running'
  child.idle = false
  child.session = { id: 'child-1', header: { origin: 'subagent' } }
  exposeAgent(h, child)

  assert.match((await h.command(child, 'on')).text, /^autoresume: ON \(explicit, saved\)/)
  await sleep(25)
  assert.equal(storage.markerRows.has('child-1'), false)
  assert.match((await h.command(child, 'status')).text, /^autoresume: ON \(explicit, saved\)/)
  h.dispose()
})

test('a stale running marker for a subagent is cleared when its next session event arrives', async () => {
  const storage = createStorage({}, { markers: { 'child-1': { updatedAt: 1 } } })
  const h = createHarness({ delayMs: 5000, defaultEnabled: true }, { services: { storageDomain: storage } })
  const child = createModelAgent(h, 'child-1')
  child.session = { id: 'child-1', header: { origin: 'subagent' } }
  exposeAgent(h, child)
  await h.command(child, 'status')
  assert.equal(storage.markerRows.has('child-1'), true, 'precondition: legacy marker is loaded')

  h.emit('session/event', child.session, { type: 'turn/start', data: {} })
  await waitFor(() => !storage.markerRows.has('child-1'), 500, 'stale subagent marker cleared')
  assert.ok(storage.markerDeletes.includes('child-1'))
  h.dispose()
})

test('managed subagent holds its maintenance slot and continues after the delay', async () => {
  const h = createHarness({ delayMs: 20, defaultEnabled: true })
  const root = createModelAgent(h, 'root-1')
  const child = createModelAgent(h, 'child-1')
  h.services.subagents = { rootOf(agent) { return agent === child ? root : undefined } }
  exposeAgent(h, root, child)

  const holds = []
  child.runMaintenance = (job) => {
    const controller = new AbortController()
    const promise = job(controller.signal)
    holds.push({ controller, promise })
    return promise
  }
  h.emit('agent/error', { agent: child })
  assert.equal(holds.length, 1, 'the idle child claims maintenance synchronously')
  assert.equal(child.sent.length, 0, 'the continuation is not queued before the delay')

  await holds[0].promise
  assert.equal(child.sent.length, 1)
  assert.equal(child.sent[0].source.kind, 'dsh-auto-resume')
  assert.deepEqual(child.sent[0].content, [{ type: 'text', text: 'continue' }])
  h.dispose()
})

test('foreign activity cancels a held subagent revival and a later error can hold again', async () => {
  const h = createHarness({ delayMs: 30, defaultEnabled: true })
  const root = createModelAgent(h, 'root-1')
  const child = createModelAgent(h, 'child-1')
  h.services.subagents = { rootOf(agent) { return agent === child ? root : undefined } }
  exposeAgent(h, root, child)

  const holds = []
  child.runMaintenance = (job) => {
    const controller = new AbortController()
    const promise = job(controller.signal)
    holds.push({ controller, promise })
    return promise
  }
  h.emit('agent/error', { agent: child })
  await waitFor(() => holds.length === 1, 500, 'first subagent hold')
  child.human('take over the subagent')
  await holds[0].promise
  assert.equal(child.sent.length, 0, 'human activity cancels the queued continuation')

  h.emit('agent/error', { agent: child })
  await waitFor(() => holds.length === 2, 500, 'second subagent hold')
  await holds[1].promise
  assert.equal(child.sent.length, 1)
  h.dispose()
})

test('host cancellation of the maintenance signal drops a held subagent revival', async () => {
  const h = createHarness({ delayMs: 100, defaultEnabled: true })
  const root = createModelAgent(h, 'root-1')
  const child = createModelAgent(h, 'child-1')
  h.services.subagents = { rootOf(agent) { return agent === child ? root : undefined } }
  exposeAgent(h, root, child)

  let hold
  child.runMaintenance = (job) => {
    const controller = new AbortController()
    const promise = job(controller.signal)
    hold = { controller, promise }
    return promise
  }
  h.emit('agent/error', { agent: child })
  await waitFor(() => hold !== undefined, 500, 'subagent hold')
  hold.controller.abort()
  await hold.promise
  await sleep(120)
  assert.equal(child.sent.length, 0)
  h.dispose()
})

test('a synchronous maintenance failure is contained and a later error can schedule a new hold', async () => {
  const h = createHarness({ delayMs: 10, defaultEnabled: true })
  const root = createModelAgent(h, 'root-1')
  const child = createModelAgent(h, 'child-1')
  h.services.subagents = { rootOf(agent) { return agent === child ? root : undefined } }
  exposeAgent(h, root, child)

  child.runMaintenance = () => { throw new Error('maintenance slot unavailable') }
  h.emit('agent/error', { agent: child })
  await waitFor(
    () => h.warnings.some((args) => String(args[0]).includes('could not hold the subagent')),
    500,
    'maintenance failure warning',
  )
  assert.equal(child.sent.length, 0)

  let hold
  child.runMaintenance = (job) => {
    const controller = new AbortController()
    const promise = job(controller.signal)
    hold = { controller, promise }
    return promise
  }
  h.emit('agent/error', { agent: child })
  await waitFor(() => hold !== undefined, 500, 'replacement subagent hold')
  await hold.promise
  assert.equal(child.sent.length, 1)
  h.dispose()
})

test('a failed fallback selection warns and still sends the continuation', async () => {
  const h = createHarness(fallbackConfig({ defaultEnabled: true, delayMs: 8, failureThreshold: 1, infiniteAttempts: false }))
  const a = createModelAgent(h, 'session-a')
  h.services.llm = createLlm()
  exposeAgent(h, a)
  a.model.select = () => { throw new Error('selection rejected by the host') }

  h.emit('agent/error', { agent: a })
  await waitFor(() => a.sent.length === 1, 1500, 'continuation after failed fallback selection')
  assert.ok(h.warnings.some((args) => String(args[0]).includes('could not switch to a fallback model')))
  assert.equal(a.sent[0].source.kind, 'dsh-auto-resume')
  h.dispose()
})

test('todo snapshot folding advances incrementally and answers historical lookups without rewinding', async () => {
  const { readTodoSnapshot } = await import('../dist/todos.js')
  const first = [{ content: 'first', status: 'in_progress' }]
  const second = [{ content: 'second', status: 'pending' }]
  const events = [
    { type: 'turn/start', seq: 1, data: {} },
    { type: 'todo/write', seq: 2, data: { todos: first } },
    { type: 'turn/start', seq: 3, data: {} },
    { type: 'todo/write', seq: 4, data: { todos: second } },
  ]
  let snapshots = 0
  const session = {
    snapshotEvents() {
      snapshots += 1
      return [...events]
    },
  }

  assert.deepEqual(readTodoSnapshot(session), second)
  assert.equal(snapshots, 1)
  assert.deepEqual(readTodoSnapshot(session, events[1]), first, 'an older event still yields its own snapshot')
  assert.deepEqual(readTodoSnapshot(session), second, 'the live cursor was not rewound by the historical lookup')
  events.push({ type: 'turn/start', seq: 5, data: {} })
  assert.equal(readTodoSnapshot(session), undefined, 'a new turn clears the incremental snapshot')
  events.push({ type: 'todo/write', seq: 6, data: { todos: first } })
  assert.deepEqual(readTodoSnapshot(session), first)
})

test('resolved configuration clamps delays to the JavaScript timer limit', async () => {
  const { resolveConfig, MAX_DELAY_MS } = await import('../dist/config.js')
  assert.equal(resolveConfig({ delayMs: 3_000_000_000 }).delayMs, MAX_DELAY_MS)
  assert.equal(resolveConfig({ delayMs: -50 }).delayMs, 0)
})
