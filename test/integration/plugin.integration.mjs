/**
 * Real-runtime integration checks for dsh-auto-resume.
 *
 * This does NOT start another DSH server and does NOT use any model provider or
 * API key: it mounts the real Cordis runtime, AgentLoop, CommandRuntime,
 * GoalService and goal-round-driver in this test process with a scripted LLM
 * adapter. Sessions here are private in-memory fixtures with random ids.
 *
 * Usage (requires a built DSH checkout):
 *   node --test test/integration/plugin.integration.mjs
 * Override the checkout location with DSH_SOURCE_CHECKOUT if needed.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { pathToFileURL } from 'node:url'

const packageDir = path.resolve(import.meta.dirname, '../..')
const checkoutCandidates = [
  process.env.DSH_SOURCE_CHECKOUT,
  path.resolve(packageDir, '..', 'DeepSeekHarness', 'deepseek-harness'),
  path.resolve(packageDir, '..', '..', 'github', 'DeepSeekHarness', 'deepseek-harness'),
  path.resolve(packageDir, '..', '..', '..', 'github', 'DeepSeekHarness', 'deepseek-harness'),
].filter(Boolean)
const checkout = checkoutCandidates.find(candidate =>
  existsSync(path.join(candidate, 'vendor', 'cordis', 'lib', 'index.js')))
  ?? checkoutCandidates[0]
const moduleUrl = relative => pathToFileURL(path.join(checkout, relative)).href

const { Context, Service } = await import(moduleUrl('vendor/cordis/lib/index.js'))
const { default: AgentLoop } = await import(moduleUrl('packages/core/agent-loop/lib/index.js'))
const { mountAgentLoopTestDependencies } = await import(moduleUrl('packages/test-support/agent-loop-testkit/lib/index.js'))
const { default: GoalService } = await import(moduleUrl('packages/goal/goal/lib/index.js'))
const goalRoundDriver = await import(moduleUrl('packages/goal/goal-round-driver/lib/index.js'))
const { default: CommandRuntime } = await import(moduleUrl('packages/interaction/commands/lib/index.js'))
const { LlmAdapter, createUserMessage } = await import(moduleUrl('packages/llm/llm/lib/index.js'))
const { default: SubagentRuntime } = await import(moduleUrl('packages/subagent/subagent/lib/index.js'))
const SubagentSpawn = await import(moduleUrl('packages/subagent/subagent-spawn-in-process/lib/index.js'))
const JsonlSessionPersistence = await import(moduleUrl('packages/session/session-persistence-jsonl/lib/index.js'))
const ToolTodo = await import(moduleUrl('packages/todo/tool-todo/lib/index.js'))
const plugin = await import(pathToFileURL(path.resolve(import.meta.dirname, '../../dist/index.js')).href)

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))

function deferred() {
  let resolve
  let reject
  const promise = new Promise((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

async function until(condition, { timeout = 4000, interval = 10, label = 'condition' } = {}) {
  const start = Date.now()
  for (;;) {
    const value = await condition()
    if (value) return value
    if (Date.now() - start > timeout) throw new Error(`timed out waiting for ${label}`)
    await sleep(interval)
  }
}

function textResponse(text) {
  return [
    { type: 'block-start', index: 0, blockType: 'text' },
    { type: 'block-end', index: 0, block: { type: 'text', text } },
    { type: 'finish', reason: { kind: 'stop' } },
  ]
}

/** A reply cut off by the output token limit: a normal turn end with reason max-tokens. */
function maxTokensResponse(text) {
  return [
    { type: 'block-start', index: 0, blockType: 'text' },
    { type: 'block-end', index: 0, block: { type: 'text', text } },
    { type: 'finish', reason: { kind: 'max-tokens' } },
  ]
}

/** A streamed tool-call reply, the shape the real agent loop expects from an adapter. */
function toolCallResponse(callId, name, args) {
  const argumentsJson = JSON.stringify(args)
  return [
    { type: 'block-start', index: 0, blockType: 'tool-call' },
    { type: 'tool-call-delta', index: 0, id: callId, name, argumentsDelta: argumentsJson },
    { type: 'block-end', index: 0, block: { type: 'tool-call', id: callId, name, arguments: argumentsJson } },
    { type: 'finish', reason: { kind: 'tool-calls' } },
  ]
}

/** Small request-recording adapter with scripted failures only; never touches the network. */
class ScriptedAdapter extends LlmAdapter {
  requests = []
  #script

  constructor(script) {
    super()
    this.#script = [...script]
  }

  async * stream(options) {
    this.requests.push(options)
    const entry = this.#script.shift()
    if (entry === undefined) throw new Error('ScriptedAdapter: script exhausted')
    if (entry instanceof Error) throw entry
    if (entry !== null && typeof entry === 'object' && !Array.isArray(entry) && 'gate' in entry) {
      await entry.gate
      throw entry.error
    }
    if (entry === 'hang') {
      yield { type: 'block-start', index: 0, blockType: 'text' }
      yield { type: 'text-delta', index: 0, text: 'partial' }
      await new Promise((_resolve, reject) => {
        if (options.signal?.aborted) return reject(new Error('aborted'))
        options.signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true })
      })
      return
    }
    for (const chunk of entry) yield chunk
  }
}

async function setup({ script, delayMs = 80, config = {}, providers = ['mock'], withTodos = false } = {}) {
  const ctx = new Context()
  await mountAgentLoopTestDependencies(ctx)
  await ctx.plugin(GoalService)
  await ctx.plugin(CommandRuntime)
  await ctx.plugin(goalRoundDriver)
  await ctx.plugin(AgentLoop, {})
  if (withTodos) await ctx.plugin(ToolTodo, { allowParallelInProgress: true })
  const adapter = new ScriptedAdapter(script)
  ctx.llm.registerAdapter(providers, adapter)
  const fiber = await ctx.plugin(plugin, { delayMs, ...config })
  const agent = await ctx.agentLoop.create(`auto-resume-it-${randomUUID()}`, {
    provider: 'mock',
    model: 'mock',
  })
  const inserted = []
  ctx.on('agent/inbox/inserted', payload => {
    if (payload.agent === agent) inserted.push(payload.message)
  })
  return { ctx, agent, adapter, fiber, inserted }
}

/** Minimal working-directory service for the private subagent test fixture. */
class WorkingDirectoryFixture extends Service {
  constructor(ctx) {
    super(ctx, 'workingDirectory')
  }

  get(session) {
    return session?.header?.cwd ?? process.cwd()
  }

  async ensure(agent) {
    return this.get(agent.session)
  }

  async set(_agent, workingDirectory) {
    return workingDirectory
  }
}

/**
 * Full in-process subagent stack with the real SubagentRuntime, the in-process
 * spawn provider, and a throwaway JSONL persistence root under the OS temp dir.
 * Nothing here reads or writes the user's DSH profile or session store.
 */
