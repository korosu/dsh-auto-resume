// Headless checks for the browser half (dist/client.js): manifest, slot
// registration, summary view and the form -> form.mutate save path. This does
// not render CSS; visual verification needs the running Web GUI.
import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import path from 'node:path'
import vm from 'node:vm'
import { fileURLToPath } from 'node:url'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const pkg = JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf8'))

function loadClient() {
  let registration = null
  const sandbox = {
    window: { __ModuleLoader__: { load(def) { registration = def } } },
    navigator: { language: 'en-US' },
    console,
    setTimeout,
    clearTimeout,
  }
  vm.runInNewContext(readFileSync(path.join(root, 'dist/client.js'), 'utf8'), sandbox, { filename: 'dist/client.js' })
  assert.ok(registration, 'client must call __ModuleLoader__.load')
  return registration
}

/** Minimal hook runtime: enough for Card's useState/useEffect with re-renders. */
function makeReact() {
  let hooks = []
  let cursor = 0
  let pendingEffects = []
  let dirty = false
  const depsChanged = (prev, next) => !prev || !next || prev.length !== next.length
    || prev.some((value, index) => !Object.is(value, next[index]))
  const React = {
    createElement(type, props, ...children) {
      return { type, props: { ...(props || {}), children: children.length <= 1 ? children[0] : children } }
    },
    useState(initial) {
      const index = cursor++
      if (!(index in hooks)) hooks[index] = typeof initial === 'function' ? initial() : initial
      const setState = (next) => {
        const value = typeof next === 'function' ? next(hooks[index]) : next
        if (!Object.is(value, hooks[index])) {
          hooks[index] = value
          dirty = true
        }
      }
      return [hooks[index], setState]
    },
    useEffect(effect, deps) {
      const index = cursor++
      pendingEffects.push({ index, effect, deps })
    },
    useRef(initial) {
      const index = cursor++
      if (!(index in hooks)) hooks[index] = { current: initial }
      return hooks[index]
    },
  }
  function render(component, props) {
    for (let pass = 0; pass < 6; pass += 1) {
      cursor = 0
      dirty = false
      const tree = component(props)
      const effects = pendingEffects
      pendingEffects = []
      for (const entry of effects) {
        const slot = hooks[entry.index]
        if (slot && slot.deps && !depsChanged(slot.deps, entry.deps)) continue
        if (slot && typeof slot.cleanup === 'function') slot.cleanup()
        const cleanup = entry.effect()
        hooks[entry.index] = { deps: entry.deps, cleanup }
      }
      if (!dirty) return tree
    }
    throw new Error('render did not settle')
  }
  return { React, render }
}

function walk(node, visit) {
  if (node == null || typeof node === 'boolean') return
  if (Array.isArray(node)) {
    for (const child of node) walk(child, visit)
    return
  }
  if (typeof node !== 'object') return
  visit(node)
  if (node.props && node.props.children !== undefined) walk(node.props.children, visit)
}

function textOf(node) {
  const parts = []
  walk(node, (current) => {
    if (typeof current.type === 'function') return
    if (current.props && current.props.children !== undefined) {
      const collect = (value) => {
        if (value == null || typeof value === 'boolean') return
        if (typeof value === 'string' || typeof value === 'number') parts.push(String(value))
        else if (Array.isArray(value)) value.forEach(collect)
      }
      collect(current.props.children)
    }
  })
  return parts.join(' ')
}

function findButton(tree, label) {
  let found = null
  walk(tree, (node) => {
    if (node.type === 'button' && textOf(node).includes(label)) found = node
  })
  return found
}

function pageTree(entry, form, React, render) {
  const element = entry({ view: 'page', form })
  return render(element.type, element.props)
}

function findByAria(tree, label) {
  let found = null
  walk(tree, (node) => {
    if (node.props && node.props['aria-label'] === label && node.type === 'input') found = node
  })
  return found
}

test('package manifest exposes the client artifact and the browser plugin entry', () => {
  assert.equal(pkg.version, '0.5.2')
  assert.equal(pkg.exports['./client'], './dist/client.js')
  assert.ok(existsSync(path.join(root, 'dist/client.js')))
  assert.equal(pkg.dsh.client.platform, 'web')
  assert.equal(pkg.dsh.client.immediately, true)
  assert.ok(pkg.dsh.client.inject.includes('@deepseek-ai/dsh-client-ui-plugin-manager'))
})

