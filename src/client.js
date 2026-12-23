// Browser half of @korosu/dsh-auto-resume (v0.3.0).
//
// Registers a configuration page for the `dsh-auto-resume` row inside
// Plugins -> Installed -> dsh-auto-resume -> Configure (slot
// `plugins.row.config`, key `<package>#<row>`). Values are read and written
// through the page owner's `form` (`form.state` + `form.mutate`). Every field
// in the host Config is volatile, so a save updates the running plugin in
// place without restarting DSH.
window.__ModuleLoader__.load({
  id: '@korosu/dsh-auto-resume',
  factory(require) {
    const React = require('react')
    const h = React.createElement

    const STRINGS = {
      en: {
        title: 'Auto-resume',
        subtitle: 'Keeps this chat going when a turn fails while you are away. The plugin waits a fixed delay and sends a continuation (or re-arms an active goal). No request retries, no backoff.',
        defaultEnabled: 'Enable by default in all new sessions',
        defaultEnabledHint: 'Global default — OFF. An explicit /autoresume on or off inside a chat is saved and overrides this value.',
        delayMs: 'Delay before resuming (ms)',
        delayMsHint: 'Fixed delay after an error. A permanent failure is poked again after each delay until you switch it off.',
        continueText: 'Continuation text',
        continueTextHint: 'Sent as the next user message after a failure (default: continue).',
        failureThreshold: 'Consecutive failure threshold',
        failureThresholdHint: 'Integer ≥ 1. On the first revival after this many failures the model switches to the next fallback route.',
        failureWindowMinutes: 'Failure window (minutes)',
        failureWindowMinutesHint: '0 = no window. If more than this many minutes pass between failures, the streak starts again at 1.',
        infiniteAttempts: 'Infinite attempts (never stop)',
        infiniteAttemptsHint: 'When the fallback chain is exhausted, wrap back to the main model. Turn OFF to stop after the last fallback has also failed.',
        reviveOnMaxTokens: 'Revive on max-tokens?',
        reviveOnMaxTokensHint: 'When a reply ends because it hit the output token limit (max-tokens), send a continuation on the current model. This is not counted as a failure and never switches the model. Default ON.',
        restoreTodos: 'Restore the todo list after a failure?',
        restoreTodosHint: 'When a turn fails or is cut off and the next turn starts (revived automatically or continued manually), re-publish the last visible todo list as the official todo/write session event so the tasks panel comes back. Nothing is added to the model prompt. Default ON.',
        restoreInterruptedOnStartup: 'Restore interrupted sessions on startup',
        restoreInterruptedOnStartupHint: 'When DSH starts, continue root sessions that had autoresume ON and were cut off by the restart. OFF by default. Root sessions only, not subagents.',
        subagentLabel: 'Auto-resume',
        subagentDescription: 'Enable, disable or check autoresume for this subagent',
        optionOn: 'Turn ON',
        optionOff: 'Turn OFF',
        optionStatus: 'Show status',
        fallbackModels: 'Fallback models (in order)',
        fallbackModelsHint: 'When the chain wraps around, the cycle returns to the main model it started from. Each visit gets a fresh threshold of attempts.',
        fallbackEmpty: 'No fallback models configured. With infinite attempts ON, the plugin just sends “continue” on the current model forever.',
        fallbackAdd: 'Add fallback model',
        fallbackAddHint: 'Pick a route from the live model catalog, or add a provider/model pair manually.',
        catalog: 'From catalog',
        catalogLoading: 'Loading model catalog…',
        catalogUnavailable: 'Model catalog is not available here. Add routes manually below.',
        catalogPartial: 'Some providers could not be listed; the catalog may be incomplete.',
        catalogDefaultEffort: 'default reasoning effort',
        manualProvider: 'Provider id',
        manualModel: 'Model id',
        manualEffort: 'Reasoning effort (optional)',
        add: 'Add',
        up: 'Up',
        down: 'Down',
        remove: 'Remove',
        unknownRoute: 'not advertised by the current model catalog — it may be unavailable',
        duplicate: 'This route is already in the fallback chain.',
        emptyProviderModel: 'Provider and model are required.',
        save: 'Save',
        saving: 'Saving…',
        saved: 'Saved. The running plugin uses the new values immediately.',
        discard: 'Discard changes',
        failed: 'The Host refused the change.',
        error: 'Could not save: ',
        loading: 'Loading configuration…',
        unavailable: 'This page needs the plugin to declare its live configuration. Update the plugin, then reopen this page.',
        readOnly: 'The configuration is read-only right now.',
        invalidDelay: 'Delay must be a number ≥ 0.',
        invalidContinue: 'Continuation text must not be empty.',
        invalidThreshold: 'Failure threshold must be an integer ≥ 1.',
        invalidWindow: 'Failure window must be a number ≥ 0.',
        invalidFallback: 'Every fallback needs a non-empty provider and model.',
        shortWindow: 'The failure window is not longer than the resume delay; failures faster than the delay will still add up.',
        summary: 'Auto-resume settings: default OFF, threshold 3 failures within 15 minutes, fixed 5 s delay. Open Configure to edit.',
        summaryFallback: 'Configure auto-resume, failure threshold, fallback models and the default-ON toggle.',
        attempts: 'attempts',
      },
      ru: {
        title: 'Автопродолжение',
        subtitle: 'Поднимает чат, если ход упал, пока вас нет. Плагин ждёт фиксированную задержку и отправляет «continue» или снова взводит активную цель. Без повторов запроса и backoff.',
        defaultEnabled: 'Включать по умолчанию во всех новых сессиях',
        defaultEnabledHint: 'Глобальный переключатель по умолчанию — ВЫКЛ. Явный /autoresume on или off в чате сохраняется и важнее этого значения.',
        delayMs: 'Задержка перед возобновлением (мс)',
        delayMsHint: 'Фиксированная задержка после ошибки. При постоянной ошибке чат будет «пинаться» каждые delayMs, пока вы не выключите autoresume.',
        continueText: 'Текст продолжения',
        continueTextHint: 'Отправляется следующим сообщением после сбоя (по умолчанию: continue).',
        failureThreshold: 'Порог последовательных сбоев',
        failureThresholdHint: 'Целое ≥ 1. На первом возобновлении после стольких сбоев модель меняется на следующую резервную.',
        failureWindowMinutes: 'Окно сбоев (минут)',
        failureWindowMinutesHint: '0 — без окна. Если между сбоями прошло больше этого времени, серия начинается заново с 1.',
        infiniteAttempts: 'Бесконечные попытки (никогда не останавливаться)',
        infiniteAttemptsHint: 'Когда резервная цепочка исчерпана, цикл возвращается к основной модели. ВЫКЛ — остановиться после последней резервной.',
        reviveOnMaxTokens: 'Возрождать при max-tokens?',
        reviveOnMaxTokensHint: 'Если ответ оборвался по лимиту токенов (max-tokens), отправить продолжение на текущей модели. Это не считается сбоем и не переключает модель. По умолчанию ВКЛ.',
        restoreTodos: 'Восстанавливать список дел после сбоя?',
        restoreTodosHint: 'Если ход завершился ошибкой или обрезан по лимиту, при старте следующего хода (возобновление плагином или ручное продолжение) заново опубликовать последний видимый список дел официальным событием сессии todo/write — панель задач вернётся. В подсказку модели ничего не добавляется. По умолчанию ВКЛ.',
        restoreInterruptedOnStartup: 'Восстанавливать прерванные сессии при запуске',
        restoreInterruptedOnStartupHint: 'При запуске DSH продолжать корневые сессии, где autoresume был ВКЛ и ход был прерван перезапуском. По умолчанию ВЫКЛ. Только корневые сессии, не субагенты.',
        subagentLabel: 'Автопродолжение',
        subagentDescription: 'Включить, выключить или проверить autoresume у этого субагента',
        optionOn: 'Включить',
        optionOff: 'Выключить',
        optionStatus: 'Показать статус',
        fallbackModels: 'Резервные модели (по порядку)',
        fallbackModelsHint: 'При замыкании цикла он возвращается к основной модели, с которой началось переключение. Каждый заход снова получает свежий порог попыток.',
        fallbackEmpty: 'Резервные модели не заданы. При включённых бесконечных попытках плагин просто отправляет «continue» на текущей модели.',
        fallbackAdd: 'Добавить резервную модель',
        fallbackAddHint: 'Выберите маршрут из живого каталога моделей или добавьте provider/model вручную.',
        catalog: 'Из каталога',
        catalogLoading: 'Загрузка каталога моделей…',
        catalogUnavailable: 'Каталог моделей здесь недоступен. Добавьте маршруты вручную ниже.',
        catalogPartial: 'Не все провайдеры смогли отдать список; каталог может быть неполным.',
        catalogDefaultEffort: 'усилие по умолчанию',
        manualProvider: 'ID провайдера',
        manualModel: 'ID модели',
        manualEffort: 'Reasoning effort (необязательно)',
        add: 'Добавить',
        up: 'Выше',
        down: 'Ниже',
        remove: 'Удалить',
        unknownRoute: 'нет в текущем каталоге моделей — может быть недоступна',
        duplicate: 'Этот маршрут уже есть в цепочке.',
        emptyProviderModel: 'Нужны provider и model.',
        save: 'Сохранить',
        saving: 'Сохранение…',
        saved: 'Сохранено. Работающий плагин сразу использует новые значения.',
        discard: 'Отменить изменения',
        failed: 'Host отклонил изменение.',
        error: 'Не удалось сохранить: ',
        loading: 'Загрузка конфигурации…',
        unavailable: 'Для этой страницы плагин должен объявлять живую конфигурацию. Обновите плагин и откройте страницу заново.',
        readOnly: 'Конфигурация сейчас доступна только для чтения.',
        invalidDelay: 'Задержка должна быть числом ≥ 0.',
        invalidContinue: 'Текст продолжения не должен быть пустым.',
        invalidThreshold: 'Порог сбоев должен быть целым числом ≥ 1.',
        invalidWindow: 'Окно сбоев должно быть числом ≥ 0.',
        invalidFallback: 'У каждой резервной модели должны быть заполнены provider и model.',
        shortWindow: 'Окно сбоев не больше задержки возобновления: быстрые сбои всё равно будут суммироваться.',
        summary: 'Автопродолжение: по умолчанию ВЫКЛ, порог 3 сбоя за 15 минут, задержка 5 с. Откройте «Настроить», чтобы изменить.',
        summaryFallback: 'Настройка автопродолжения, порога сбоев, резервных моделей и глобального включения по умолчанию.',
        attempts: 'попыток',
      },
    }

    let localeFace = null
    let hostCtx = null
    const lang = () => {
      let active = ''
      try {
        const snapshot = localeFace?.getSnapshot?.() ?? localeFace?.getLocale?.()
        active = String(snapshot?.active ?? '')
      } catch {
        active = ''
      }
      const id = (active || (typeof navigator === 'undefined' ? '' : navigator.language) || 'en')
        .toLowerCase().split(/[-_]/)[0]
      return id === 'ru' ? 'ru' : 'en'
    }
    const t = (key) => STRINGS[lang()][key] ?? STRINGS.en[key] ?? key

    const styles = {
      panel: { display: 'flex', flexDirection: 'column', gap: 14, padding: '4px 0 8px' },
      heading: { fontSize: 14, fontWeight: 600, lineHeight: '20px', marginBottom: 3 },
      subtitle: { fontSize: 12, lineHeight: '18px', opacity: 0.7, margin: 0 },
      field: { display: 'flex', flexDirection: 'column', gap: 5 },
      row: { display: 'flex', alignItems: 'flex-start', gap: 8 },
      label: { fontSize: 12, fontWeight: 600, lineHeight: '17px' },
      hint: { fontSize: 12, lineHeight: '17px', opacity: 0.68, margin: 0 },
      input: {
        boxSizing: 'border-box',
        width: '100%',
        padding: '6px 9px',
        borderRadius: 7,
        border: '1px solid rgba(128,128,128,0.4)',
        background: 'transparent',
        color: 'inherit',
        font: 'inherit',
        fontSize: 13,
      },
      checkboxRow: { display: 'flex', alignItems: 'flex-start', gap: 8 },
      checkbox: { marginTop: 3 },
      buttons: { display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' },
      button: {
        padding: '5px 12px',
        borderRadius: 7,
        border: '1px solid rgba(128,128,128,0.45)',
        background: 'transparent',
        color: 'inherit',
        font: 'inherit',
        fontSize: 12,
        cursor: 'pointer',
      },
      buttonPrimary: {
        padding: '5px 12px',
        borderRadius: 7,
        border: '1px solid rgba(96,155,255,0.85)',
        background: 'rgba(96,155,255,0.16)',
        color: 'inherit',
        font: 'inherit',
        fontSize: 12,
        fontWeight: 600,
        cursor: 'pointer',
      },
      smallButton: {
        padding: '3px 8px',
        borderRadius: 6,
        border: '1px solid rgba(128,128,128,0.45)',
        background: 'transparent',
        color: 'inherit',
        font: 'inherit',
        fontSize: 12,
        cursor: 'pointer',
      },
      chain: { display: 'flex', flexDirection: 'column', gap: 6 },
      chainItem: {
        display: 'flex',
        alignItems: 'center',
        gap: 8,
        padding: '6px 9px',
        borderRadius: 7,
        border: '1px solid rgba(128,128,128,0.3)',
        flexWrap: 'wrap',
      },
      index: { fontSize: 12, opacity: 0.65, minWidth: 18 },
      routeLabel: {
        fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Consolas, monospace',
        fontSize: 12,
        lineHeight: '17px',
        wordBreak: 'break-all',
        flex: '1 1 auto',
      },
      warn: { fontSize: 12, lineHeight: '17px', opacity: 0.85, color: 'rgb(214,158,46)' },
      statusOk: { fontSize: 12, lineHeight: '17px', opacity: 0.8 },
      statusError: { fontSize: 12, lineHeight: '17px', opacity: 1, color: 'rgb(224,108,117)' },
      catalogError: { fontSize: 12, lineHeight: '17px', opacity: 0.75 },
    }

    const routeKey = (route) => `${route.provider}\u0000${route.model}\u0000${route.reasoningEffort ?? ''}`
    const routeLabel = (route) => `${route.provider}/${route.model}${route.reasoningEffort ? ` (effort: ${route.reasoningEffort})` : ''}`

    const normalizeFallback = (entry) => {
      const out = { provider: String(entry?.provider ?? '').trim(), model: String(entry?.model ?? '').trim() }
      const effort = String(entry?.reasoningEffort ?? '').trim()
      if (effort) out.reasoningEffort = effort
      return out
    }

    const baselineOf = (value) => ({
      defaultEnabled: value?.defaultEnabled === true,
      delayMs: String(value?.delayMs ?? 5000),
      continueText: typeof value?.continueText === 'string' && value.continueText.length > 0 ? value.continueText : 'continue',
      failureThreshold: String(value?.failureThreshold ?? 3),
      failureWindowMinutes: String(value?.failureWindowMinutes ?? 15),
      infiniteAttempts: value?.infiniteAttempts !== false,
      reviveOnMaxTokens: value?.reviveOnMaxTokens !== false,
      restoreTodos: value?.restoreTodos !== false,
      restoreInterruptedOnStartup: value?.restoreInterruptedOnStartup === true,
      fallbackModels: Array.isArray(value?.fallbackModels) ? value.fallbackModels.map(normalizeFallback) : [],
    })

    function Summary() {
      return h('span', { style: { fontSize: 12, opacity: 0.75 } }, t('summaryFallback'))
    }

    function catalogRoutes(groups) {
      const routes = []
      for (const group of Array.isArray(groups) ? groups : []) {
        const provider = String(group?.id ?? '')
        if (!provider) continue
        for (const model of Array.isArray(group?.models) ? group.models : []) {
          const id = String(model?.id ?? '')
          if (!id) continue
          routes.push({ provider, model: id })
          const efforts = Array.isArray(model?.reasoning?.efforts) ? model.reasoning.efforts : []
          for (const effort of efforts) {
            if (typeof effort === 'string' && effort) routes.push({ provider, model: id, reasoningEffort: effort })
          }
        }
      }
      return routes
    }

    function Card(props) {
      const form = props && props.form
      const snapshot = form && form.state
      const value = snapshot && snapshot.value
      const [draft, setDraft] = React.useState(() => baselineOf(value))
      const [baseline, setBaseline] = React.useState(() => baselineOf(value))
      const [status, setStatus] = React.useState(null)
      const [saving, setSaving] = React.useState(false)
      const [catalog, setCatalog] = React.useState({ status: 'idle', groups: [], failures: [] })
      const [selectedRoute, setSelectedRoute] = React.useState('')
      const [manual, setManual] = React.useState({ provider: '', model: '', reasoningEffort: '' })

      React.useEffect(() => {
        const next = baselineOf(value)
        setBaseline(next)
        setDraft(next)
      }, [
        value?.defaultEnabled, value?.delayMs, value?.continueText, value?.failureThreshold,
        value?.failureWindowMinutes, value?.infiniteAttempts, value?.reviveOnMaxTokens, JSON.stringify(value?.fallbackModels ?? []),
        value?.restoreInterruptedOnStartup, value?.restoreTodos,
      ])

      React.useEffect(() => {
        let active = true
        let remote = null
        const reload = async () => {
          const models = remote?.models
          if (!models || typeof models.catalog !== 'function') {
            if (active) setCatalog({ status: 'unavailable', groups: [], failures: [] })
            return
          }
          try {
            const response = await models.catalog()
            if (!active) return
            if (response && response.ok) {
              setCatalog({ status: 'ready', groups: response.value?.groups ?? [], failures: response.value?.failures ?? [] })
            } else {
              setCatalog({ status: 'unavailable', groups: [], failures: [] })
            }
          } catch {
            if (active) setCatalog({ status: 'unavailable', groups: [], failures: [] })
          }
        }
        try {
          remote = hostCtx?.remote ?? null
        } catch {
          remote = null
        }
        if (!remote || !remote.models || typeof remote.models.catalog !== 'function') {
          setCatalog({ status: 'unavailable', groups: [], failures: [] })
        } else {
          setCatalog({ status: 'loading', groups: [], failures: [] })
          void reload()
          const offs = []
          if (typeof remote.$on === 'function') {
            for (const name of ['llm/adapters-updated', 'settings/document-updated']) {
              try {
                const off = remote.$on(name, () => { void reload() })
                if (typeof off === 'function') offs.push(off)
              } catch { /* ignore */ }
            }
          }
          return () => {
            active = false
            for (const off of offs) {
              try { off() } catch { /* ignore */ }
            }
          }
        }
        return () => { active = false }
      }, [])

      if (!form) {
        return h('p', { style: styles.subtitle }, t('unavailable'))
      }
      if (snapshot.status === 'loading') {
        return h('p', { style: styles.subtitle }, t('loading'))
      }
      if (snapshot.status === 'unavailable') {
        return h('p', { style: styles.subtitle }, t('unavailable'))
      }

      const readOnly = snapshot.writable === false
      const routes = catalogRoutes(catalog.groups)
      const knownKeys = new Set(routes.map(routeKey))
      const dirty = JSON.stringify(draft) !== JSON.stringify(baseline)
      const update = (patch) => {
        setStatus(null)
        setDraft((current) => ({ ...current, ...patch }))
      }

      const move = (index, delta) => {
        const next = draft.fallbackModels.slice()
        const target = index + delta
        if (target < 0 || target >= next.length) return
        const tmp = next[index]
        next[index] = next[target]
        next[target] = tmp
        update({ fallbackModels: next })
      }
      const remove = (index) => {
        update({ fallbackModels: draft.fallbackModels.filter((_, i) => i !== index) })
      }
      const addRoute = (route) => {
        const entry = normalizeFallback(route)
        if (!entry.provider || !entry.model) {
          setStatus({ kind: 'error', text: t('emptyProviderModel') })
          return
        }
        if (draft.fallbackModels.some(existing => routeKey(existing) === routeKey(entry))) {
          setStatus({ kind: 'error', text: t('duplicate') })
          return
        }
        update({ fallbackModels: [...draft.fallbackModels, entry] })
      }
      const addSelected = () => {
        const route = routes.find(candidate => routeKey(candidate) === selectedRoute)
        if (route) addRoute(route)
      }
      const addManual = () => {
        addRoute(manual)
        setManual({ provider: '', model: '', reasoningEffort: '' })
      }

      const validate = () => {
        const delayMs = Number(draft.delayMs)
        if (!Number.isFinite(delayMs) || delayMs < 0) return { error: t('invalidDelay') }
        if (typeof draft.continueText !== 'string' || draft.continueText.trim() === '') return { error: t('invalidContinue') }
        const threshold = Number(draft.failureThreshold)
        if (!Number.isInteger(threshold) || threshold < 1) return { error: t('invalidThreshold') }
        const windowMinutes = Number(draft.failureWindowMinutes)
        if (!Number.isFinite(windowMinutes) || windowMinutes < 0) return { error: t('invalidWindow') }
        const fallbackModels = []
        for (const entry of draft.fallbackModels) {
          const normalized = normalizeFallback(entry)
          if (!normalized.provider || !normalized.model) return { error: t('invalidFallback') }
          if (fallbackModels.some(existing => routeKey(existing) === routeKey(normalized))) return { error: t('duplicate') }
          fallbackModels.push(normalized)
        }
        return {
          value: {
            defaultEnabled: draft.defaultEnabled === true,
            delayMs,
            continueText: draft.continueText,
            failureThreshold: threshold,
            failureWindowMinutes: windowMinutes,
            infiniteAttempts: draft.infiniteAttempts !== false,
            reviveOnMaxTokens: draft.reviveOnMaxTokens !== false,
            restoreTodos: draft.restoreTodos !== false,
            restoreInterruptedOnStartup: draft.restoreInterruptedOnStartup === true,
            fallbackModels,
          },
        }
      }

      const save = async () => {
        if (!dirty || saving || readOnly) return
        setStatus(null)
        const checked = validate()
        if (checked.error) {
          setStatus({ kind: 'error', text: checked.error })
          return
        }
        const next = checked.value
        const prev = baselineOf(value)
        const ops = []
        if (next.defaultEnabled !== prev.defaultEnabled) ops.push({ op: 'set', path: ['defaultEnabled'], value: next.defaultEnabled })
        if (String(next.delayMs) !== String(Number(prev.delayMs))) ops.push({ op: 'set', path: ['delayMs'], value: next.delayMs })
        if (next.continueText !== prev.continueText) ops.push({ op: 'set', path: ['continueText'], value: next.continueText })
        if (String(next.failureThreshold) !== String(Number(prev.failureThreshold))) ops.push({ op: 'set', path: ['failureThreshold'], value: next.failureThreshold })
        if (String(next.failureWindowMinutes) !== String(Number(prev.failureWindowMinutes))) ops.push({ op: 'set', path: ['failureWindowMinutes'], value: next.failureWindowMinutes })
        if (next.infiniteAttempts !== prev.infiniteAttempts) ops.push({ op: 'set', path: ['infiniteAttempts'], value: next.infiniteAttempts })
        if (next.reviveOnMaxTokens !== prev.reviveOnMaxTokens) ops.push({ op: 'set', path: ['reviveOnMaxTokens'], value: next.reviveOnMaxTokens })
        if (next.restoreTodos !== prev.restoreTodos) ops.push({ op: 'set', path: ['restoreTodos'], value: next.restoreTodos })
        if (next.restoreInterruptedOnStartup !== prev.restoreInterruptedOnStartup) ops.push({ op: 'set', path: ['restoreInterruptedOnStartup'], value: next.restoreInterruptedOnStartup })
        if (JSON.stringify(next.fallbackModels) !== JSON.stringify(prev.fallbackModels)) ops.push({ op: 'set', path: ['fallbackModels'], value: next.fallbackModels })
        if (ops.length === 0) {
          setDraft(baseline)
          return
        }
        setSaving(true)
        try {
          const accepted = await form.mutate(ops, snapshot.revision)
          if (accepted === false) {
            setStatus({ kind: 'error', text: t('failed') })
          } else {
            setStatus({ kind: 'ok', text: t('saved') })
            setBaseline(draft)
          }
        } catch (error) {
          setStatus({ kind: 'error', text: t('error') + (error && error.message ? error.message : String(error)) })
        } finally {
          setSaving(false)
        }
      }

      const disabled = readOnly || saving
      const fieldId = (name) => `dsh-auto-resume-${name}`
      const numericInput = (name, label, hint, min, step) => h('div', { style: styles.field },
        h('label', { style: styles.label, htmlFor: fieldId(name) }, t(label)),
        h('input', {
          id: fieldId(name),
          type: 'number',
          style: { ...styles.input, maxWidth: 220 },
          value: draft[name],
          min,
          step,
          disabled,
          onChange: (event) => update({ [name]: event.target.value }),
        }),
        h('p', { style: styles.hint }, t(hint)),
      )
      const checkbox = (name, label, hint) => h('div', { style: styles.field },
        h('label', { style: styles.checkboxRow },
          h('input', {
            id: fieldId(name),
            type: 'checkbox',
            style: styles.checkbox,
            checked: draft[name] === true,
            disabled,
            onChange: (event) => update({ [name]: event.target.checked }),
          }),
          h('span', { style: styles.label }, t(label)),
        ),
        h('p', { style: styles.hint }, t(hint)),
      )

      const windowNumber = Number(draft.failureWindowMinutes)
      const delayNumber = Number(draft.delayMs)
      const shortWindow = Number.isFinite(windowNumber) && windowNumber > 0 && Number.isFinite(delayNumber)
        && windowNumber * 60000 <= delayNumber

      const catalogNotice = catalog.status === 'loading'
        ? h('p', { style: styles.catalogError }, t('catalogLoading'))
        : catalog.status === 'unavailable'
          ? h('p', { style: styles.catalogError }, t('catalogUnavailable'))
          : catalog.failures.length > 0
            ? h('p', { style: styles.warn }, t('catalogPartial'))
            : null

      const catalogSelect = catalog.status === 'ready' && routes.length > 0
        ? h('div', { style: styles.field },
          h('label', { style: styles.label, htmlFor: fieldId('catalog') }, t('catalog')),
          h('div', { style: styles.row },
            h('select', {
              id: fieldId('catalog'),
              style: { ...styles.input, flex: '1 1 auto' },
              value: selectedRoute,
              disabled,
              onChange: (event) => setSelectedRoute(event.target.value),
            },
              h('option', { value: '' }, '—'),
              ...catalog.groups.map(group => h('optgroup', { key: group.id, label: group.name || group.id },
                ...routes.filter(route => route.provider === group.id).map(route => h('option', {
                  key: routeKey(route),
                  value: routeKey(route),
                }, `${route.model}${route.reasoningEffort ? ` · ${route.reasoningEffort}` : ` · ${t('catalogDefaultEffort')}`}`)),
              )),
            ),
            h('button', {
              type: 'button',
              style: { ...styles.smallButton, opacity: selectedRoute && !disabled ? 1 : 0.5 },
              disabled: !selectedRoute || disabled,
              onClick: addSelected,
            }, t('add')),
          ),
        )
        : null

      return h('div', { style: styles.panel },
        h('div', null,
          h('div', { style: styles.heading }, t('title')),
          h('p', { style: styles.subtitle }, t('subtitle')),
        ),
        readOnly ? h('p', { style: styles.warn }, t('readOnly')) : null,
        checkbox('defaultEnabled', 'defaultEnabled', 'defaultEnabledHint'),
        numericInput('delayMs', 'delayMs', 'delayMsHint', 0, 100),
        h('div', { style: styles.field },
          h('label', { style: styles.label, htmlFor: fieldId('continueText') }, t('continueText')),
          h('input', {
            id: fieldId('continueText'),
            type: 'text',
            style: styles.input,
            value: draft.continueText,
            disabled,
            onChange: (event) => update({ continueText: event.target.value }),
          }),
          h('p', { style: styles.hint }, t('continueTextHint')),
        ),
        numericInput('failureThreshold', 'failureThreshold', 'failureThresholdHint', 1, 1),
        numericInput('failureWindowMinutes', 'failureWindowMinutes', 'failureWindowMinutesHint', 0, 1),
        shortWindow ? h('p', { style: styles.warn }, t('shortWindow')) : null,
        checkbox('infiniteAttempts', 'infiniteAttempts', 'infiniteAttemptsHint'),
        checkbox('reviveOnMaxTokens', 'reviveOnMaxTokens', 'reviveOnMaxTokensHint'),
        checkbox('restoreTodos', 'restoreTodos', 'restoreTodosHint'),
        checkbox('restoreInterruptedOnStartup', 'restoreInterruptedOnStartup', 'restoreInterruptedOnStartupHint'),
        h('div', { style: styles.field },
          h('div', { style: styles.label }, t('fallbackModels')),
          h('p', { style: styles.hint }, t('fallbackModelsHint')),
          draft.fallbackModels.length === 0
            ? h('p', { style: styles.hint }, t('fallbackEmpty'))
            : h('div', { style: styles.chain },
              ...draft.fallbackModels.map((entry, index) => {
                const unlisted = catalog.status === 'ready' && routes.length > 0 && !knownKeys.has(routeKey(entry))
                return h('div', { key: `${routeKey(entry)}:${index}`, style: styles.chainItem },
                  h('span', { style: styles.index }, `${index + 1}.`),
                  h('span', { style: styles.routeLabel }, routeLabel(entry)),
                  unlisted ? h('span', { style: styles.warn }, t('unknownRoute')) : null,
                  h('button', {
                    type: 'button',
                    style: { ...styles.smallButton, opacity: index > 0 && !disabled ? 1 : 0.5 },
                    disabled: index === 0 || disabled,
                    onClick: () => move(index, -1),
                  }, t('up')),
                  h('button', {
                    type: 'button',
                    style: { ...styles.smallButton, opacity: index < draft.fallbackModels.length - 1 && !disabled ? 1 : 0.5 },
                    disabled: index === draft.fallbackModels.length - 1 || disabled,
                    onClick: () => move(index, 1),
                  }, t('down')),
                  h('button', {
                    type: 'button',
                    style: { ...styles.smallButton, opacity: disabled ? 0.5 : 1 },
                    disabled,
                    onClick: () => remove(index),
                  }, t('remove')),
                )
              }),
            ),
          h('div', { style: { ...styles.field, marginTop: 4 } },
            h('div', { style: styles.label }, t('fallbackAdd')),
            h('p', { style: styles.hint }, t('fallbackAddHint')),
            catalogNotice,
            catalogSelect,
            h('div', { style: styles.row },
              h('input', {
                type: 'text',
                style: { ...styles.input, flex: '1 1 0', minWidth: 100 },
                placeholder: t('manualProvider'),
                'aria-label': t('manualProvider'),
                value: manual.provider,
                disabled,
                onChange: (event) => setManual({ ...manual, provider: event.target.value }),
              }),
              h('input', {
                type: 'text',
                style: { ...styles.input, flex: '1 1 0', minWidth: 100 },
                placeholder: t('manualModel'),
                'aria-label': t('manualModel'),
                value: manual.model,
                disabled,
                onChange: (event) => setManual({ ...manual, model: event.target.value }),
              }),
              h('input', {
                type: 'text',
                style: { ...styles.input, flex: '1 1 0', minWidth: 100 },
                placeholder: t('manualEffort'),
                'aria-label': t('manualEffort'),
                value: manual.reasoningEffort,
                disabled,
                onChange: (event) => setManual({ ...manual, reasoningEffort: event.target.value }),
              }),
              h('button', {
                type: 'button',
                style: { ...styles.smallButton, opacity: manual.provider.trim() && manual.model.trim() && !disabled ? 1 : 0.5 },
                disabled: !manual.provider.trim() || !manual.model.trim() || disabled,
                onClick: addManual,
              }, t('add')),
            ),
          ),
        ),
        h('div', { style: styles.buttons },
          h('button', {
            type: 'button',
            style: { ...styles.buttonPrimary, opacity: dirty && !saving && !readOnly ? 1 : 0.5 },
            disabled: !dirty || saving || readOnly,
            onClick: save,
          }, saving ? t('saving') : t('save')),
          h('button', {
            type: 'button',
            style: { ...styles.button, opacity: dirty && !saving ? 1 : 0.5 },
            disabled: !dirty || saving,
            onClick: () => { setStatus(null); setDraft(baseline) },
          }, t('discard')),
          status === null ? null : h('span', {
            role: 'status',
            style: status.kind === 'error' ? styles.statusError : styles.statusOk,
          }, status.text),
        ),
      )
    }

    const entry = (props) => {
      if (props && props.view === 'summary') return h(Summary, null)
      return h(Card, props || {})
    }

    return {
      inject: ['slots', 'remote', 'remote.models'],
      apply(ctx) {
        hostCtx = ctx
        ctx.inject(['locale'], (scope) => {
          scope.effect(() => {
            const face = scope.get('locale')
            localeFace = face ?? null
            return () => {
              if (localeFace === face) localeFace = null
            }
          }, 'dsh-auto-resume: ui locale')
        })
        ctx.inject(['commandUi', 'sessions', 'remote', 'remote.commands'], (scope) => {
          scope.effect(() => {
            const commandUi = scope.get('commandUi')
            const sessions = scope.get('sessions')
            if (!commandUi || typeof commandUi.register !== 'function') return
            const isSubagentSession = (session) => {
              try {
                return Boolean(sessions && typeof sessions.subagentAddress === 'function'
                  && session && sessions.subagentAddress(session.sessionId) !== undefined)
              } catch {
                return false
              }
            }
            const notify = (sessionId, level, text) => {
              try {
                const actx = sessions && typeof sessions.scope === 'function' ? sessions.scope(sessionId) : undefined
                const conversation = actx && typeof actx.get === 'function' ? actx.get('conversation') : undefined
                if (conversation && conversation.input && typeof conversation.input.for === 'function') {
                  conversation.input.for(actx).notify(level, text)
                }
              } catch {
                // The command flow node still shows the result.
              }
            }
            const runCommand = async (session, line) => {
              try {
                const commands = scope.get('remote.commands')
                if (!commands || typeof commands.execute !== 'function') return
                const response = await commands.execute(session.sessionId, line, [])
                if (!response || response.ok !== true) {
                  const error = response && response.error
                  notify(session.sessionId, 'error', 'autoresume: ' + (error && (error.message || error.code) ? (error.message || error.code) : 'command failed'))
                } else if (response.value && response.value.result && response.value.result.kind === 'error') {
                  notify(session.sessionId, 'error', response.value.result.text || 'autoresume failed')
                }
              } catch (error) {
                notify(session.sessionId, 'error', 'autoresume: ' + (error && error.message ? error.message : String(error)))
              }
            }
            return commandUi.register({
              name: 'autoresume',
              label: () => t('subagentLabel'),
              description: () => t('subagentDescription'),
              available: (session) => isSubagentSession(session),
              ui: {
                kind: 'popupSelect',
                options: async () => [
                  { id: 'on', label: t('optionOn') },
                  { id: 'off', label: t('optionOff') },
                  { id: 'status', label: t('optionStatus') },
                ],
                onSelect: async (option, session) => {
                  const lines = { on: '/autoresume on', off: '/autoresume off', status: '/autoresume status' }
                  const line = option && lines[option.id]
                  if (line) await runCommand(session, line)
                },
              },
            })
          }, 'dsh-auto-resume: subagent command')
        })
        ctx.slots.inject('plugins.row.config', () => ctx.slots.register({
          name: 'plugins.row.config',
    key: '@korosu/dsh-auto-resume#dsh-auto-resume',
        }, entry))
      },
    }
  },
})