async function setupSubagents({ script, delayMs = 80, config = {}, providers = ['mock'] } = {}) {
  const root = mkdtempSync(path.join(tmpdir(), 'dsh-auto-resume-subagent-'))
  const ctx = new Context()
  const cleanup = async () => {
    try {
      await ctx.fiber.dispose()
    } finally {
      rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
    }
  }
  try {
    await mountAgentLoopTestDependencies(ctx)
    await ctx.plugin(JsonlSessionPersistence, { root })
    await ctx.plugin(WorkingDirectoryFixture)
    await ctx.plugin(CommandRuntime)
    await ctx.plugin(SubagentRuntime)
    await ctx.plugin(SubagentSpawn, { providerName: 'spawn' })
    await ctx.plugin(AgentLoop, {})
    const adapter = new ScriptedAdapter(script)
    ctx.llm.registerAdapter(providers, adapter)
    const fiber = await ctx.plugin(plugin, { delayMs, ...config })
    const parent = await ctx.agentLoop.create(`auto-resume-subagent-parent-${randomUUID()}`, {
      provider: 'mock',
      model: 'mock',
    })
    const errors = []
    const disposed = []
    const inserted = []
    ctx.on('agent/error', payload => errors.push(payload))
    ctx.on('agent/disposed', payload => disposed.push(payload.agent.id))
    ctx.on('agent/inbox/inserted', payload => inserted.push({ agentId: payload.agent.id, message: payload.message }))
    return { ctx, parent, adapter, fiber, errors, disposed, inserted, cleanup }
  } catch (error) {
    await cleanup().catch(() => {})
    throw error
  }
}

async function spawnChild(ctx, parent, task = 'CHILD_TASK') {
  const controller = new AbortController()
  const activation = await ctx.subagents.startActivation({
    provider: 'spawn',
    label: `child-${randomUUID().slice(0, 8)}`,
    prompt: [{ type: 'text', text: task }],
    parent,
    signal: controller.signal,
    delivery: 'caller',
  })
  return { activation, controller, childId: activation.childId }
}

function messagesFor(inserted, agentId) {
  return inserted.filter(entry => entry.agentId === agentId).map(entry => entry.message)
}

async function slash(ctx, agent, line) {
  const execution = await ctx.commands.execute(agent, line, [], new AbortController().signal)
  assert.ok(execution, `command should resolve: ${line}`)
  return execution.result
}

function human(text) {
  return createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user' } })
}

const ownMessages = inserted => inserted.filter(message => message.source?.kind === 'dsh-auto-resume')

test('real Cordis: plugin mounts, registers /autoresume, default OFF keeps stock behaviour', async () => {
  const { ctx, agent, adapter, inserted } = await setup({ script: [new Error('provider down')] })
  try {
    let result = await slash(ctx, agent, '/autoresume')
    assert.equal(result.kind, 'success')
    assert.match(result.text, /OFF/)

    result = await slash(ctx, agent, '/autoresume bogus')
    assert.equal(result.kind, 'error')
    assert.match(result.text, /Usage/)

    agent.followup(human('hello'))
    await until(() => adapter.requests.length === 1 && agent.status === 'idle', { label: 'failed turn to settle' })
    await sleep(180)
    assert.equal(adapter.requests.length, 1)
    assert.equal(ownMessages(inserted).length, 0)

    result = await slash(ctx, agent, '/autoresume on')
    assert.equal(result.kind, 'success')
    assert.match(result.text, /ON/)
    result = await slash(ctx, agent, '/autoresume status')
    assert.match(result.text, /ON/)
    result = await slash(ctx, agent, '/autoresume off')
    assert.match(result.text, /OFF/)
    result = await slash(ctx, agent, '/autoresume status')
    assert.match(result.text, /OFF/)
  } finally {
    await ctx.fiber.dispose()
  }
})

test('real Cordis: provider error while ON posts exactly one continuation and the next turn succeeds', async () => {
  const { ctx, agent, adapter, inserted } = await setup({
    script: [new Error('provider down'), textResponse('resumed')],
    delayMs: 60,
  })
  try {
    await slash(ctx, agent, '/autoresume on')
    agent.followup(human('hello'))
    await until(() => adapter.requests.length === 2 && agent.status === 'idle', { label: 'revived turn' })
    const own = ownMessages(inserted)
    assert.equal(own.length, 1)
    assert.equal(own[0].role, 'user')
    assert.equal(own[0].content[0].type, 'text')
    assert.equal(own[0].content[0].text, 'continue')
    await sleep(150)
    assert.equal(adapter.requests.length, 2)
    assert.equal(ownMessages(inserted).length, 1)
  } finally {
    await ctx.fiber.dispose()
  }
})

test('real Cordis: a human message during the delay cancels the pending revive', async () => {
  const { ctx, agent, adapter, inserted } = await setup({
    script: [new Error('provider down'), textResponse('human answer')],
    delayMs: 250,
  })
  try {
    await slash(ctx, agent, '/autoresume on')
    agent.followup(human('hello'))
    await until(() => adapter.requests.length === 1 && agent.status === 'idle', { label: 'first failure' })
    agent.followup(human('I am back'))
    await until(() => adapter.requests.length === 2 && agent.status === 'idle', { label: 'human turn' })
    await sleep(400)
    assert.equal(adapter.requests.length, 2)
    assert.equal(ownMessages(inserted).length, 0)
  } finally {
    await ctx.fiber.dispose()
  }
})

test('real Cordis: deliberate user cancellation is not revived', async () => {
  const { ctx, agent, adapter, inserted } = await setup({ script: ['hang'], delayMs: 60 })
  try {
    await slash(ctx, agent, '/autoresume on')
    agent.followup(human('hello'))
    await until(() => adapter.requests.length === 1, { label: 'request to start' })
    await agent.cancel({ kind: 'user' })
    await until(() => agent.status === 'idle', { label: 'cancelled turn to settle' })
    await sleep(200)
    assert.equal(adapter.requests.length, 1)
    assert.equal(ownMessages(inserted).length, 0)
  } finally {
    await ctx.fiber.dispose()
  }
})

test('real Cordis: consecutive failures are each followed by one fixed-delay continuation', async () => {
  const { ctx, agent, adapter, inserted } = await setup({
    script: [new Error('fail 1'), new Error('fail 2'), textResponse('finally fine')],
    delayMs: 40,
  })
  try {
    await slash(ctx, agent, '/autoresume on')
    agent.followup(human('hello'))
    await until(() => adapter.requests.length === 3 && agent.status === 'idle'
      && ownMessages(inserted).length === 2, { label: 'two revives' })
    await sleep(150)
    assert.equal(adapter.requests.length, 3)
    assert.equal(ownMessages(inserted).length, 2)
  } finally {
    await ctx.fiber.dispose()
  }
})

test('real Cordis + goal driver: error-disarmed active goal is resumed, then continue is posted', async () => {
  const { ctx, agent, adapter, inserted } = await setup({
    script: [new Error('provider down'), textResponse('continued'), textResponse('goal round 2')],
    delayMs: 50,
  })
  try {
    await slash(ctx, agent, '/autoresume on')
    const resumeCalls = []
    const originalResume = ctx.goals.resume.bind(ctx.goals)
    ctx.goals.resume = (...args) => {
      resumeCalls.push(args)
      return originalResume(...args)
    }
    const goal = ctx.goals.create(agent, { objective: 'Verify auto-resume re-arms goal', maxGoalRounds: 2 })
    await until(() => adapter.requests.length === 3 && agent.status === 'idle'
      && ownMessages(inserted).length === 1, { timeout: 6000, label: 'goal revive sequence' })
    assert.equal(resumeCalls.length, 1)
    assert.equal(resumeCalls[0][0], agent)
    assert.equal(resumeCalls[0][1].id, goal.id)
    const sources = inserted.map(message => message.source?.kind === 'goal'
      ? `goal#${message.source.round}`
      : message.source?.kind)
    assert.deepEqual(sources, ['goal#1', 'dsh-auto-resume', 'goal#2'])
    await sleep(150)
    assert.equal(adapter.requests.length, 3)
  } finally {
    await ctx.fiber.dispose()
  }
})