test('client registers the row configuration slot with the expected key', () => {
  const registration = loadClient()
  assert.equal(registration.id, '@korosu/dsh-auto-resume')
  const { React } = makeReact()
  const plugin = registration.factory(name => {
    assert.equal(name, 'react')
    return React
  })
  assert.deepEqual([...plugin.inject], ['slots', 'remote', 'remote.models'])
  let slot = null
  let localeRegistered = false
  let contribution = null
  const ctx = {
    inject(names, cb) {
      const list = [...names]
      if (list.length === 1 && list[0] === 'locale') {
        localeRegistered = true
        cb({
          effect(effect) { effect() },
          get() { return null },
        })
        return
      }
      assert.deepEqual(list, ['commandUi', 'sessions', 'remote', 'remote.commands'])
      cb({
        effect(effect) { effect() },
        get(name) {
          if (name === 'commandUi') return { register(c) { contribution = c; return () => {} } }
          if (name === 'sessions') return { subagentAddress() { return undefined } }
          return undefined
        },
      })
    },
    slots: {
      inject(owner, register) {
        assert.equal(owner, 'plugins.row.config')
        return register()
      },
      register(def, entry) {
        slot = { def, entry }
        return () => {}
      },
    },
  }
  plugin.apply(ctx)
  assert.equal(localeRegistered, true)
  assert.ok(contribution, 'the subagent command contribution must be registered')
  assert.equal(contribution.name, 'autoresume')
  assert.equal(contribution.available({ sessionId: 'root-session' }), false)
  assert.ok(slot)
  assert.equal(slot.def.name, 'plugins.row.config')
  assert.equal(slot.def.key, '@korosu/dsh-auto-resume#dsh-auto-resume')

  const summaryElement = slot.entry({ view: 'summary' })
  const summary = summaryElement.type(summaryElement.props)
  assert.equal(summary.type, 'span')
  assert.match(textOf(summary), /fallback models|auto-resume/i)

  const { React: ReactForRender, render } = makeReact()
  const noForm = pageTree(slot.entry, undefined, ReactForRender, render)
  assert.equal(noForm.type, 'p')
})

test('client page edits values and saves them through form.mutate with the snapshot revision', async () => {
  const registration = loadClient()
  const { React, render } = makeReact()
  const plugin = registration.factory(() => React)
  let entry = null
  plugin.apply({
    inject(_names, cb) { cb({ effect(fn) { fn() }, get() { return null } }) },
    slots: {
      inject(_owner, register) { return register() },
      register(_def, registered) { entry = registered; return () => {} },
    },
  })
  const calls = []
  const form = {
    state: {
      status: 'ready',
      revision: 7,
      writable: true,
      value: {
        defaultEnabled: false,
        delayMs: 5000,
        continueText: 'continue',
        failureThreshold: 3,
        failureWindowMinutes: 15,
        infiniteAttempts: true,
        fallbackModels: [],
      },
    },
    async mutate(ops, revision) {
      calls.push({ ops, revision })
      return true
    },
  }
  let tree = pageTree(entry, form, React, render)
  assert.equal(tree.type, 'div')
  assert.match(textOf(tree), /Auto-resume/)

  const defaultToggle = (() => {
    let found = null
    walk(tree, (node) => {
      if (node.type === 'input' && node.props.id === 'dsh-auto-resume-defaultEnabled') found = node
    })
    return found
  })()
  assert.ok(defaultToggle)
  defaultToggle.props.onChange({ target: { checked: true } })
  tree = pageTree(entry, form, React, render)
  const threshold = (() => {
    let found = null
    walk(tree, (node) => {
      if (node.type === 'input' && node.props.id === 'dsh-auto-resume-failureThreshold') found = node
    })
    return found
  })()
  threshold.props.onChange({ target: { value: '2' } })

  // Add a manual fallback route and move it up after adding a second one.
  const provider = findByAria(tree, 'Provider id')
  assert.ok(provider)
  provider.props.onChange({ target: { value: 'mockB' } })
  tree = pageTree(entry, form, React, render)
  findByAria(tree, 'Model id').props.onChange({ target: { value: 'mock' } })
  tree = pageTree(entry, form, React, render)
  findButton(tree, 'Add').props.onClick()
  tree = pageTree(entry, form, React, render)
  assert.match(textOf(tree), /mockB\/mock/)

  // Duplicate routes are rejected locally and never reach the Host.
  findByAria(tree, 'Provider id').props.onChange({ target: { value: 'mockB' } })
  tree = pageTree(entry, form, React, render)
  findByAria(tree, 'Model id').props.onChange({ target: { value: 'mock' } })
  tree = pageTree(entry, form, React, render)
  findButton(tree, 'Add').props.onClick()
  tree = pageTree(entry, form, React, render)
  assert.match(textOf(tree), /already in the fallback chain/)
  assert.equal(calls.length, 0)

  findButton(tree, 'Save').props.onClick()
  await new Promise(resolve => setTimeout(resolve, 0))
  assert.equal(calls.length, 1)
  assert.equal(calls[0].revision, 7)
  const opsByPath = Object.fromEntries(calls[0].ops.map(op => [op.path.join('.'), op.value]))
  assert.equal(opsByPath.defaultEnabled, true)
  assert.equal(opsByPath.failureThreshold, 2)
  assert.deepEqual(JSON.parse(JSON.stringify(opsByPath.fallbackModels)), [{ provider: 'mockB', model: 'mock' }])
  assert.equal('delayMs' in opsByPath, false)
})

