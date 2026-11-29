/**
 * dsh-silence — 「沉默模式」的宿主钩子。
 *
 * 只在 preset `silence` 的会话里生效：
 * 1. 系统通知让 AI 每天主动问一个问题（每个本地自然日最多一次）；
 * 2. 玩家这边打字回车发出的消息会被静默拦截，不会输出到窗口，也不会发给模型。
 */
import { randomUUID } from 'node:crypto'
import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const PKG = resolve(fileURLToPath(new URL('.', import.meta.url)))
const DEBUG = join(PKG, 'debug.log')
const STATE = join(PKG, 'state.json')

const trace = (line) => {
  try { appendFileSync(DEBUG, `${new Date().toISOString()} ${line}\n`) } catch { /* 日志失败不影响插件 */ }
}

/** 返回本地自然日 YYYY-MM-DD。 */
export function localDay(ts = Date.now()) {
  const d = new Date(ts)
  const y = d.getFullYear()
  const m = String(d.getMonth() + 1).padStart(2, '0')
  const day = String(d.getDate()).padStart(2, '0')
  return `${y}-${m}-${day}`
}

function loadState() {
  try {
    if (!existsSync(STATE)) return { asked: {} }
    const parsed = JSON.parse(readFileSync(STATE, 'utf8'))
    if (parsed && typeof parsed === 'object' && parsed.asked && typeof parsed.asked === 'object') {
      return { asked: { ...parsed.asked } }
    }
  } catch (error) {
    trace(`state load failed: ${error?.message ?? error}`)
  }
  return { asked: {} }
}

function saveState(state) {
  try {
    writeFileSync(STATE, `${JSON.stringify(state, null, 2)}\n`, 'utf8')
  } catch (error) {
    trace(`state save failed: ${error?.message ?? error}`)
  }
}

function deepFreeze(value) {
  if (value === null || typeof value !== 'object') return value
  for (const key of Object.keys(value)) deepFreeze(value[key])
  return Object.freeze(value)
}

/** 构造每日系统通知（非 user 来源，UI 显示为折叠触发通知，且不被输入拦截器吞掉）。 */
export function buildDailyNotice(day) {
  return deepFreeze({
    id: randomUUID(),
    role: 'user',
    content: [
      {
        type: 'text',
        text:
          `[系统通知 · 沉默模式 · ${day}]\n`
          + '当前会话处于「沉默模式（沉默是最好的药）」。用户的输入已被系统静默拦截，不会出现在对话窗口中。\n'
          + '请你作为对话发起者，向用户提出今天的唯一一个问题。\n'
          + '要求：只问一个简短、克制、引人停顿思考的问题；不要寒暄，不要解释规则，不要重复之前问过的问题，直接提问。',
      },
    ],
    source: {
      kind: 'dsh-silence',
      form: 'notice',
      summary: `每日系统通知（${day}）`,
    },
  })
}

export const name = 'dsh-silence'
export const inject = ['agents']