test('subagent: a managed child inherits root ON and is revived after a provider error', async () => {
  const { ctx, parent, adapter, inserted, cleanup } = await setupSubagents({
    script: [new Error('provider down'), textResponse('child resumed')],
    delayMs: 80,
  })
  try {
    await slash(ctx, parent, '/autoresume on')
    const { activation, childId } = await spawnChild(ctx, parent)
    const child = ctx.agents.get(childId)
    assert.equal(ctx.subagents.rootOf(child), parent)
    assert.match((await slash(ctx, child, '/autoresume status')).text, /ON/)

    const result = await activation.result
    assert.equal(result.stopReason, 'completed')
    assert.equal(result.output[0].text, 'child resumed')
    assert.equal(adapter.requests.length, 2)
    const own = ownMessages(messagesFor(inserted, childId))
    assert.equal(own.length, 1)
    assert.equal(own[0].role, 'user')
    assert.equal(own[0].source.kind, 'dsh-auto-resume')
    assert.equal(own[0].content[0].text, 'continue')
    await sleep(120)
    assert.equal(adapter.requests.length, 2)
  } finally {
    await cleanup()
  }
})

test('subagent: default OFF leaves a failed child to stock settlement', async () => {
  const { ctx, parent, adapter, inserted, cleanup } = await setupSubagents({
    script: [new Error('provider down')],
    delayMs: 40,
  })
  try {
    const { activation, childId } = await spawnChild(ctx, parent)
    const result = await activation.result
    assert.equal(result.stopReason, 'error')
    assert.equal(adapter.requests.length, 1)
    assert.equal(ownMessages(messagesFor(inserted, childId)).length, 0)
  } finally {
    await cleanup()
  }
})

test('subagent: /autoresume on for the child itself works even when the root is OFF', async () => {
  const gate = deferred()
  const { ctx, parent, adapter, inserted, cleanup } = await setupSubagents({
    script: [{ gate: gate.promise, error: new Error('provider down') }, textResponse('child self resumed')],
    delayMs: 60,
  })
  try {
    const { activation, childId } = await spawnChild(ctx, parent)
    const child = ctx.agents.get(childId)
    assert.match((await slash(ctx, child, '/autoresume')).text, /OFF/)
    assert.match((await slash(ctx, child, '/autoresume on')).text, /ON/)
    assert.match((await slash(ctx, child, '/autoresume status')).text, /ON/)
    gate.resolve()

    const result = await activation.result
    assert.equal(result.stopReason, 'completed')
    assert.equal(result.output[0].text, 'child self resumed')
    assert.equal(adapter.requests.length, 2)
    assert.equal(ownMessages(messagesFor(inserted, childId)).length, 1)
  } finally {
    await cleanup()
  }
})

test('subagent: an explicit /autoresume off on the child overrides inherited root ON', async () => {
  const gate = deferred()
  const { ctx, parent, adapter, inserted, cleanup } = await setupSubagents({
    script: [{ gate: gate.promise, error: new Error('provider down') }],
    delayMs: 40,
  })
  try {
    await slash(ctx, parent, '/autoresume on')
    const { activation, childId } = await spawnChild(ctx, parent)
    const child = ctx.agents.get(childId)
    assert.match((await slash(ctx, child, '/autoresume status')).text, /ON/)
    assert.match((await slash(ctx, child, '/autoresume off')).text, /OFF/)
    gate.resolve()

    const result = await activation.result
    assert.equal(result.stopReason, 'error')
    assert.equal(adapter.requests.length, 1)
    await sleep(120)
    assert.equal(adapter.requests.length, 1)
    assert.equal(ownMessages(messagesFor(inserted, childId)).length, 0)
  } finally {
    await cleanup()
  }
})

test('subagent: switching the root OFF cancels an inherited child hold', async () => {
  const { ctx, parent, adapter, inserted, errors, cleanup } = await setupSubagents({
    script: [new Error('provider down')],
    delayMs: 300,
  })
  try {
    await slash(ctx, parent, '/autoresume on')
    const { activation, childId } = await spawnChild(ctx, parent)
    await until(() => errors.some(entry => entry.agent.id === childId), { label: 'child error event' })
    await sleep(30)
    assert.match((await slash(ctx, parent, '/autoresume off')).text, /OFF/)

    const result = await activation.result
    assert.equal(result.stopReason, 'error')
    assert.equal(adapter.requests.length, 1)
    assert.equal(ownMessages(messagesFor(inserted, childId)).length, 0)
  } finally {
    await cleanup()
  }
})

test('subagent: a human message to a held child cancels the revive and runs instead', async () => {
  const { ctx, parent, adapter, inserted, errors, cleanup } = await setupSubagents({
    script: [new Error('provider down'), textResponse('human answer')],
    delayMs: 300,
  })
  try {
    await slash(ctx, parent, '/autoresume on')
    const { activation, childId } = await spawnChild(ctx, parent)
    await until(() => errors.some(entry => entry.agent.id === childId), { label: 'child error event' })
    await sleep(30)
    const receipt = await ctx.subagents.prompt({
      requestId: `human-${randomUUID()}`,
      childSessionId: childId,
      delivery: 'queue',
      content: [{ type: 'text', text: 'I am back' }],
    }, new AbortController().signal)
    assert.equal(typeof receipt.messageId, 'string')

    const result = await activation.result
    assert.equal(result.stopReason, 'completed')
    assert.equal(result.output[0].text, 'human answer')
    assert.equal(adapter.requests.length, 2)
    const childMessages = messagesFor(inserted, childId)
    assert.ok(childMessages.some(message => message.content.some(block => block.type === 'text' && block.text === 'I am back')))
    assert.equal(ownMessages(childMessages).length, 0)
    assert.ok(adapter.requests[1].messages.some(message => message.content.some(block => block.type === 'text' && block.text === 'I am back')))
  } finally {
    await cleanup()
  }
})

test('subagent: consecutive failures are each followed by exactly one continuation (no cap)', async () => {
  const { ctx, parent, adapter, inserted, errors, cleanup } = await setupSubagents({
    script: [new Error('fail 1'), new Error('fail 2'), textResponse('finally done')],
    delayMs: 100,
  })
  try {
    await slash(ctx, parent, '/autoresume on')
    const { activation, childId } = await spawnChild(ctx, parent)
    const result = await activation.result
    assert.equal(result.stopReason, 'completed')
    assert.equal(result.output[0].text, 'finally done')
    assert.equal(adapter.requests.length, 3)
    assert.equal(errors.filter(entry => entry.agent.id === childId).length, 2)
    const own = ownMessages(messagesFor(inserted, childId))
    assert.equal(own.length, 2)
    await sleep(150)
    assert.equal(adapter.requests.length, 3)
    assert.equal(ownMessages(messagesFor(inserted, childId)).length, 2)
  } finally {
    await cleanup()
  }
})

test('subagent: deliberate cancellation of a child is not revived', async () => {
  const { ctx, parent, adapter, inserted, errors, cleanup } = await setupSubagents({
    script: ['hang'],
    delayMs: 60,
  })
  try {
    await slash(ctx, parent, '/autoresume on')
    const { activation, childId } = await spawnChild(ctx, parent)
    await until(() => adapter.requests.length === 1, { label: 'child request to start' })
    const child = ctx.agents.get(childId)
    await child.cancel({ kind: 'user' })
    const result = await activation.result
    assert.equal(result.stopReason, 'aborted')
    await sleep(150)
    assert.equal(adapter.requests.length, 1)
    assert.equal(ownMessages(messagesFor(inserted, childId)).length, 0)
    assert.equal(errors.filter(entry => entry.agent.id === childId).length, 0)
  } finally {
    await cleanup()
  }
})