test('client rejects an invalid threshold locally without calling form.mutate', async () => {
  const registration = loadClient()
  const { React, render } = makeReact()
  const plugin = registration.factory(() => React)
  let entry = null
  plugin.apply({
    inject(_names, cb) { cb({ effect(fn) { fn() }, get() { return null } }) },
    slots: {
      inject(_owner, register) { return register() },
      register(_def, registered) { entry = registered; return () => {} },
    },
  })
  let calls = 0
  const form = {
    state: {
      status: 'ready',
      revision: 3,
      writable: true,
      value: {
        defaultEnabled: false, delayMs: 5000, continueText: 'continue',
        failureThreshold: 3, failureWindowMinutes: 15, infiniteAttempts: true, fallbackModels: [],
      },
    },
    async mutate() { calls += 1; return true },
  }
  let tree = pageTree(entry, form, React, render)
  let threshold = null
  walk(tree, (node) => {
    if (node.type === 'input' && node.props.id === 'dsh-auto-resume-failureThreshold') threshold = node
  })
  threshold.props.onChange({ target: { value: '1.5' } })
  tree = pageTree(entry, form, React, render)
  findButton(tree, 'Save').props.onClick()
  await new Promise(resolve => setTimeout(resolve, 0))
  assert.equal(calls, 0)
  tree = pageTree(entry, form, React, render)
  assert.match(textOf(tree), /integer ≥ 1/)
})

test('client summary and settings form are read-only aware', () => {
  const registration = loadClient()
  const { React, render } = makeReact()
  const plugin = registration.factory(() => React)
  let entry = null
  plugin.apply({
    inject(_names, cb) { cb({ effect(fn) { fn() }, get() { return null } }) },
    slots: {
      inject(_owner, register) { return register() },
      register(_def, registered) { entry = registered; return () => {} },
    },
  })
  const form = {
    state: {
      status: 'ready', revision: 1, writable: false,
      value: {
        defaultEnabled: false, delayMs: 5000, continueText: 'continue',
        failureThreshold: 3, failureWindowMinutes: 15, infiniteAttempts: true,
        fallbackModels: [{ provider: 'p', model: 'm' }],
      },
    },
    async mutate() { throw new Error('must not be called') },
  }
  const tree = pageTree(entry, form, React, render)
  assert.match(textOf(tree), /read-only/)
  assert.equal(findButton(tree, 'Save').props.disabled, true)
})

test('client shows the revive-on-max-tokens toggle ON by default and saves turning it off', async () => {
  const registration = loadClient()
  const { React, render } = makeReact()
  const plugin = registration.factory(() => React)
  let entry = null
  plugin.apply({
    inject(_names, cb) { cb({ effect(fn) { fn() }, get() { return null } }) },
    slots: {
      inject(_owner, register) { return register() },
      register(_def, registered) { entry = registered; return () => {} },
    },
  })
  const calls = []
  const form = {
    state: {
      status: 'ready',
      revision: 11,
      writable: true,
      value: {
        defaultEnabled: false, delayMs: 5000, continueText: 'continue',
        failureThreshold: 3, failureWindowMinutes: 15, infiniteAttempts: true,
        fallbackModels: [],
      },
    },
    async mutate(ops, revision) {
      calls.push({ ops, revision })
      return true
    },
  }
  let tree = pageTree(entry, form, React, render)
  assert.match(textOf(tree), /Revive on max-tokens\?/)
  let toggle = null
  walk(tree, (node) => {
    if (node.type === 'input' && node.props.id === 'dsh-auto-resume-reviveOnMaxTokens') toggle = node
  })
  assert.ok(toggle, 'reviveOnMaxTokens checkbox must be rendered')
  assert.equal(toggle.props.checked, true, 'toggle defaults to ON when the value omits the field')
  toggle.props.onChange({ target: { checked: false } })
  tree = pageTree(entry, form, React, render)
  findButton(tree, 'Save').props.onClick()
  await new Promise(resolve => setTimeout(resolve, 0))
  assert.equal(calls.length, 1)
  assert.deepEqual(JSON.parse(JSON.stringify(calls[0].ops)), [
    { op: 'set', path: ['reviveOnMaxTokens'], value: false },
  ])
  assert.equal(calls[0].revision, 11)
})

