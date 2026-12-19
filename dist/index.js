/**
 * dsh-auto-resume — keep a chat going when a turn fails while you are away.
 *
 * Per-session, opt-in (`/autoresume on`, or the global `defaultEnabled` switch).
 * When the agent emits `agent/error` for a chat with auto-resume enabled, the
 * plugin waits a fixed delay, waits for the agent to settle, and — only if the
 * chat was not touched by any foreign, non-plugin message in the meantime —
 * either re-arms a disarmed, active goal (if the goal service is available and
 * has rounds left) and posts one plain "continue" follow-up.
 *
 * v0.3.0 adds:
 *  - a native volatile Config (Plugins page) with a global "enabled by default"
 *    switch (default OFF), failure threshold, failure window, infinite attempts
 *    and an ordered fallback-model chain;
 *  - durable explicit `/autoresume on|off` choices in ctx.storageDomain;
 *  - automatic switching to the next fallback model when the failure streak
 *    reaches the threshold (between revivals, never as a per-request retry).
 *
 * Managed in-process subagents (ctx.subagents) inherit the tree root's toggle
 * unless they were toggled themselves. A failed child would normally be
 * settled and disposed by its manager as soon as it becomes idle, so for a
 * child the plugin claims a maintenance slot at the idle transition, holds it
 * for the same fixed delay, and queues "continue" from inside that slot. The
 * child's manager then observes real follow-up work instead of settling it.
 *
 * Deliberate cancellation does not emit `agent/error`, so user cancellations
 * are never revived. The plugin does not retry individual model requests and
 * does not back off.
 */