test('real Cordis failover: switches on the T-th failure and cycles fallback chain back to the anchor', async () => {
  const { ctx, agent, adapter, inserted } = await setup({
    script: [
      new Error('fail 1'), new Error('fail 2'), textResponse('on B'),
      new Error('fail 3'), new Error('fail 4'), textResponse('on C'),
      new Error('fail 5'), new Error('fail 6'), textResponse('on anchor'),
    ],
    delayMs: 30,
    providers: ['mock', 'mockB', 'mockC'],
    config: {
      failureThreshold: 2,
      infiniteAttempts: true,
      fallbackModels: [
        { provider: 'mockB', model: 'mock' },
        { provider: 'mockC', model: 'mock' },
      ],
    },
  })
  try {
    const selections = []
    ctx.on('session/event', (session, event) => {
      if (session.id === agent.id && event.type === 'model/selection') selections.push(event.data)
    })
    await slash(ctx, agent, '/autoresume on')
    agent.followup(human('first'))
    await until(() => adapter.requests.length === 3 && agent.status === 'idle', { label: 'first switch to B' })
    assert.match((await slash(ctx, agent, '/autoresume status')).text, /model mockB\/mock/)
    agent.followup(human('second'))
    await until(() => adapter.requests.length === 6 && agent.status === 'idle', { label: 'second switch to C' })
    agent.followup(human('third'))
    await until(() => adapter.requests.length === 9 && agent.status === 'idle', { label: 'wrap back to anchor' })
    assert.deepEqual(adapter.requests.map(request => `${request.provider}/${request.model}`), [
      'mock/mock', 'mock/mock', 'mockB/mock',
      'mockB/mock', 'mockB/mock', 'mockC/mock',
      'mockC/mock', 'mockC/mock', 'mock/mock',
    ])
    assert.deepEqual(selections.map(selection => selection.provider), ['mockB', 'mockC', 'mock'])
    assert.equal(ownMessages(inserted).length, 6)
  } finally {
    await ctx.fiber.dispose()
  }
})

test('real Cordis failover: finite chain stops when exhausted and /autoresume on clears the stop', async () => {
  const { ctx, agent, adapter, inserted } = await setup({
    script: [
      new Error('fail 1'), new Error('fail 2'), new Error('fail 3'),
      textResponse('after manual on'),
    ],
    delayMs: 30,
    providers: ['mock', 'mockB'],
    config: {
      failureThreshold: 1,
      infiniteAttempts: false,
      fallbackModels: [{ provider: 'mockB', model: 'mock' }],
    },
  })
  try {
    await slash(ctx, agent, '/autoresume on')
    agent.followup(human('start'))
    await until(() => adapter.requests.length === 2 && agent.status === 'idle', { label: 'fallback failure' })
    await sleep(220)
    assert.deepEqual(adapter.requests.map(request => request.provider), ['mock', 'mockB'])
    assert.equal(ownMessages(inserted).length, 1)
    let status = await slash(ctx, agent, '/autoresume status')
    assert.match(status.text, /stopped: chain exhausted after 1 failures on mockB\/mock/)

    agent.followup(human('try again'))
    await until(() => adapter.requests.length === 3 && agent.status === 'idle', { label: 'stopped retry' })
    await sleep(220)
    assert.equal(adapter.requests.length, 3)
    assert.equal(ownMessages(inserted).length, 1)
    status = await slash(ctx, agent, '/autoresume status')
    assert.match(status.text, /stopped: chain exhausted/)

    const on = await slash(ctx, agent, '/autoresume on')
    assert.match(on.text, /ON/)
    assert.doesNotMatch(on.text, /stopped/)
    agent.followup(human('retry after on'))
    await until(() => adapter.requests.length === 4 && agent.status === 'idle', { label: 'turn after manual on' })
    assert.equal(adapter.requests[3].provider, 'mockB')
    status = await slash(ctx, agent, '/autoresume status')
    assert.match(status.text, /ON/)
    assert.doesNotMatch(status.text, /stopped/)
  } finally {
    await ctx.fiber.dispose()
  }
})

test('real Cordis failover: a successful turn resets the consecutive failure streak', async () => {
  const { ctx, agent, adapter } = await setup({
    script: [
      new Error('fail 1'), textResponse('ok 1'),
      new Error('fail 2'), textResponse('ok 2'),
      new Error('fail 3'), new Error('fail 4'), textResponse('fallback ok'),
    ],
    delayMs: 30,
    providers: ['mock', 'mockB'],
    config: {
      failureThreshold: 2,
      infiniteAttempts: true,
      fallbackModels: [{ provider: 'mockB', model: 'mock' }],
    },
  })
  try {
    await slash(ctx, agent, '/autoresume on')
    agent.followup(human('one'))
    await until(() => adapter.requests.length === 2 && agent.status === 'idle', { label: 'first recovery' })
    agent.followup(human('two'))
    await until(() => adapter.requests.length === 4 && agent.status === 'idle', { label: 'second recovery' })
    assert.deepEqual(adapter.requests.map(request => request.provider), ['mock', 'mock', 'mock', 'mock'])
    agent.followup(human('three'))
    await until(() => adapter.requests.length === 7 && agent.status === 'idle', { label: 'eventual fallback' })
    assert.deepEqual(adapter.requests.map(request => request.provider), [
      'mock', 'mock', 'mock', 'mock', 'mock', 'mock', 'mockB',
    ])
  } finally {
    await ctx.fiber.dispose()
  }
})

test('real Cordis failover: goal is re-armed on the fallback model after a model switch', async () => {
  const { ctx, agent, adapter, inserted } = await setup({
    script: [new Error('goal fail'), textResponse('continued'), textResponse('goal round 2')],
    delayMs: 40,
    providers: ['mock', 'mockB'],
    config: {
      failureThreshold: 1,
      fallbackModels: [{ provider: 'mockB', model: 'mock' }],
    },
  })
  try {
    await slash(ctx, agent, '/autoresume on')
    const order = []
    ctx.on('session/event', (session, event) => {
      if (session.id === agent.id && event.type === 'model/selection') order.push(`model:${event.data.provider}`)
    })
    const originalResume = ctx.goals.resume.bind(ctx.goals)
    ctx.goals.resume = (...args) => {
      order.push('resume')
      return originalResume(...args)
    }
    ctx.goals.create(agent, { objective: 'Failover goal', maxGoalRounds: 2 })
    await until(() => adapter.requests.length === 3 && agent.status === 'idle'
      && ownMessages(inserted).length === 1, { timeout: 6000, label: 'goal failover sequence' })
    assert.deepEqual(order, ['model:mockB', 'resume'])
    assert.deepEqual(adapter.requests.map(request => request.provider), ['mock', 'mockB', 'mockB'])
    const sources = inserted.map(message => message.source?.kind === 'goal'
      ? `goal#${message.source.round}`
      : message.source?.kind)
    assert.deepEqual(sources, ['goal#1', 'dsh-auto-resume', 'goal#2'])
    await sleep(150)
    assert.equal(adapter.requests.length, 3)
  } finally {
    await ctx.fiber.dispose()
  }
})