test('client shows the restore-todos toggle ON by default and saves turning it off', async () => {
  const registration = loadClient()
  const { React, render } = makeReact()
  const plugin = registration.factory(() => React)
  let entry = null
  plugin.apply({
    inject(_names, cb) { cb({ effect(fn) { fn() }, get() { return null } }) },
    slots: {
      inject(_owner, register) { return register() },
      register(_def, registered) { entry = registered; return () => {} },
    },
  })
  const calls = []
  const form = {
    state: {
      status: 'ready',
      revision: 11,
      writable: true,
      value: {
        defaultEnabled: false, delayMs: 5000, continueText: 'continue',
        failureThreshold: 3, failureWindowMinutes: 15, infiniteAttempts: true,
        fallbackModels: [],
      },
    },
    async mutate(ops, revision) {
      calls.push({ ops, revision })
      return true
    },
  }
  let tree = pageTree(entry, form, React, render)
  assert.match(textOf(tree), /Restore the todo list after a failure\?/)
  let toggle = null
  walk(tree, (node) => {
    if (node.type === 'input' && node.props.id === 'dsh-auto-resume-restoreTodos') toggle = node
  })
  assert.ok(toggle, 'restoreTodos checkbox must be rendered')
  assert.equal(toggle.props.checked, true, 'toggle defaults to ON when the value omits the field')
  toggle.props.onChange({ target: { checked: false } })
  tree = pageTree(entry, form, React, render)
  findButton(tree, 'Save').props.onClick()
  await new Promise(resolve => setTimeout(resolve, 0))
  assert.equal(calls.length, 1)
  assert.deepEqual(JSON.parse(JSON.stringify(calls[0].ops)), [
    { op: 'set', path: ['restoreTodos'], value: false },
  ])
  assert.equal(calls[0].revision, 11)
})

test('client exposes restore-on-startup OFF by default and saves turning it on', async () => {
  const registration = loadClient()
  const { React, render } = makeReact()
  const plugin = registration.factory(() => React)
  let entry = null
  plugin.apply({
    inject(_names, cb) { cb({ effect(fn) { fn() }, get() { return null } }) },
    slots: {
      inject(_owner, register) { return register() },
      register(_def, registered) { entry = registered; return () => {} },
    },
  })
  const calls = []
  const form = {
    state: {
      status: 'ready',
      revision: 4,
      writable: true,
      value: {
        defaultEnabled: false, delayMs: 5000, continueText: 'continue',
        failureThreshold: 3, failureWindowMinutes: 15, infiniteAttempts: true,
        reviveOnMaxTokens: true, fallbackModels: [],
      },
    },
    async mutate(ops, revision) {
      calls.push({ ops, revision })
      return true
    },
  }
  let tree = pageTree(entry, form, React, render)
  let toggle = null
  walk(tree, (node) => {
    if (node.type === 'input' && node.props.id === 'dsh-auto-resume-restoreInterruptedOnStartup') toggle = node
  })
  assert.ok(toggle, 'restoreInterruptedOnStartup checkbox must be rendered')
  assert.equal(toggle.props.checked, false, 'toggle defaults to OFF when the value omits the field')
  toggle.props.onChange({ target: { checked: true } })
  tree = pageTree(entry, form, React, render)
  findButton(tree, 'Save').props.onClick()
  await new Promise(resolve => setTimeout(resolve, 0))
  assert.equal(calls.length, 1)
  assert.deepEqual(JSON.parse(JSON.stringify(calls[0].ops)), [
    { op: 'set', path: ['restoreInterruptedOnStartup'], value: true },
  ])
  assert.equal(calls[0].revision, 4)
})

