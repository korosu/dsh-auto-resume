import z from '@deepseek-ai/schemastery'

/** Largest delay accepted by Node timers; larger values would overflow to 1 ms. */
export const MAX_DELAY_MS = 2_147_483_647

export interface Route {
  readonly provider: string
  readonly model: string
  readonly reasoningEffort?: string
}

export interface ResolvedConfig {
  readonly defaultEnabled: boolean
  readonly delayMs: number
  readonly continueText: string
  readonly failureThreshold: number
  readonly failureWindowMinutes: number
  readonly infiniteAttempts: boolean
  readonly reviveOnMaxTokens: boolean
  readonly restoreTodos: boolean
  readonly restoreInterruptedOnStartup: boolean
  readonly fallbackModels: readonly Route[]
}

/** Native volatile configuration (editable live from the Plugins page). */
export const Config = z.object({
  defaultEnabled: z.boolean()
    .default(false)
    .description('Включать autoresume по умолчанию для новых сессий. По умолчанию выключено; явные /autoresume on|off сохраняются отдельно и переживают перезагрузку плагина/DSH.')
    .volatile(),
  delayMs: z.number()
    .default(5000)
    .min(0)
    .max(MAX_DELAY_MS)
    .description('Фиксированная задержка перед возобновлением, мс (без backoff). Ограничена максимальной задержкой таймера Node.')
    .volatile(),
  continueText: z.string()
    .default('continue')
    .description('Текст сообщения-возобновления.')
    .volatile(),
  failureThreshold: z.number()
    .default(3)
    .min(1)
    .step(1)
    .description('Сколько падений подряд на текущем маршруте допускается до переключения на резервную модель.')
    .volatile(),
  failureWindowMinutes: z.number()
    .default(15)
    .min(0)
    .description('Падения считаются подряд, если между соседними падениями не больше этого времени, минут; 0 — без ограничения по времени.')
    .volatile(),
  infiniteAttempts: z.boolean()
    .default(true)
    .description('Бесконечные попытки: после конца цепочки возвращаться к основной модели и никогда не останавливаться. Если выключено — остановиться после исчерпания цепочки.')
    .volatile(),
  reviveOnMaxTokens: z.boolean()
    .default(true)
    .description('Возобновлять ход после обрезки ответа по лимиту токенов (turn/end max-tokens): отправить продолжение на текущей модели. Не считается сбоем для порога и резервных моделей.')
    .volatile(),
  restoreTodos: z.boolean()
    .default(true)
    .description('Восстанавливать список дел (todo) после сбоя или обрезки хода: при следующем ходе (возобновление плагином или ручное продолжение) заново записать последний видимый список в журнал сессии событием todo/write, чтобы панель задач снова стала видимой. Текст в подсказку модели не добавляется.')
    .volatile(),
  restoreInterruptedOnStartup: z.boolean()
    .default(false)
    .description('При запуске DSH автоматически продолжать корневые сессии с включённым autoresume, прерванные перезапуском (по умолчанию выключено).')
    .volatile(),
  fallbackModels: z.array(z.object({
    provider: z.string().required().description('Провайдер (id из каталога).'),
    model: z.string().required().description('Модель.'),
    reasoningEffort: z.string().description('Необязательный reasoning effort; пусто — значение адаптера по умолчанию.'),
  }))
    .default([])
    .description('Упорядоченная цепочка резервных моделей: provider, model, необязательный reasoningEffort.')
    .volatile(),
})

export function readValue(value: unknown): unknown {
  if (value !== null && typeof value === 'object') {
    const getter = (value as { get?: unknown }).get
    if (typeof getter === 'function') {
      try {
        return (getter as () => unknown).call(value)
      } catch {
        return undefined
      }
    }
  }
  return value
}

export function normalizeRoute(value: unknown): Route | undefined {
  if (value === null || typeof value !== 'object') return undefined
  const record = value as Record<string, unknown>
  if (typeof record.provider !== 'string' || record.provider.length === 0) return undefined
  if (typeof record.model !== 'string' || record.model.length === 0) return undefined
  const route: { provider: string; model: string; reasoningEffort?: string } = {
    provider: record.provider,
    model: record.model,
  }
  if (typeof record.reasoningEffort === 'string' && record.reasoningEffort.length > 0) {
    route.reasoningEffort = record.reasoningEffort
  }
  return route
}

export function routeKeyOf(route: Route | undefined): string | undefined {
  if (!route) return undefined
  return `${route.provider}\u0000${route.model}\u0000${route.reasoningEffort ?? ''}`
}

export function routeLabel(route: Route | undefined): string {
  return route ? `${route.provider}/${route.model}` : 'unknown'
}

export function sameRoute(a: Route | undefined, b: Route | undefined): boolean {
  const ak = routeKeyOf(a)
  return ak !== undefined && ak === routeKeyOf(b)
}

export function buildCycle(anchor: Route, fallbacks: readonly Route[]): Route[] {
  const cycle: Route[] = []
  const seen = new Set<string>()
  for (const route of [anchor, ...fallbacks]) {
    const key = routeKeyOf(route)
    if (key === undefined || seen.has(key)) continue
    seen.add(key)
    cycle.push(route)
  }
  return cycle
}

export function resolveConfig(raw: unknown): ResolvedConfig {
  const input = raw !== null && typeof raw === 'object' ? raw as Record<string, unknown> : {}
  const delayValue = readValue(input.delayMs)
  const delay = typeof delayValue === 'number' && Number.isFinite(delayValue)
    ? Math.min(MAX_DELAY_MS, Math.max(0, delayValue))
    : 5000
  const textValue = readValue(input.continueText)
  const continueText = typeof textValue === 'string' && textValue.length > 0
    ? textValue
    : 'continue'
  const thresholdValue = readValue(input.failureThreshold)
  const failureThreshold = typeof thresholdValue === 'number' && Number.isFinite(thresholdValue) && thresholdValue >= 1
    ? Math.floor(thresholdValue)
    : 3
  const windowValue = readValue(input.failureWindowMinutes)
  const failureWindowMinutes = typeof windowValue === 'number' && Number.isFinite(windowValue) && windowValue >= 0
    ? windowValue
    : 15
  const infiniteValue = readValue(input.infiniteAttempts)
  const infiniteAttempts = infiniteValue !== false
  const reviveOnMaxTokensValue = readValue(input.reviveOnMaxTokens)
  const reviveOnMaxTokens = reviveOnMaxTokensValue !== false
  const restoreTodosValue = readValue(input.restoreTodos)
  const restoreTodos = restoreTodosValue !== false
  const restoreInterruptedValue = readValue(input.restoreInterruptedOnStartup)
  const restoreInterruptedOnStartup = restoreInterruptedValue === true
  const defaultEnabledValue = readValue(input.defaultEnabled)
  const defaultEnabled = defaultEnabledValue === true
  const fallbackValue = readValue(input.fallbackModels)
  const fallbackModels: Route[] = []
  if (Array.isArray(fallbackValue)) {
    for (const item of fallbackValue) {
      const route = normalizeRoute(item)
      if (route) fallbackModels.push(route)
    }
  }
  return {
    defaultEnabled,
    delayMs: delay,
    continueText,
    failureThreshold,
    failureWindowMinutes,
    infiniteAttempts,
    reviveOnMaxTokens,
    restoreTodos,
    restoreInterruptedOnStartup,
    fallbackModels,
  }
}