test('real Cordis failover: a human message during the delay cancels the pending model switch too', async () => {
  const { ctx, agent, adapter, inserted } = await setup({
    script: [new Error('provider down'), textResponse('human answer')],
    delayMs: 250,
    providers: ['mock', 'mockB'],
    config: {
      failureThreshold: 1,
      fallbackModels: [{ provider: 'mockB', model: 'mock' }],
    },
  })
  try {
    const selections = []
    ctx.on('session/event', (session, event) => {
      if (session.id === agent.id && event.type === 'model/selection') selections.push(event.data)
    })
    await slash(ctx, agent, '/autoresume on')
    agent.followup(human('hello'))
    await until(() => adapter.requests.length === 1 && agent.status === 'idle', { label: 'first failure' })
    agent.followup(human('I am back'))
    await until(() => adapter.requests.length === 2 && agent.status === 'idle', { label: 'human turn' })
    await sleep(400)
    assert.deepEqual(adapter.requests.map(request => request.provider), ['mock', 'mock'])
    assert.equal(selections.length, 0)
    assert.equal(ownMessages(inserted).length, 0)
  } finally {
    await ctx.fiber.dispose()
  }
})

test('real Cordis: defaultEnabled=true turns ON new sessions without /autoresume on', async () => {
  const { ctx, agent, adapter, inserted } = await setup({
    script: [new Error('provider down'), textResponse('default enabled resumed')],
    delayMs: 40,
    config: { defaultEnabled: true },
  })
  try {
    const status = await slash(ctx, agent, '/autoresume status')
    assert.match(status.text, /ON \(default\)/)
    agent.followup(human('hello'))
    await until(() => adapter.requests.length === 2 && agent.status === 'idle', { label: 'default ON revival' })
    assert.equal(ownMessages(inserted).length, 1)
  } finally {
    await ctx.fiber.dispose()
  }
})

test('subagent: inherits failover settings and switches model inside the maintenance hold', async () => {
  const { ctx, parent, adapter, inserted, cleanup } = await setupSubagents({
    script: [new Error('child down'), textResponse('child on fallback')],
    delayMs: 100,
    providers: ['mock', 'mockB'],
    config: {
      failureThreshold: 1,
      fallbackModels: [{ provider: 'mockB', model: 'mock' }],
    },
  })
  try {
    await slash(ctx, parent, '/autoresume on')
    const selections = []
    ctx.on('session/event', (session, event) => {
      if (event.type === 'model/selection') selections.push({ sessionId: session.id, ...event.data })
    })
    const { activation, childId } = await spawnChild(ctx, parent)
    const result = await activation.result
    assert.equal(result.stopReason, 'completed')
    assert.equal(result.output[0].text, 'child on fallback')
    assert.deepEqual(adapter.requests.map(request => request.provider), ['mock', 'mockB'])
    assert.equal(ownMessages(messagesFor(inserted, childId)).length, 1)
    assert.deepEqual(selections.filter(entry => entry.sessionId === childId).map(entry => entry.provider), ['mock', 'mockB'])
    assert.equal(selections.filter(entry => entry.sessionId === parent.id).length, 0)
  } finally {
    await cleanup()
  }
})

test('subagent: a human prompt to a held child cancels both the model switch and the continuation', async () => {
  const { ctx, parent, adapter, inserted, errors, cleanup } = await setupSubagents({
    script: [new Error('provider down'), textResponse('human answer')],
    delayMs: 300,
    providers: ['mock', 'mockB'],
    config: {
      failureThreshold: 1,
      fallbackModels: [{ provider: 'mockB', model: 'mock' }],
    },
  })
  try {
    await slash(ctx, parent, '/autoresume on')
    const selections = []
    ctx.on('session/event', (session, event) => {
      if (event.type === 'model/selection') selections.push({ sessionId: session.id, ...event.data })
    })
    const { activation, childId } = await spawnChild(ctx, parent)
    await until(() => errors.some(entry => entry.agent.id === childId), { label: 'child error event' })
    await sleep(30)
    await ctx.subagents.prompt({
      requestId: `human-${randomUUID()}`,
      childSessionId: childId,
      delivery: 'queue',
      content: [{ type: 'text', text: 'I am back' }],
    }, new AbortController().signal)
    const result = await activation.result
    assert.equal(result.stopReason, 'completed')
    assert.equal(result.output[0].text, 'human answer')
    assert.deepEqual(adapter.requests.map(request => request.provider), ['mock', 'mock'])
    assert.deepEqual(selections.filter(entry => entry.sessionId === childId).map(entry => entry.provider), ['mock'])
    assert.equal(ownMessages(messagesFor(inserted, childId)).length, 0)
  } finally {
    await cleanup()
  }
})

test('real storage-domain: explicit /autoresume toggle survives a plugin reload in the same profile', async () => {
  const { default: Storage } = await import(moduleUrl('packages/storage/storage/lib/index.js'))
  const storageJson = await import(moduleUrl('packages/storage/storage-json/lib/index.js'))
  const storageDomain = await import(moduleUrl('packages/storage/storage-domain/lib/index.js'))
  const root = mkdtempSync(path.join(tmpdir(), 'dsh-auto-resume-storage-'))
  const agentId = `auto-resume-storage-${randomUUID()}`

  async function boot() {
    const ctx = new Context()
    await ctx.plugin(Storage)
    await ctx.plugin(storageJson, { root })
    await ctx.plugin(storageDomain, { backend: 'json' })
    await mountAgentLoopTestDependencies(ctx)
    await ctx.plugin(GoalService)
    await ctx.plugin(CommandRuntime)
    await ctx.plugin(AgentLoop, {})
    const adapter = new ScriptedAdapter([new Error('provider down'), textResponse('resumed')])
    ctx.llm.registerAdapter(['mock'], adapter)
    await ctx.plugin(plugin, { delayMs: 30 })
    const agent = await ctx.agentLoop.create(agentId, { provider: 'mock', model: 'mock' })
    return { ctx, agent, adapter }
  }

  try {
    const first = await boot()
    let result = await slash(first.ctx, first.agent, '/autoresume on')
    assert.match(result.text, /ON \(explicit, saved\)/)
    await first.ctx.fiber.dispose()

    const second = await boot()
    try {
      result = await slash(second.ctx, second.agent, '/autoresume status')
      assert.match(result.text, /ON \(explicit, saved\)/)
      second.agent.followup(human('hello'))
      await until(() => second.adapter.requests.length === 2 && second.agent.status === 'idle', { label: 'revive after reload' })
      assert.equal(second.adapter.requests.length, 2)

      result = await slash(second.ctx, second.agent, '/autoresume off')
      assert.match(result.text, /OFF \(explicit, saved\)/)
    } finally {
      await second.ctx.fiber.dispose()
    }

    const third = await boot()
    try {
      result = await slash(third.ctx, third.agent, '/autoresume status')
      assert.match(result.text, /OFF \(explicit, saved\)/)
    } finally {
      await third.ctx.fiber.dispose()
    }
  } finally {
    rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  }
})