test('client registers a subagent /autoresume popup that executes host commands for the child session', async () => {
  const registration = loadClient()
  const { React } = makeReact()
  const plugin = registration.factory(() => React)
  let contribution = null
  const executed = []
  const notices = []
  const ctx = {
    inject(names, cb) {
      const list = [...names]
      if (list.length === 1 && list[0] === 'locale') {
        cb({ effect(effect) { effect() }, get() { return null } })
        return
      }
      assert.deepEqual(list, ['commandUi', 'sessions', 'remote', 'remote.commands'])
      cb({
        effect(effect) { effect() },
        get(name) {
          assert.ok(list.includes(name), `service ${name} must be declared in inject`)
          if (name === 'commandUi') return { register(c) { contribution = c; return () => {} } }
          if (name === 'sessions') {
            return {
              subagentAddress(sessionId) { return sessionId.startsWith('child-') ? { mode: 'continuable' } : undefined },
              scope(sessionId) {
                return {
                  get(service) {
                    assert.equal(service, 'conversation')
                    return { input: { for() { return { notify(level, text) { notices.push({ sessionId, level, text }) } } } } }
                  },
                }
              },
            }
          }
          if (name === 'remote') {
            return {
              get commands() {
                throw new Error('cannot get property "remote.commands" without inject')
              },
            }
          }
          if (name === 'remote.commands') {
            return {
                async execute(sessionId, line, attachments) {
                  executed.push({ sessionId, line, attachments })
                  if (line === '/autoresume off') return { ok: false, error: { message: 'offline' } }
                  return { ok: true, value: { commandId: 'cmd-1', result: { kind: 'success', text: 'autoresume: ON (explicit, saved)' } } }
                },
            }
          }
          return undefined
        },
      })
    },
    slots: { inject() {}, register() { return () => {} } },
  }
  plugin.apply(ctx)
  assert.ok(contribution)
  assert.equal(contribution.name, 'autoresume')
  assert.equal(contribution.available({ sessionId: 'child-1' }), true)
  assert.equal(contribution.available({ sessionId: 'root-1' }), false)
  assert.equal(contribution.ui.kind, 'popupSelect')
  const options = await contribution.ui.options({ sessionId: 'child-1' }, new AbortController().signal)
  assert.deepEqual([...options].map(option => option.id), ['on', 'off', 'status'])
  await contribution.ui.onSelect(options.find(option => option.id === 'on'), { sessionId: 'child-1' })
  assert.deepEqual(JSON.parse(JSON.stringify(executed.at(-1))), { sessionId: 'child-1', line: '/autoresume on', attachments: [] })
  await contribution.ui.onSelect(options.find(option => option.id === 'status'), { sessionId: 'child-1' })
  assert.equal(executed.at(-1).line, '/autoresume status')
  assert.equal(notices.length, 0)
  await contribution.ui.onSelect(options.find(option => option.id === 'off'), { sessionId: 'child-1' })
  assert.equal(notices.length, 1)
  assert.equal(notices[0].level, 'error')
  assert.match(notices[0].text, /offline/)
})

test('client catalog reads remote.models through declared injects and renders catalog routes', async () => {
  const registration = loadClient()
  const { React, render } = makeReact()
  const plugin = registration.factory(() => React)
  assert.ok(plugin.inject.includes('remote'))
  assert.ok(plugin.inject.includes('remote.models'))
  let entry = null
  const calls = { catalog: 0, on: [] }
  const models = {
    async catalog() {
      calls.catalog += 1
      return { ok: true, value: { groups: [{ id: 'openai', name: 'OpenAI', models: [{ id: 'gpt-x' }] }], failures: [] } }
    },
  }
  const ctx = {
    inject(_names, cb) { cb({ effect(fn) { fn() }, get() { return null } }) },
    slots: {
      inject(_owner, register) { return register() },
      register(_def, registered) { entry = registered; return () => {} },
    },
  }
  Object.defineProperty(ctx, 'remote', {
    get() {
      assert.ok(plugin.inject.includes('remote'), 'remote must be declared in inject')
      return {
        models: new Proxy(models, {
          get(target, prop, receiver) {
            assert.ok(plugin.inject.includes('remote.models'), 'remote.models must be declared in inject')
            return Reflect.get(target, prop, receiver)
          },
        }),
        $on(name, listener) { calls.on.push(name); return () => {} },
      }
    },
  })
  plugin.apply(ctx)
  const form = {
    state: {
      status: 'ready', revision: 1, writable: true,
      value: { defaultEnabled: false, delayMs: 5000, continueText: 'continue', failureThreshold: 3, failureWindowMinutes: 15, infiniteAttempts: true, reviveOnMaxTokens: true, restoreInterruptedOnStartup: false, fallbackModels: [] },
    },
    async mutate() { return true },
  }
  let tree = pageTree(entry, form, React, render)
  await new Promise(resolve => setTimeout(resolve, 0))
  tree = pageTree(entry, form, React, render)
  let select = null
  walk(tree, (node) => {
    if (node.type === 'select' && node.props.id === 'dsh-auto-resume-catalog') select = node
  })
  assert.ok(select, 'catalog select should render once catalog loads')
  assert.ok(calls.catalog >= 1)
  assert.ok(calls.on.includes('llm/adapters-updated'))
  assert.match(JSON.stringify(select), /gpt-x/)
})