import z from '@deepseek-ai/schemastery';
export const name = 'dsh-auto-resume';
/** `commands` is required; goals/agents/subagents/llm/storageDomain are optional. */
export const inject = ['commands'];
/** Native volatile configuration (editable live from the Plugins page). */
export const Config = z.object({
    defaultEnabled: z.boolean()
        .default(false)
        .description('Включать autoresume по умолчанию для новых сессий. По умолчанию выключено; явные /autoresume on|off сохраняются отдельно и переживают перезагрузку плагина/DSH.')
        .volatile(),
    delayMs: z.number()
        .default(5000)
        .min(0)
        .description('Фиксированная задержка перед возобновлением, мс (без backoff).')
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
    fallbackModels: z.array(z.object({
        provider: z.string().required().description('Провайдер (id из каталога).'),
        model: z.string().required().description('Модель.'),
        reasoningEffort: z.string().description('Необязательный reasoning effort; пусто — значение адаптера по умолчанию.'),
    }))
        .default([])
        .description('Упорядоченная цепочка резервных моделей: provider, model, необязательный reasoningEffort.')
        .volatile(),
});
const DEFAULT_DELAY_MS = 5000;
const DEFAULT_CONTINUE_TEXT = 'continue';
const DEFAULT_FAILURE_THRESHOLD = 3;
const DEFAULT_FAILURE_WINDOW_MINUTES = 15;
const SOURCE_KIND = 'dsh-auto-resume';
const STORAGE_DOMAIN = 'dsh_auto_resume';
const STORAGE_TABLE = 'toggles';
function readValue(value) {
    if (value !== null && typeof value === 'object') {
        const getter = value.get;
        if (typeof getter === 'function') {
            try {
                return getter.call(value);
            }
            catch {
                return undefined;
            }
        }
    }
    return value;
}
function normalizeRoute(value) {
    if (value === null || typeof value !== 'object')
        return undefined;
    const record = value;
    if (typeof record.provider !== 'string' || record.provider.length === 0)
        return undefined;
    if (typeof record.model !== 'string' || record.model.length === 0)
        return undefined;
    const route = {
        provider: record.provider,
        model: record.model,
    };
    if (typeof record.reasoningEffort === 'string' && record.reasoningEffort.length > 0) {
        route.reasoningEffort = record.reasoningEffort;
    }
    return route;
}
function routeKeyOf(route) {
    if (!route)
        return undefined;
    return `${route.provider}\u0000${route.model}\u0000${route.reasoningEffort ?? ''}`;
}
function routeLabel(route) {
    return route ? `${route.provider}/${route.model}` : 'unknown';
}
function sameRoute(a, b) {
    const ak = routeKeyOf(a);
    return ak !== undefined && ak === routeKeyOf(b);
}
function resolveConfig(raw) {
    const input = raw !== null && typeof raw === 'object' ? raw : {};
    const delayValue = readValue(input.delayMs);
    const delay = typeof delayValue === 'number' && Number.isFinite(delayValue)
        ? Math.max(0, delayValue)
        : DEFAULT_DELAY_MS;
    const textValue = readValue(input.continueText);
    const continueText = typeof textValue === 'string' && textValue.length > 0
        ? textValue
        : DEFAULT_CONTINUE_TEXT;
    const thresholdValue = readValue(input.failureThreshold);
    const failureThreshold = typeof thresholdValue === 'number' && Number.isFinite(thresholdValue) && thresholdValue >= 1
        ? Math.floor(thresholdValue)
        : DEFAULT_FAILURE_THRESHOLD;
    const windowValue = readValue(input.failureWindowMinutes);
    const failureWindowMinutes = typeof windowValue === 'number' && Number.isFinite(windowValue) && windowValue >= 0
        ? windowValue
        : DEFAULT_FAILURE_WINDOW_MINUTES;
    const infiniteValue = readValue(input.infiniteAttempts);
    const infiniteAttempts = infiniteValue !== false;
    const reviveOnMaxTokensValue = readValue(input.reviveOnMaxTokens);
    const reviveOnMaxTokens = reviveOnMaxTokensValue !== false;
    const defaultEnabledValue = readValue(input.defaultEnabled);
    const defaultEnabled = defaultEnabledValue === true;
    const fallbackValue = readValue(input.fallbackModels);
    const fallbackModels = [];
    if (Array.isArray(fallbackValue)) {
        for (const item of fallbackValue) {
            const route = normalizeRoute(item);
            if (route)
                fallbackModels.push(route);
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
        fallbackModels,
    };
}
function isAgentLike(value) {
    const candidate = value;
    return candidate !== null && candidate !== undefined && typeof candidate === 'object'
        && typeof candidate.id === 'string'
        && typeof candidate.whenIdle === 'function'
        && typeof candidate.followup === 'function';
}
function hasQueuedInput(agent) {
    try {
        const inbox = agent.inbox;
        if (!inbox)
            return false;
        return (inbox.nextTurn?.length ?? 0) > 0 || (inbox.nextStep?.length ?? 0) > 0;
    }
    catch {
        return false;
    }
}
function createContinuationMessage(text) {
    const id = globalThis.crypto.randomUUID();
    return Object.freeze({
        id,
        role: 'user',
        source: Object.freeze({ kind: SOURCE_KIND }),
        content: Object.freeze([Object.freeze({ type: 'text', text })]),
    });
}
const toggleValueSchema = {
    parse(raw) {
        if (raw !== null && typeof raw === 'object') {
            const record = raw;
            if (typeof record.enabled === 'boolean' && record.explicit === true) {
                const updatedAt = typeof record.updatedAt === 'number' && Number.isFinite(record.updatedAt) ? record.updatedAt : 0;
                return { enabled: record.enabled, explicit: true, updatedAt };
            }
        }
        throw new Error('invalid dsh-auto-resume toggle record');
    },
};
function buildCycle(anchor, fallbacks) {
    const cycle = [];
    const seen = new Set();
    for (const route of [anchor, ...fallbacks]) {
        const key = routeKeyOf(route);
        if (key === undefined || seen.has(key))
            continue;
        seen.add(key);
        cycle.push(route);
    }
    return cycle;
}
export function apply(rawCtx, rawConfig) {
    const ctx = rawCtx;
    let configRef = rawConfig ?? {};
    const cfg = () => resolveConfig(configRef);
    const states = new Map();
    const persisted = new Map();
    let domain;
    let table;
    let disposed = false;
    let readyDone = false;
    const queuedEvents = [];
    let ready;
    const goals = () => {
        try {
            const service = typeof ctx.get === 'function' ? ctx.get('goals') : undefined;
            if (service && typeof service.get === 'function'
                && typeof service.resume === 'function') {
                return service;
            }
        }
        catch {
            // Optional service: treat lookup failure as absent.
        }
        return undefined;
    };
    const subagentsService = () => {
        try {
            const service = typeof ctx.get === 'function' ? ctx.get('subagents') : undefined;
            if (service && typeof service.rootOf === 'function') {
                return service;
            }
        }
        catch {
            // Optional service.
        }
        return undefined;
    };
    const llmService = () => {
        try {
            const service = typeof ctx.get === 'function' ? ctx.get('llm') : undefined;
            if (service && typeof service.resolveCallConfig === 'function') {
                return service;
            }
        }
        catch {
            // Optional service.
        }
        return undefined;
    };
    const warn = (message, error) => {
        try {
            ctx.logger?.warn?.(`[${name}] ${message}`, error);
        }
        catch {
            // Logging must never break the plugin.
        }
    };
    const warnIfWindowTooShort = (config) => {
        if (config.failureWindowMinutes > 0 && config.failureWindowMinutes * 60000 <= config.delayMs) {
            warn(`failureWindowMinutes (${config.failureWindowMinutes} min) is not longer than delayMs (${config.delayMs} ms); a failure series may never reach the threshold`);
        }
    };
    const getState = (agentId) => {
        let state = states.get(agentId);
        if (!state) {
            const saved = persisted.get(agentId);
            state = {
                enabled: saved ? saved.enabled : cfg().defaultEnabled,
                explicit: saved !== undefined,
                epoch: 0,
                ownIds: new Set(),
                streak: 0,
                lastFailureAt: null,
                routeKey: null,
                stopped: false,
                anchorRoute: null,
                currentIndex: 0,
                applyingSelection: 0,
            };
            states.set(agentId, state);
        }
        return state;
    };
    const cancelPending = (state) => {
        const pending = state.pending;
        if (!pending)
            return;
        state.pending = undefined;
        if (pending.timer !== undefined) {
            clearTimeout(pending.timer);
            pending.timer = undefined;
        }
        const cancelWait = pending.cancelWait;
        pending.cancelWait = undefined;
        cancelWait?.();
    };
    const isLiveAgent = (agent) => {
        if (disposed)
            return false;
        try {
            const service = typeof ctx.get === 'function' ? ctx.get('agents') : undefined;
            const agents = service;
            if (agents && typeof agents.get === 'function' && agents.get(agent.id) !== agent)
                return false;
        }
        catch {
            return false;
        }
        return true;
    };
    /** Resolve the exact live agent for a session id (used by session-only events). */
    const liveAgentById = (agentId) => {
        try {
            const service = typeof ctx.get === 'function' ? ctx.get('agents') : undefined;
            const agents = service;
            if (!agents || typeof agents.get !== 'function')
                return undefined;
            const agent = agents.get(agentId);
            return isAgentLike(agent) ? agent : undefined;
        }
        catch {
            return undefined;
        }
    };
    /**
     * The subagent tree root for a live managed in-process child, or undefined
     * for an ordinary top-level agent (and whenever the optional subagents
     * service is unavailable).
     */
    const managedRoot = (agent) => {
        try {
            const subagents = subagentsService();
            if (!subagents)
                return undefined;
            const root = subagents.rootOf(agent);
            if (isAgentLike(root) && root !== agent)
                return root;
        }
        catch {
            // Not a resident managed child (or no live owner): treat as ordinary.
        }
        return undefined;
    };
    /**
     * Effective toggle for an agent. A managed child inherits the tree root's
     * effective setting unless /autoresume was run for the child itself. A
     * session without an explicit choice follows the live `defaultEnabled`.
     */
    const effectiveEnabled = (agent, knownRoot) => {
        const own = states.get(agent.id);
        if (own?.explicit)
            return own.enabled;
        const root = knownRoot ?? managedRoot(agent);
        if (root !== undefined)
            return effectiveEnabled(root);
        return cfg().defaultEnabled;
    };
    const currentRoute = (agent) => {
        try {
            const model = agent.model;
            if (model && typeof model.current === 'function')
                return normalizeRoute(model.current());
        }
        catch {
            // Model API unavailable on this agent.
        }
        return undefined;
    };
    const nextFallbackPreview = (state, current, config) => {
        const anchor = state.anchorRoute ?? current;
        if (!anchor)
            return undefined;
        const cycle = buildCycle(anchor, config.fallbackModels);
        if (cycle.length <= 1)
            return undefined;
        const index = cycle.findIndex((route) => sameRoute(route, current));
        if (index >= 0) {
            if (index + 1 < cycle.length)
                return cycle[index + 1];
            if (config.infiniteAttempts) {
                for (const route of cycle) {
                    if (!sameRoute(route, current))
                        return route;
                }
            }
            return undefined;
        }
        for (const route of cycle) {
            if (!sameRoute(route, current))
                return route;
        }
        return undefined;
    };
    const persistToggle = async (agentId, enabled) => {
        const record = { enabled, explicit: true, updatedAt: Date.now() };
        if (!table)
            return false;
        try {
            await table.put(agentId, record);
            persisted.set(agentId, record);
            return true;
        }
        catch (error) {
            warn('could not persist the autoresume toggle; it stays active in memory only', error);
            return false;
        }
    };
    /**
     * Best-effort: re-arm an active goal that an error disarmed, as long as its
     * round budget still has capacity. Paused/blocked/complete/armed goals,
     * missing goal service, or a failing resume are left to the plain
     * "continue" follow-up.
     */
    const rearmGoal = (agent) => {
        const service = goals();
        if (!service)
            return false;
        let goal;
        try {
            goal = service.get(agent);
        }
        catch (error) {
            warn('could not read goal state', error);
            return false;
        }
        if (!goal || goal.phase !== 'active' || goal.activation !== 'disarmed')
            return false;
        if (typeof goal.roundsStarted === 'number' && typeof goal.maxGoalRounds === 'number'
            && goal.roundsStarted >= goal.maxGoalRounds) {
            return false;
        }
        try {
            service.resume(agent, { id: goal.id, revision: goal.revision });
            return true;
        }
        catch (error) {
            warn('could not re-arm goal; falling back to a plain continuation', error);
            return false;
        }
    };
    const sendContinue = (agent, state) => {
        const message = createContinuationMessage(cfg().continueText);
        state.ownIds.add(message.id);
        try {
            agent.followup(message);
        }
        catch (error) {
            state.ownIds.delete(message.id);
            warn('could not queue the continuation', error);
        }
    };
    /**
     * Apply a model selection to the agent. Root sessions use the public
     * `agent.model.select`; managed children go through `subagents.selectModel`
     * (which validates and flushes) when available, with a direct fallback.
     * Never touches the global default model.
     */
    const applyRouteSelection = async (agent, state, selection, isChild) => {
        const subagents = subagentsService();
        state.applyingSelection += 1;
        try {
            if (isChild && subagents && typeof subagents.selectModel === 'function') {
                try {
                    await subagents.selectModel(agent.id, selection, { kind: 'user' }, new AbortController().signal);
                    return true;
                }
                catch (error) {
                    warn(`subagents.selectModel failed for ${routeLabel(selection)}; trying direct selection`, error);
                }
            }
            const model = agent.model;
            if (!model || typeof model.select !== 'function')
                return false;
            model.select(selection);
            if (isChild) {
                try {
                    const sessions = typeof ctx.get === 'function' ? ctx.get('sessions') : undefined;
                    if (sessions && typeof sessions.flush === 'function')
                        await sessions.flush(agent.session);
                }
                catch (error) {
                    warn('could not flush model selection for subagent', error);
                }
            }
            return true;
        }
        finally {
            state.applyingSelection -= 1;
        }
    };
    const stillWanted = (agent, state, token, signal) => {
        if (signal?.aborted || disposed)
            return false;
        if (state.pending !== token || token.epoch !== state.epoch)
            return false;
        if (!effectiveEnabled(agent, token.isChild ? token.root : undefined))
            return false;
        if (hasQueuedInput(agent))
            return false;
        if (!isLiveAgent(agent))
            return false;
        return true;
    };
    /**
     * At revival time, if the failure streak reached the threshold, advance
     * along the fallback cycle. Returns 'stopped' when the chain is exhausted
     * and infiniteAttempts is false; 'switched' when a fallback was applied;
     * 'none' when no switch was needed (or none could be applied).
     */
    const maybeSwitchRoute = async (agent, state, token, signal) => {
        const config = cfg();
        if (state.streak < config.failureThreshold)
            return 'none';
        const current = currentRoute(agent);
        const anchor = state.anchorRoute ?? current;
        if (!anchor) {
            if (!config.infiniteAttempts) {
                state.stopped = true;
                return 'stopped';
            }
            state.streak = 0;
            return 'none';
        }
        if (!state.anchorRoute)
            state.anchorRoute = anchor;
        const cycle = buildCycle(anchor, config.fallbackModels);
        const currentIndex = cycle.findIndex((route) => sameRoute(route, current));
        const indexes = [];
        if (config.infiniteAttempts) {
            if (cycle.length > 1) {
                const start = currentIndex >= 0 ? currentIndex : -1;
                for (let step = 1; step <= cycle.length; step++) {
                    const index = ((start + step) % cycle.length + cycle.length) % cycle.length;
                    if (!sameRoute(cycle[index], current))
                        indexes.push(index);
                }
            }
        }
        else {
            const start = currentIndex >= 0 ? currentIndex : -1;
            for (let index = start + 1; index < cycle.length; index++) {
                if (!sameRoute(cycle[index], current))
                    indexes.push(index);
            }
        }
        if (indexes.length === 0) {
            if (!config.infiniteAttempts && current !== undefined) {
                state.stopped = true;
                return 'stopped';
            }
            state.streak = 0;
            return 'none';
        }
        const llm = llmService();
        let attempted = 0;
        for (const index of indexes) {
            if (!stillWanted(agent, state, token, signal))
                return 'none';
            const candidate = cycle[index];
            attempted += 1;
            if (!llm) {
                warn(`LLM service unavailable; cannot switch to fallback model ${routeLabel(candidate)}`);
                continue;
            }
            let resolved;
            try {
                resolved = await llm.resolveCallConfig({ ...candidate }, signal);
            }
            catch (error) {
                warn(`skipping unavailable fallback model ${routeLabel(candidate)}`, error);
                continue;
            }
            if (!stillWanted(agent, state, token, signal))
                return 'none';
            const selection = normalizeRoute(resolved) ?? candidate;
            const applied = await applyRouteSelection(agent, state, selection, token.isChild);
            if (!applied) {
                warn(`could not apply fallback model ${routeLabel(candidate)}`);
                continue;
            }
            state.anchorRoute = anchor;
            state.currentIndex = index;
            state.streak = 0;
            state.lastFailureAt = null;
            state.routeKey = routeKeyOf(selection) ?? null;
            state.stopped = false;
            return 'switched';
        }
        if (attempted > 0) {
            warn('no fallback model could be applied; continuing on the current route');
            state.streak = 0;
            return 'none';
        }
        if (!config.infiniteAttempts) {
            state.stopped = true;
            return 'stopped';
        }
        state.streak = 0;
        return 'none';
    };
    /**
     * Validate a pending revive and, if still wanted, switch route when the
     * streak reached the threshold, then arm the goal and continue. A revival
     * scheduled by `max-tokens` is not a failure: it never switches routes and
     * simply continues on the current model (unless a real error superseded it).
     */
    const reviveNow = async (agent, state, token, signal) => {
        if (state.pending !== token)
            return;
        if (signal?.aborted || disposed || token.epoch !== state.epoch) {
            if (state.pending === token)
                state.pending = undefined;
            return;
        }
        if (!effectiveEnabled(agent, token.isChild ? token.root : undefined)) {
            if (state.pending === token)
                state.pending = undefined;
            return;
        }
        const config = cfg();
        if (token.trigger === 'max-tokens' && !config.reviveOnMaxTokens) {
            if (state.pending === token)
                state.pending = undefined;
            return;
        }
        const maxTokensOnly = token.trigger === 'max-tokens' && state.streak === 0 && !state.stopped;
        if (!maxTokensOnly && state.stopped) {
            if (state.pending === token)
                state.pending = undefined;
            return;
        }
        if (hasQueuedInput(agent)) {
            if (state.pending === token)
                state.pending = undefined;
            return;
        }
        if (!isLiveAgent(agent)) {
            if (state.pending === token)
                state.pending = undefined;
            return;
        }
        if (!maxTokensOnly && state.streak >= config.failureThreshold) {
            let outcome;
            try {
                outcome = await maybeSwitchRoute(agent, state, token, signal);
            }
            catch (error) {
                warn('could not switch to a fallback model', error);
                outcome = 'none';
            }
            if (state.pending !== token)
                return;
            if (outcome === 'stopped' || state.stopped) {
                state.pending = undefined;
                return;
            }
            if (signal?.aborted || disposed || token.epoch !== state.epoch
                || !effectiveEnabled(agent, token.isChild ? token.root : undefined)
                || hasQueuedInput(agent) || !isLiveAgent(agent)) {
                if (state.pending === token)
                    state.pending = undefined;
                return;
            }
        }
        state.pending = undefined;
        rearmGoal(agent);
        sendContinue(agent, state);
    };
    const revive = async (agent, state, token) => {
        token.timer = undefined;
        if (state.pending !== token)
            return;
        try {
            await agent.whenIdle();
        }
        catch (error) {
            if (state.pending === token)
                state.pending = undefined;
            warn('whenIdle failed while waiting to revive', error);
            return;
        }
        try {
            await reviveNow(agent, state, token);
        }
        catch (error) {
            if (state.pending === token)
                state.pending = undefined;
            warn('auto-resume failed', error);
        }
    };
    /**
     * Subagent path: this runs inside the maintenance slot claimed at the
     * child's idle transition. Waiting here keeps the manager from settling
     * and disposing the failed child before the fixed delay has elapsed.
     */
    const holdAndRevive = async (agent, state, token, signal) => {
        let aborted = signal.aborted;
        const onAbort = () => {
            aborted = true;
            const cancelWait = token.cancelWait;
            token.cancelWait = undefined;
            cancelWait?.();
        };
        signal.addEventListener('abort', onAbort, { once: true });
        try {
            await new Promise((resolve) => {
                let settled = false;
                const finish = () => {
                    if (settled)
                        return;
                    settled = true;
                    if (token.timer !== undefined) {
                        clearTimeout(token.timer);
                        token.timer = undefined;
                    }
                    token.cancelWait = undefined;
                    resolve();
                };
                token.timer = setTimeout(finish, cfg().delayMs);
                token.cancelWait = finish;
                if (aborted)
                    finish();
            });
        }
        finally {
            signal.removeEventListener('abort', onAbort);
        }
        if (aborted || signal.aborted) {
            if (state.pending === token)
                state.pending = undefined;
            return;
        }
        try {
            await reviveNow(agent, state, token, signal);
        }
        catch (error) {
            if (state.pending === token)
                state.pending = undefined;
            warn('subagent auto-resume failed', error);
        }
    };
    const startHold = (agent, state, token) => {
        if (state.pending !== token || token.holdStarted)
            return;
        const runMaintenance = agent.runMaintenance;
        if (typeof runMaintenance !== 'function')
            return;
        token.holdStarted = true;
        try {
            const task = runMaintenance.call(agent, (signal) => holdAndRevive(agent, state, token, signal));
            void Promise.resolve(task).catch((error) => {
                warn('subagent hold failed', error);
            });
        }
        catch (error) {
            token.holdStarted = false;
            warn('could not hold the subagent for auto-resume', error);
            if (state.pending === token)
                state.pending = undefined;
        }
    };
    /**
     * Schedule a revival for a live agent. Root agents wait a fixed delay and
     * then for idleness; managed subagents must claim the maintenance slot
     * synchronously on the idle transition (before manager settlement), so the
     * hold is started as soon as the agent reports idle (or immediately if it
     * already does).
     */
    const scheduleRevive = (agent, state, trigger) => {
        const root = managedRoot(agent);
        const isChild = root !== undefined;
        const token = {
            epoch: state.epoch,
            timer: undefined,
            trigger,
            isChild,
            ...(root === undefined ? {} : { root, rootId: root.id }),
            inheritedFromRoot: isChild && !state.explicit,
        };
        state.pending = token;
        if (isChild) {
            // Normally the idle transition follows synchronously; claim there. If
            // the agent already reports idle, claim right away.
            if (agent.status === 'idle')
                startHold(agent, state, token);
            return;
        }
        token.timer = setTimeout(() => {
            void revive(agent, state, token);
        }, cfg().delayMs);
    };
    const onAgentError = (payload) => {
        const agent = payload?.agent;
        if (!isAgentLike(agent))
            return;
        const root = managedRoot(agent);
        const state = getState(agent.id);
        const config = cfg();
        const enabled = effectiveEnabled(agent, root);
        if (enabled && !state.stopped) {
            const now = Date.now();
            const windowMs = config.failureWindowMinutes * 60000;
            const current = currentRoute(agent);
            const key = routeKeyOf(current);
            if (key !== undefined) {
                if (state.routeKey !== null && state.routeKey !== key) {
                    // The route changed without an observed selection event; treat it as
                    // a fresh route for streak purposes.
                    state.streak = 0;
                    state.stopped = false;
                }
                state.routeKey = key;
            }
            if (state.streak === 0 || state.lastFailureAt === null
                || (windowMs > 0 && now - state.lastFailureAt > windowMs)) {
                state.streak = 1;
            }
            else {
                state.streak += 1;
            }
            state.lastFailureAt = now;
        }
        if (state.pending !== undefined)
            return;
        if (!enabled || state.stopped)
            return;
        // Queued work will wake the agent on its own; if that work fails, a new
        // error event decides again.
        if (hasQueuedInput(agent))
            return;
        scheduleRevive(agent, state, 'error');
    };
    const onAgentStatus = (payload) => {
        if (payload?.status !== 'idle')
            return;
        const agent = payload?.agent;
        if (!isAgentLike(agent))
            return;
        const state = states.get(agent.id);
        const token = state?.pending;
        if (!state || !token || !token.isChild || token.holdStarted)
            return;
        startHold(agent, state, token);
    };
    const onInboxInserted = (payload) => {
        const agent = payload?.agent;
        const message = payload?.message;
        if (!agent || typeof agent.id !== 'string')
            return;
        if (!message || typeof message.id !== 'string')
            return;
        const state = states.get(agent.id);
        if (!state)
            return;
        if (state.ownIds.has(message.id)) {
            state.ownIds.delete(message.id);
            return;
        }
        // Any foreign message (a human follow-up or another producer) means the
        // chat is already being driven; cancel a pending revive. The failure
        // streak is intentionally NOT reset here.
        state.epoch += 1;
        cancelPending(state);
    };
    const onAgentDisposed = (payload) => {
        const agent = payload?.agent;
        if (!agent || typeof agent.id !== 'string')
            return;
        const state = states.get(agent.id);
        if (!state)
            return;
        state.epoch += 1;
        cancelPending(state);
        state.ownIds.clear();
        // The agent is gone for good: drop its in-process state so a long-lived
        // host does not accumulate one entry per finished chat. An explicit
        // toggle remains durable in storage.
        states.delete(agent.id);
    };
    const onSessionEvent = (session, event) => {
        const id = session?.id;
        if (typeof id !== 'string' || !event || typeof event.type !== 'string')
            return;
        if (event.type === 'turn/end') {
            const kind = event.data?.reason?.kind;
            let state = states.get(id);
            if (kind === 'completed' || kind === 'max-tokens') {
                if (state) {
                    state.streak = 0;
                    state.lastFailureAt = null;
                    state.stopped = false;
                }
            }
            if (kind === 'max-tokens') {
                // A reply cut off by the output token limit ends the turn normally:
                // there is no agent/error. Treat it as a second revival trigger, but
                // never as a failure (no streak, no route switch).
                if (!cfg().reviveOnMaxTokens)
                    return;
                if (state?.pending !== undefined)
                    return;
                const agent = liveAgentById(id);
                if (!agent)
                    return;
                // The session may not have a state yet (no error and no command so
                // far): create it so the default toggle and saved explicit choice
                // still apply to a plain max-tokens cut-off.
                state = state ?? getState(id);
                if (state.pending !== undefined)
                    return;
                const root = managedRoot(agent);
                if (!effectiveEnabled(agent, root))
                    return;
                if (hasQueuedInput(agent))
                    return;
                scheduleRevive(agent, state, 'max-tokens');
            }
            return;
        }
        const state = states.get(id);
        if (!state)
            return;
        if (event.type === 'model/selection') {
            if (state.applyingSelection > 0)
                return;
            const route = normalizeRoute(event.data);
            state.streak = 0;
            state.lastFailureAt = null;
            state.stopped = false;
            state.anchorRoute = route ?? null;
            state.currentIndex = 0;
            if (route)
                state.routeKey = routeKeyOf(route) ?? state.routeKey;
        }
    };
    const statusText = (agent) => {
        const config = cfg();
        const state = getState(agent.id);
        const enabled = effectiveEnabled(agent);
        const source = state.explicit ? (persisted.has(agent.id) ? 'explicit, saved' : 'explicit') : 'default';
        let text = `autoresume: ${enabled ? 'ON' : 'OFF'} (${source})`;
        if (!enabled)
            return text;
        const current = currentRoute(agent);
        const label = routeLabel(current);
        if (state.stopped) {
            return `${text} · stopped: chain exhausted after ${config.failureThreshold} failures on ${label}`;
        }
        text += ` · model ${label} · failures ${state.streak}/${config.failureThreshold} (window ${config.failureWindowMinutes}m)`;
        const next = nextFallbackPreview(state, current, config);
        if (next)
            text += ` · next fallback ${routeLabel(next)}`;
        return text;
    };
    const handleCommand = async (invocation) => {
        const agent = invocation?.agent;
        if (!isAgentLike(agent)) {
            return { kind: 'error', text: 'autoresume: no active chat for this command' };
        }
        await ready;
        const arg = String(invocation.rawInput ?? '').trim().toLowerCase();
        const state = getState(agent.id);
        if (arg === 'on') {
            const wasEnabled = effectiveEnabled(agent);
            const current = currentRoute(agent);
            state.enabled = true;
            state.explicit = true;
            state.streak = 0;
            state.lastFailureAt = null;
            state.stopped = false;
            state.anchorRoute = current ?? null;
            state.currentIndex = 0;
            if (current)
                state.routeKey = routeKeyOf(current) ?? state.routeKey;
            if (!wasEnabled) {
                state.epoch += 1;
                cancelPending(state);
            }
            await persistToggle(agent.id, true);
            return { kind: 'success', text: `autoresume: ON (${persisted.has(agent.id) ? 'explicit, saved' : 'explicit'})` };
        }
        if (arg === 'off') {
            const wasEnabled = effectiveEnabled(agent);
            state.enabled = false;
            state.explicit = true;
            state.streak = 0;
            state.lastFailureAt = null;
            state.stopped = false;
            state.anchorRoute = null;
            state.currentIndex = 0;
            state.epoch += 1;
            cancelPending(state);
            // Switching a tree root OFF also cancels revives that its managed
            // children only inherited from it (explicit child toggles are kept).
            if (wasEnabled) {
                for (const [id, other] of states) {
                    if (id === agent.id || other.explicit)
                        continue;
                    if (other.pending?.rootId === agent.id) {
                        other.epoch += 1;
                        cancelPending(other);
                    }
                }
            }
            await persistToggle(agent.id, false);
            return { kind: 'success', text: `autoresume: OFF (${persisted.has(agent.id) ? 'explicit, saved' : 'explicit'})` };
        }
        if (arg === '' || arg === 'status') {
            return { kind: 'success', text: statusText(agent) };
        }
        return { kind: 'error', text: 'Usage: /autoresume on|off|status' };
    };
    const whenReady = (task) => {
        if (readyDone) {
            task();
        }
        else {
            queuedEvents.push(task);
        }
    };
    const initStorage = async () => {
        try {
            const facility = typeof ctx.get === 'function'
                ? ctx.get('storageDomain')
                : undefined;
            if (!facility || typeof facility.open !== 'function')
                return;
            const opened = await facility.open({
                name: STORAGE_DOMAIN,
                version: 1,
                tables: { [STORAGE_TABLE]: { valueSchema: toggleValueSchema } },
            });
            if (disposed) {
                try {
                    await opened.close();
                }
                catch { /* ignore */ }
                return;
            }
            domain = opened;
            const openedTable = opened.table(STORAGE_TABLE);
            for (const [key, value] of openedTable.entries()) {
                try {
                    persisted.set(key, toggleValueSchema.parse(value));
                }
                catch (error) {
                    warn('ignoring an invalid stored autoresume toggle record', error);
                }
            }
            table = openedTable;
            for (const [id, state] of states) {
                const saved = persisted.get(id);
                if (saved && !state.explicit) {
                    state.enabled = saved.enabled;
                    state.explicit = true;
                }
            }
        }
        catch (error) {
            warn('could not open toggle storage; explicit toggles are not durable and defaults stay live', error);
        }
    };
    const flushQueued = () => {
        while (queuedEvents.length > 0) {
            const task = queuedEvents.shift();
            if (!task)
                continue;
            try {
                task();
            }
            catch (error) {
                warn('queued event processing failed', error);
            }
        }
    };
    let hasStorageFacility = false;
    try {
        const facility = typeof ctx.get === 'function' ? ctx.get('storageDomain') : undefined;
        hasStorageFacility = !!facility && typeof facility.open === 'function';
    }
    catch {
        hasStorageFacility = false;
    }
    if (hasStorageFacility) {
        ready = initStorage().finally(() => {
            readyDone = true;
            flushQueued();
        });
    }
    else {
        ready = Promise.resolve();
        readyDone = true;
    }
    warnIfWindowTooShort(cfg());
    let lastDefaultEnabled = cfg().defaultEnabled;
    let lastReviveOnMaxTokens = cfg().reviveOnMaxTokens;
    ctx.on('internal/update', (nextConfig, next) => {
        try {
            if (nextConfig !== undefined)
                configRef = nextConfig;
            const config = cfg();
            warnIfWindowTooShort(config);
            if (lastDefaultEnabled !== config.defaultEnabled) {
                lastDefaultEnabled = config.defaultEnabled;
                for (const state of states.values()) {
                    if (state.explicit)
                        continue;
                    state.enabled = config.defaultEnabled;
                    if (!config.defaultEnabled) {
                        state.epoch += 1;
                        cancelPending(state);
                    }
                }
            }
            if (lastReviveOnMaxTokens !== config.reviveOnMaxTokens) {
                lastReviveOnMaxTokens = config.reviveOnMaxTokens;
                if (!config.reviveOnMaxTokens) {
                    for (const state of states.values()) {
                        if (state.pending?.trigger === 'max-tokens') {
                            state.epoch += 1;
                            cancelPending(state);
                        }
                    }
                }
            }
        }
        catch (error) {
            warn('configuration update handling failed', error);
        }
        return typeof next === 'function' ? next() : undefined;
    });
    ctx.on('agent/error', (payload) => whenReady(() => onAgentError(payload)));
    ctx.on('agent/status', (payload) => whenReady(() => onAgentStatus(payload)));
    ctx.on('agent/inbox/inserted', (payload) => whenReady(() => onInboxInserted(payload)));
    ctx.on('agent/disposed', (payload) => whenReady(() => onAgentDisposed(payload)));
    ctx.on('session/event', (session, event) => whenReady(() => onSessionEvent(session, event)));
    ctx.commands.register({
        name: 'autoresume',
        description: 'Automatically continue this chat after a failed turn',
        input: { hint: 'on|off|status' },
        handler: handleCommand,
    });
    if (typeof ctx.effect === 'function') {
        ctx.effect(() => () => {
            disposed = true;
            for (const state of states.values()) {
                state.epoch += 1;
                cancelPending(state);
                state.ownIds.clear();
            }
            states.clear();
            queuedEvents.length = 0;
            const opened = domain;
            domain = undefined;
            table = undefined;
            if (opened) {
                void Promise.resolve(opened.close()).catch((error) => warn('could not close toggle storage', error));
            }
        });
    }
}