test('real storage-domain: plugin mounted before storageDomain still saves toggles and restores them after restart', async () => {
  const { default: Storage } = await import(moduleUrl('packages/storage/storage/lib/index.js'))
  const storageJson = await import(moduleUrl('packages/storage/storage-json/lib/index.js'))
  const storageDomain = await import(moduleUrl('packages/storage/storage-domain/lib/index.js'))
  const root = mkdtempSync(path.join(tmpdir(), 'dsh-auto-resume-storage-late-'))
  const agentId = `auto-resume-storage-late-${randomUUID()}`

  async function boot() {
    const ctx = new Context()
    await mountAgentLoopTestDependencies(ctx)
    await ctx.plugin(GoalService)
    await ctx.plugin(CommandRuntime)
    await ctx.plugin(AgentLoop, {})
    const adapter = new ScriptedAdapter([new Error('provider down'), textResponse('resumed')])
    ctx.llm.registerAdapter(['mock'], adapter)
    // Real DSH boot order: the plugin is applied while storage-domain has not
    // provided storageDomain yet (it waits for the storage backends itself).
    await ctx.plugin(plugin, { delayMs: 30 })
    assert.equal(ctx.get('storageDomain'), undefined)
    await ctx.plugin(Storage)
    await ctx.plugin(storageJson, { root })
    await ctx.plugin(storageDomain, { backend: 'json' })
    const agent = await ctx.agentLoop.create(agentId, { provider: 'mock', model: 'mock' })
    return { ctx, agent, adapter }
  }

  try {
    const first = await boot()
    let result = await slash(first.ctx, first.agent, '/autoresume on')
    assert.match(result.text, /ON \(explicit, saved\)/)
    await first.ctx.fiber.dispose()

    const second = await boot()
    try {
      result = await slash(second.ctx, second.agent, '/autoresume status')
      assert.match(result.text, /ON \(explicit, saved\)/)
      second.agent.followup(human('hello'))
      await until(() => second.adapter.requests.length === 2 && second.agent.status === 'idle', { label: 'revive after restart with late storage' })
      assert.equal(second.adapter.requests.length, 2)
    } finally {
      await second.ctx.fiber.dispose()
    }
  } finally {
    rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  }
})

test('max-tokens: a normal session is revived on the current model and it is not counted as a failure', async () => {
  const { ctx, agent, adapter, inserted } = await setup({
    script: [maxTokensResponse('reply cut off'), textResponse('finished')],
    delayMs: 40,
    providers: ['mock', 'mockB'],
    config: {
      failureThreshold: 1,
      fallbackModels: [{ provider: 'mockB', model: 'mock' }],
    },
  })
  try {
    await slash(ctx, agent, '/autoresume on')
    const selections = []
    ctx.on('session/event', (session, event) => {
      if (session.id === agent.id && event.type === 'model/selection') selections.push(event.data)
    })
    agent.followup(human('hello'))
    await until(() => adapter.requests.length === 2 && agent.status === 'idle', { label: 'max-tokens revival' })
    assert.deepEqual(adapter.requests.map(request => request.provider), ['mock', 'mock'])
    const own = ownMessages(inserted)
    assert.equal(own.length, 1)
    assert.equal(own[0].source.kind, 'dsh-auto-resume')
    assert.deepEqual(own[0].content, [{ type: 'text', text: 'continue' }])
    assert.equal(selections.length, 0, 'max-tokens must not switch models')
    const status = await slash(ctx, agent, '/autoresume status')
    assert.match(status.text, /ON/)
    assert.match(status.text, /failures 0\/1/)
    await sleep(160)
    assert.equal(adapter.requests.length, 2, 'exactly one continuation for one cut-off reply')
  } finally {
    await ctx.fiber.dispose()
  }
})

test('max-tokens: reviveOnMaxTokens=false leaves the cut-off turn untouched while the chat stays ON', async () => {
  const { ctx, agent, adapter, inserted } = await setup({
    script: [maxTokensResponse('reply cut off'), textResponse('should not be requested')],
    delayMs: 40,
    config: { reviveOnMaxTokens: false },
  })
  try {
    await slash(ctx, agent, '/autoresume on')
    agent.followup(human('hello'))
    await until(() => adapter.requests.length === 1 && agent.status === 'idle', { label: 'cut-off turn to settle' })
    await sleep(160)
    assert.equal(adapter.requests.length, 1)
    assert.equal(ownMessages(inserted).length, 0)
    const status = await slash(ctx, agent, '/autoresume status')
    assert.match(status.text, /ON/)
  } finally {
    await ctx.fiber.dispose()
  }
})

test('max-tokens: an active goal disarmed by the cut-off is re-armed and continues on the current model', async () => {
  const { ctx, agent, adapter, inserted } = await setup({
    script: [maxTokensResponse('goal round cut off'), textResponse('continued'), textResponse('goal round 2')],
    delayMs: 40,
  })
  try {
    await slash(ctx, agent, '/autoresume on')
    ctx.goals.create(agent, { objective: 'Verify max-tokens re-arms the goal', maxGoalRounds: 2 })
    await until(() => adapter.requests.length === 3 && agent.status === 'idle', { label: 'max-tokens goal rounds' })
    assert.deepEqual(adapter.requests.map(request => request.provider), ['mock', 'mock', 'mock'])
    const sources = inserted.map(message =>
      message.source.kind === 'goal' ? `goal#${message.source.round}` : message.source.kind)
    assert.deepEqual(sources, ['goal#1', 'dsh-auto-resume', 'goal#2'])
  } finally {
    await ctx.fiber.dispose()
  }
})

test('max-tokens: a manual user cancel is not a cut-off and does not trigger a revival', async () => {
  const { ctx, agent, adapter, inserted } = await setup({ script: ['hang'], delayMs: 30 })
  try {
    await slash(ctx, agent, '/autoresume on')
    agent.followup(human('hello'))
    await until(() => adapter.requests.length === 1, { label: 'hanging request' })
    await agent.cancel({ kind: 'user' })
    await until(() => agent.status === 'idle', { label: 'cancelled turn to settle' })
    await sleep(150)
    assert.equal(adapter.requests.length, 1)
    assert.equal(ownMessages(inserted).length, 0)
    const status = await slash(ctx, agent, '/autoresume status')
    assert.match(status.text, /ON/)
  } finally {
    await ctx.fiber.dispose()
  }
})

test('max-tokens: a subagent inheriting ON is revived inside its maintenance hold and stays on the current model', async () => {
  const { ctx, parent, adapter, inserted, cleanup } = await setupSubagents({
    script: [maxTokensResponse('child reply cut off'), textResponse('child finished')],
    delayMs: 120,
    providers: ['mock', 'mockB'],
    config: {
      failureThreshold: 1,
      fallbackModels: [{ provider: 'mockB', model: 'mock' }],
    },
  })
  try {
    await slash(ctx, parent, '/autoresume on')
    const selections = []
    ctx.on('session/event', (session, event) => {
      if (event.type === 'model/selection') selections.push({ sessionId: session.id, provider: event.data.provider })
    })
    const { activation, childId } = await spawnChild(ctx, parent)
    const result = await activation.result
    assert.equal(result.stopReason, 'completed')
    assert.equal(result.output[0].text, 'child finished')
    assert.deepEqual(adapter.requests.map(request => request.provider), ['mock', 'mock'])
    const own = ownMessages(messagesFor(inserted, childId))
    assert.equal(own.length, 1)
    assert.deepEqual(own[0].content, [{ type: 'text', text: 'continue' }])
    assert.equal(selections.filter(entry => entry.provider === 'mockB').length, 0)
  } finally {
    await cleanup()
  }
})

test('max-tokens: a human prompt to a held child cancels the pending continuation', async () => {
  const { ctx, parent, adapter, inserted, cleanup } = await setupSubagents({
    script: [maxTokensResponse('child reply cut off'), textResponse('human answer')],
    delayMs: 300,
  })
  try {
    await slash(ctx, parent, '/autoresume on')
    const { activation, childId } = await spawnChild(ctx, parent)
    await until(() => adapter.requests.length === 1, { label: 'child cut-off request' })
    await sleep(30)
    await ctx.subagents.prompt({
      requestId: `human-${randomUUID()}`,
      childSessionId: childId,
      delivery: 'queue',
      content: [{ type: 'text', text: 'I am back' }],
    }, new AbortController().signal)
    const result = await activation.result
    assert.equal(result.stopReason, 'completed')
    assert.equal(result.output[0].text, 'human answer')
    assert.deepEqual(adapter.requests.map(request => request.provider), ['mock', 'mock'])
    assert.equal(ownMessages(messagesFor(inserted, childId)).length, 0)
  } finally {
    await cleanup()
  }
})