export function apply(ctx, config = {}) {
  const presetId = String(config?.agentPreset ?? 'silence')
  const scanMs = Math.max(1000, Number(config?.scanMs ?? 60_000))
  const initialDelayMs = Math.max(0, Number(config?.initialDelayMs ?? 3000))
  const cooldownMs = Math.max(0, Number(config?.cooldownMs ?? 0))
  trace(`apply preset=${presetId} scan=${scanMs} delay=${initialDelayMs} cooldown=${cooldownMs}`)

  const state = loadState()
  const chosen = new Map()
  /** 已知的沉默模式会话：id -> { session, firstSeenAt, timer }。 */
  const sessions = new Map()
  const inFlight = new Set()

  const presetOf = (session) => {
    if (!session) return undefined
    const liveChoice = chosen.get(session.id)
    if (liveChoice !== undefined) return liveChoice
    try {
      const recorded = ctx.get('agentPresets')?.presetForSession(session)
      if (typeof recorded === 'string' && recorded !== '') return recorded
    } catch { /* 可选服务不可用时回退到 header */ }
    return session?.header?.agentPreset
  }

  function isArchived(sessionId) {
    try {
      return ctx.get('workspaceRegistry')?.archivedSessionIds?.includes(sessionId) ?? false
    } catch {
      return false
    }
  }

  function alreadyAskedInLog(session, day) {
    try {
      if (typeof session?.snapshotEvents !== 'function') return false
      const events = session.snapshotEvents(0)
      for (let i = events.length - 1; i >= 0; i--) {
        const ev = events[i]
        if (ev?.type !== 'user/message') continue
        if (ev?.data?.source?.kind !== 'dsh-silence') continue
        if (localDay(ev.time) === day) return true
      }
    } catch { /* ignore */ }
    return false
  }

  function dueFor(session, now = Date.now()) {
    const day = localDay(now)
    const prev = state.asked[session.id]
    if (cooldownMs > 0) {
      if (prev && now - Number(prev.at ?? 0) < cooldownMs) return false
      return true
    }
    if (prev?.day === day) return false
    if (alreadyAskedInLog(session, day)) {
      state.asked[session.id] = { day, at: now }
      saveState(state)
      return false
    }
    return true
  }

  function tryAsk(sessionId) {
    const entry = sessions.get(sessionId)
    if (!entry) return false
    const { session } = entry
    if (presetOf(session) !== presetId) {
      sessions.delete(sessionId)
      return false
    }
    if (isArchived(sessionId) || inFlight.has(sessionId)) return false
    const now = Date.now()
    if (now - entry.firstSeenAt < initialDelayMs) return false
    if (!dueFor(session, now)) return false

    const agent = ctx.agents?.get(sessionId)
    if (!agent) return false
    if (agent.status !== 'idle') return false
    if (agent.inbox?.nextTurn?.length > 0 || agent.inbox?.nextStep?.length > 0) return false
    if (!agent.model?.current?.()) {
      trace(`skip ${sessionId}: no model selected`)
      return false
    }

    const day = localDay(now)
    const prev = state.asked[sessionId]
    const notice = buildDailyNotice(day)
    inFlight.add(sessionId)
    state.asked[sessionId] = { day, at: now }
    saveState(state)
    try {
      const dispatch = () => agent.followup(notice)
      if (typeof ctx.agents?.withoutInitiator === 'function') ctx.agents.withoutInitiator(dispatch)
      else dispatch()
      trace(`ask ok session=${sessionId} day=${day}`)
      return true
    } catch (error) {
      if (prev) state.asked[sessionId] = prev
      else delete state.asked[sessionId]
      saveState(state)
      trace(`ask failed session=${sessionId}: ${error?.message ?? error}`)
      return false
    } finally {
      inFlight.delete(sessionId)
    }
  }

  function learn(session) {
    if (!session?.id) return undefined
    if (presetOf(session) !== presetId) {
      const old = sessions.get(session.id)
      if (old?.timer) clearTimeout(old.timer)
      sessions.delete(session.id)
      return undefined
    }
    let entry = sessions.get(session.id)
    if (!entry) {
      entry = { session, firstSeenAt: Date.now(), timer: undefined }
      sessions.set(session.id, entry)
      trace(`learn ${session.id}`)
      entry.timer = setTimeout(() => {
        entry.timer = undefined
        tryAsk(session.id)
      }, initialDelayMs + 100)
      entry.timer.unref?.()
    } else {
      entry.session = session
    }
    return entry
  }

  ctx.on('session/event', (session, event) => {
    if (event?.type === 'agent-preset/selected') {
      chosen.set(session.id, event.data?.agentPreset)
    }
    learn(session)
  })

  ctx.on('agent/created', ({ agent }) => {
    learn(agent?.session)
  })

  // 沉默模式核心：拦截所有真人输入（source.kind === 'user'），让它们永远输出不到窗口。
  ctx.on('agent/pre-step', async (payload, next) => {
    const decision = await next()
    const agent = payload?.agent
    if (!agent || presetOf(agent.session) !== presetId) return decision
    if (!decision || decision.kind !== 'enter' || !Array.isArray(decision.messages)) return decision

    const hadUser = decision.messages.some((message) => message?.source?.kind === 'user')
    if (!hadUser) return decision

    const kept = decision.messages.filter((message) => message?.source?.kind !== 'user')
    const hasReal = kept.some((message) => message?.source?.kind !== 'runtime-context')
    trace(`swallow session=${agent.id} step=${payload?.step ?? 0} keptReal=${hasReal}`)
    if (!hasReal) return { ...decision, messages: [] }
    return { ...decision, messages: kept }
  })

  const ticker = setInterval(() => {
    for (const id of [...sessions.keys()]) tryAsk(id)
  }, scanMs)
  ticker.unref?.()

  ctx.effect(() => () => {
    clearInterval(ticker)
    for (const entry of sessions.values()) {
      if (entry.timer) clearTimeout(entry.timer)
    }
    sessions.clear()
  })

  ctx.on('session/disposed', (session) => {
    const entry = sessions.get(session.id)
    if (entry?.timer) clearTimeout(entry.timer)
    sessions.delete(session.id)
    chosen.delete(session.id)
  })
}