test('parked input: a human message queued while the agent runs is re-queued after the revival continue', async () => {
  const gate = deferred()
  const { ctx, agent, adapter, inserted } = await setup({
    script: [
      { gate: gate.promise, error: new Error('provider down') },
      textResponse('auto continued'),
      textResponse('human answered'),
    ],
    delayMs: 40,
  })
  try {
    await slash(ctx, agent, '/autoresume on')
    agent.followup(human('first'))
    await until(() => adapter.requests.length === 1, { label: 'first request' })
    const queued = human('queued human')
    agent.followup(queued)
    assert.equal(agent.inbox.nextTurn.length, 1)
    gate.resolve()
    await until(() => adapter.requests.length === 3 && agent.status === 'idle', { label: 'continue then parked human turn' })
    const texts = request => request.messages.flatMap(message => message.content.filter(block => block.type === 'text').map(block => block.text))
    assert.ok(texts(adapter.requests[1]).includes('continue'))
    assert.ok(texts(adapter.requests[2]).includes('queued human'))
    assert.equal(ownMessages(inserted).length, 1)
    assert.equal(inserted.at(-1).id, queued.id)
    assert.equal(agent.inbox.nextTurn.length, 0)
    assert.equal(agent.inbox.nextStep.length, 0)
  } finally {
    await ctx.fiber.dispose()
  }
})

test('parked input: a refused followup is restored through the real DSH inbox append and is not lost', async () => {
  const gate = deferred()
  const { ctx, agent, adapter, inserted } = await setup({
    script: [
      { gate: gate.promise, error: new Error('provider down') },
      textResponse('auto continued'),
      textResponse('queued human answered'),
    ],
    delayMs: 40,
  })
  try {
    await slash(ctx, agent, '/autoresume on')
    agent.followup(human('first'))
    await until(() => adapter.requests.length === 1, { label: 'first request' })
    const queued = human('queued human')
    agent.followup(queued)
    const originalFollowup = agent.followup.bind(agent)
    agent.followup = message => {
      if (message.id === queued.id) throw new Error('injected followup refusal')
      return originalFollowup(message)
    }
    gate.resolve()
    await until(() => adapter.requests.length === 3 && agent.status === 'idle', { label: 'continue then parked human turn' })
    const texts = request => request.messages.flatMap(message => message.content.filter(block => block.type === 'text').map(block => block.text))
    assert.ok(texts(adapter.requests[1]).includes('continue'))
    assert.ok(texts(adapter.requests[2]).includes('queued human'))
    assert.equal(ownMessages(inserted).length, 1)
    assert.equal(inserted.filter(message => message.id === queued.id).length, 2, 'the original insertion plus the direct inbox restore')
    assert.equal(agent.inbox.nextTurn.length, 0)
  } finally {
    await ctx.fiber.dispose()
  }
})

test('parked input: with autoresume OFF the queued human message stays parked after a failure', async () => {
  const gate = deferred()
  const { ctx, agent, adapter, inserted } = await setup({
    script: [{ gate: gate.promise, error: new Error('provider down') }],
    delayMs: 40,
  })
  try {
    agent.followup(human('first'))
    await until(() => adapter.requests.length === 1, { label: 'first request' })
    const queued = human('queued human')
    agent.followup(queued)
    gate.resolve()
    await until(() => agent.status === 'idle', { label: 'failed turn idle' })
    await sleep(200)
    assert.equal(adapter.requests.length, 1)
    assert.equal(agent.inbox.nextTurn.length, 1)
    assert.equal(agent.inbox.nextTurn[0].id, queued.id)
    assert.equal(ownMessages(inserted).length, 0)
  } finally {
    await ctx.fiber.dispose()
  }
})

test('parked input: a human message queued for a running child is re-queued after the inherited revival continue', async () => {
  const gate = deferred()
  const { ctx, parent, adapter, inserted, cleanup } = await setupSubagents({
    script: [
      { gate: gate.promise, error: new Error('child down') },
      textResponse('child auto continued'),
      textResponse('child human answered'),
    ],
    delayMs: 60,
  })
  try {
    await slash(ctx, parent, '/autoresume on')
    const { activation, childId } = await spawnChild(ctx, parent)
    await until(() => adapter.requests.length === 1, { label: 'child first request' })
    await ctx.subagents.prompt({
      requestId: `queued-${randomUUID()}`,
      childSessionId: childId,
      delivery: 'queue',
      content: [{ type: 'text', text: 'queued child human' }],
    }, new AbortController().signal)
    gate.resolve()
    const result = await activation.result
    assert.equal(result.stopReason, 'completed')
    assert.equal(adapter.requests.length, 3)
    const texts = request => request.messages.flatMap(message => message.content.filter(block => block.type === 'text').map(block => block.text))
    assert.ok(texts(adapter.requests[1]).includes('continue'))
    assert.ok(texts(adapter.requests[2]).includes('queued child human'))
    assert.equal(ownMessages(messagesFor(inserted, childId)).length, 1)
  } finally {
    await cleanup()
  }
})

test('startup restore: an explicitly enabled root session interrupted by a restart is revived only when restoreInterruptedOnStartup is ON', async () => {
  const { default: Storage } = await import(moduleUrl('packages/storage/storage/lib/index.js'))
  const storageJson = await import(moduleUrl('packages/storage/storage-json/lib/index.js'))
  const storageDomain = await import(moduleUrl('packages/storage/storage-domain/lib/index.js'))
  const sessionsRoot = mkdtempSync(path.join(tmpdir(), 'dsh-auto-resume-restart-sessions-'))
  const storageRoot = mkdtempSync(path.join(tmpdir(), 'dsh-auto-resume-restart-storage-'))
  const agentId = `auto-resume-restart-${randomUUID()}`

  class SessionControllerFixture extends Service {
    static inject = ['agentLoop']

    constructor(ctx) {
      super(ctx, 'sessionController')
    }

    async resolveAgent(sessionId) {
      try {
        const handle = await this.ctx.agentLoop.resume(this.ctx, { resumeSessionId: sessionId })
        return { agent: handle.agent }
      } catch (error) {
        return { error: { code: 'resume-failed', message: String(error && error.message ? error.message : error) } }
      }
    }
  }

  async function boot(script, config) {
    const ctx = new Context()
    await ctx.plugin(Storage)
    await ctx.plugin(storageJson, { root: storageRoot })
    await ctx.plugin(storageDomain, { backend: 'json' })
    await mountAgentLoopTestDependencies(ctx)
    await ctx.plugin(JsonlSessionPersistence, { root: sessionsRoot })
    await ctx.plugin(CommandRuntime)
    await ctx.plugin(AgentLoop, {})
    await ctx.plugin(SessionControllerFixture)
    const adapter = new ScriptedAdapter(script)
    ctx.llm.registerAdapter(['mock'], adapter)
    const fiber = await ctx.plugin(plugin, { delayMs: 40, ...config })
    return { ctx, adapter, fiber }
  }

  try {
    const first = await boot(['hang'], { defaultEnabled: false })
    const agent = await first.ctx.agentLoop.create(agentId, { provider: 'mock', model: 'mock' })
    const on = await slash(first.ctx, agent, '/autoresume on')
    assert.match(on.text, /ON \(explicit, saved\)/)
    agent.followup(human('work before restart'))
    await until(() => first.adapter.requests.length === 1, { label: 'turn to start before restart' })
    // DSH materializes a new session lazily. The model request can start before
    // the first append reaches disk, so a graceful "restart" must flush the
    // persistence service explicitly; otherwise there is no session to resume.
    await first.ctx.sessionPersistence.flush()
    await first.ctx.fiber.dispose()

    // Default OFF: booting again must not auto-restore or auto-continue anything.
    const second = await boot([textResponse('should not be requested')], {})
    await sleep(200)
    assert.equal(second.adapter.requests.length, 0)
    assert.equal(second.ctx.agents.get(agentId), undefined)
    await second.ctx.fiber.dispose()

    // ON: the still-present marker resolves the interrupted session and revives it.
    const third = await boot([textResponse('recovered after restart')], { restoreInterruptedOnStartup: true })
    await until(() => third.adapter.requests.length === 1, { timeout: 6000, label: 'restart revival request' })
    const restored = third.ctx.agents.get(agentId)
    assert.ok(restored)
    await until(() => restored.status === 'idle', { label: 'restored turn to finish' })
    const texts = third.adapter.requests[0].messages.flatMap(message => message.content.filter(block => block.type === 'text').map(block => block.text))
    assert.ok(texts.includes('continue'))
    await third.ctx.fiber.dispose()

    // The completed recovered turn cleared the marker; a further boot restores nothing.
    const fourth = await boot([], { restoreInterruptedOnStartup: true })
    await sleep(200)
    assert.equal(fourth.adapter.requests.length, 0)
    assert.equal(fourth.ctx.agents.get(agentId), undefined)
    await fourth.ctx.fiber.dispose()
  } finally {
    rmSync(sessionsRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
    rmSync(storageRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  }
})

const integrationTodos = [
  { content: 'read the code', status: 'in_progress' },
  { content: 'write the fix', status: 'pending' },
]

function lastTurnStart(events) {
  for (let index = events.length - 1; index >= 0; index -= 1) {
    if (events[index].type === 'turn/start') return index
  }
  return -1
}

test('todos: the real todo_write list is restored on the revived turn and the host projection shows it again', async () => {
  const { ctx, agent, adapter } = await setup({
    script: [
      toolCallResponse('call-todo-1', 'todo_write', { todos: integrationTodos }),
      new Error('provider down'),
      textResponse('resumed'),
    ],
    delayMs: 60,
    withTodos: true,
  })
  try {
    const on = await slash(ctx, agent, '/autoresume on')
    assert.match(on.text, /ON \(explicit/)
    agent.followup(human('plan and do the work'))
    await until(() => adapter.requests.length === 3 && agent.status === 'idle',
      { timeout: 8000, label: 'revived turn after the real todo_write' })

    const events = agent.session.snapshotEvents()
    const writes = events.filter(event => event.type === 'todo/write')
    assert.equal(writes.length, 2, 'the real tool write plus one plugin restore')
    assert.deepEqual(writes[1].data.todos, integrationTodos)
    assert.ok(events.lastIndexOf(writes[1]) > lastTurnStart(events), 'the restore lands after the revived turn/start')
    assert.deepEqual(ctx.sessionProjections.getProjections(agent.session, ['todos']).values.todos, integrationTodos)

    const lastRequest = adapter.requests[adapter.requests.length - 1]
    const userTexts = lastRequest.messages
      .filter(message => message.role === 'user')
      .flatMap(message => message.content.filter(block => block.type === 'text').map(block => block.text))
    assert.equal(userTexts[userTexts.length - 1], 'continue')
    assert.ok(!userTexts.some(text => text.includes('write the fix')), 'the restored checklist is not injected as prompt text')
  } finally {
    await ctx.fiber.dispose()
  }
})

test('todos: restoreTodos=false leaves the projection empty after an error revival', async () => {
  const { ctx, agent, adapter } = await setup({
    script: [
      toolCallResponse('call-todo-2', 'todo_write', { todos: integrationTodos }),
      new Error('provider down'),
      textResponse('resumed'),
    ],
    delayMs: 60,
    withTodos: true,
    config: { restoreTodos: false },
  })
  try {
    await slash(ctx, agent, '/autoresume on')
    agent.followup(human('plan and do the work'))
    await until(() => adapter.requests.length === 3 && agent.status === 'idle',
      { timeout: 8000, label: 'revived turn without todo restore' })
    const events = agent.session.snapshotEvents()
    assert.equal(events.filter(event => event.type === 'todo/write').length, 1, 'only the tool write remains')
    assert.equal(ctx.sessionProjections.getProjections(agent.session, ['todos']).values.todos, null)
  } finally {
    await ctx.fiber.dispose()
  }
})

test('todos: a manual continuation after a failed turn restores the list with autoresume OFF', async () => {
  const { ctx, agent, adapter } = await setup({
    script: [
      toolCallResponse('call-todo-3', 'todo_write', { todos: integrationTodos }),
      new Error('provider down'),
      textResponse('manual resume'),
    ],
    delayMs: 60,
    withTodos: true,
  })
  try {
    agent.followup(human('plan and do the work'))
    await until(() => adapter.requests.length === 2 && agent.status === 'idle', { label: 'failed turn' })
    await sleep(250)
    assert.equal(adapter.requests.length, 2, 'autoresume is OFF so no automatic revival happens')

    agent.followup(human('continue'))
    await until(() => adapter.requests.length === 3 && agent.status === 'idle',
      { timeout: 8000, label: 'manual continuation' })
    // In this harness storageDomain never arrives, so session/event delivery
    // waits for the plugin's storage timeout; wait for the restored projection.
    await until(() => {
      const todos = ctx.sessionProjections.getProjections(agent.session, ['todos']).values.todos
      return Array.isArray(todos) && todos.length === integrationTodos.length
    }, { timeout: 6000, label: 'todo projection restored after manual continuation' })
    const events = agent.session.snapshotEvents()
    const writes = events.filter(event => event.type === 'todo/write')
    assert.equal(writes.length, 2)
    assert.deepEqual(writes[1].data.todos, integrationTodos)
    assert.ok(events.lastIndexOf(writes[1]) > lastTurnStart(events))
    assert.deepEqual(ctx.sessionProjections.getProjections(agent.session, ['todos']).values.todos, integrationTodos)
  } finally {
    await ctx.fiber.dispose()
  }
})

test('todos: a max-tokens cut-off after a real todo_write restores the checklist on the revived turn', async () => {
  const { ctx, agent, adapter } = await setup({
    script: [
      toolCallResponse('call-todo-4', 'todo_write', { todos: integrationTodos }),
      maxTokensResponse('cut off'),
      textResponse('resumed after cut-off'),
    ],
    delayMs: 60,
    withTodos: true,
  })
  try {
    await slash(ctx, agent, '/autoresume on')
    agent.followup(human('plan and do the work'))
    await until(() => adapter.requests.length === 3 && agent.status === 'idle',
      { timeout: 8000, label: 'revived turn after max-tokens' })
    const events = agent.session.snapshotEvents()
    const writes = events.filter(event => event.type === 'todo/write')
    assert.equal(writes.length, 2)
    assert.deepEqual(writes[1].data.todos, integrationTodos)
    assert.ok(events.lastIndexOf(writes[1]) > lastTurnStart(events))
    assert.deepEqual(ctx.sessionProjections.getProjections(agent.session, ['todos']).values.todos, integrationTodos)
  } finally {
    await ctx.fiber.dispose()
  }
})
