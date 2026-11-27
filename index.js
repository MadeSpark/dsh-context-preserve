/**
 * dsh-context-preserve — Host half (v1.0.0).
 *
 * Harness 把「用户提交的指令」先写进 inbox（'agent/inbox/spliced'），
 * 只有在真正执行到 step 时才把消息落成 surface 事件（'user/message'）：
 *
 *   agent-loop: preStep() -> inbox.claim()   写一次 splice，消息离开 inbox
 *               step()    -> prepareRequest() 可能直接抛错（模型切换压缩失败、鉴权、路由）
 *                         -> session.append('user/message', ...)
 *
 * 于是任何在 prepareRequest() 之前或之中的失败（以及 system-prompt 组装、
 * pre-step 监听器、LLM 首帧报错）都会让那条指令只存在于 inbox 的一次 splice 里，
 * 既不在模型历史里，也不在会话界面上——用户写的长文就此蒸发。
 *
 * 本插件守住的不变式：
 *
 *   被 claim()（splice 不带 outcome 字段）取走的每一条 user 消息，
 *   要么最终成为 'user/message' surface 事件，要么在回合结束时由本插件补写回去。
 *
 * 做法：
 *   1. 监听 'session/created' / 'session/event'，按官方 inbox 投影语义
 *      （dsh-agent-loop 的 inboxProjectionDefinition）重放 splice，得到
 *      「已离开 inbox、但还没 surface」的消息集合。
 *   2. 'turn/end' 落盘后（下一个微任务）把这些消息以标准 'user/message'
 *      + surfaceOp: 'append' 写回会话，并 flush 持久化。
 *   3. 冷启动时重放整段历史，把此前已经丢失的指令（DSH 崩溃、断电、
 *      旧版本遗留）一并补回。
 *
 * 三条硬约束：
 *   - 绝不 append 插件自定义事件类型：未知类型会让未装插件的 Harness
 *     拒绝整个历史。这里只用官方已知类型 'user/message'。
 *   - 用户主动取消的队列项（splice 带 outcome: 'canceled'）永不复活。
 *   - 任何钩子内的异常都必须自吞：插件不能让会话或回合失败。
 *
 * @module @local/dsh-context-preserve
 */

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

/** Display/registration name of this plugin. */
export const name = 'dsh-context-preserve'

/** Host services the repair path needs. */
export const inject = ['sessions']

/** Diagnostics route for the browser/CLI. */
export const STATUS_ROUTE = '/api/dsh-context-preserve.status'

/** Persisted user-facing switches. */
const DEFAULTS = { enabled: true, recoverOnLoad: true }

/** Live, mutable copy of the settings file. */
const config = { ...DEFAULTS }

/** sessionId -> counters, for diagnostics only. */
const stats = new Map()

/** sessionId + messageId -> failed append attempts. */
const attempts = new Map()

/** Where the switches survive a restart. */
export function settingsPath() {
  return process.env.DSH_CONTEXT_PRESERVE_SETTINGS || path.join(os.homedir(), '.dsh', 'dsh-context-preserve.settings.json')
}

/** Read the settings file; a missing or broken file means defaults. */
export function loadSettings(file = settingsPath()) {
  try {
    const raw = JSON.parse(fs.readFileSync(file, 'utf8'))
    for (const key of Object.keys(DEFAULTS)) {
      if (typeof raw === 'object' && raw !== null && typeof raw[key] === 'boolean') config[key] = raw[key]
    }
  } catch {
    Object.assign(config, DEFAULTS)
  }
  return { ...config }
}

/** Persist the current settings. */
export function saveSettings(file = settingsPath()) {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, JSON.stringify({ ...config }, null, 2) + '\n', 'utf8')
}

// ---------------------------------------------------------------- state fold

/** Fresh per-session replay state. */
export function createState() {
  return {
    /** Rebuilt inbox, exactly like the official inbox projection. */
    inbox: { 'next-turn': [], 'next-step': [] },
    /** Turn number the log is currently inside (0 = between turns). */
    turn: 0,
    /** Non-zero while a 'turn/start' has no matching 'turn/end'. */
    openTurn: 0,
    /** messageId -> { id, message, turn, seq }: claimed, not yet surfaced. */
    inFlight: new Map(),
    /** messageId seen as a 'user/message' surface event. */
    surfaced: new Set(),
    /** messageId this plugin already wrote back. */
    repaired: new Set(),
    /** Highest sequence number folded so far. */
    seq: -1,
    /** A repair pass is queued. */
    scheduled: false,
  }
}

/** Read a message id out of an inbox entry or a 'user/message' payload. */
export function messageIdOf(value) {
  if (typeof value === 'object' && value !== null && typeof value.id === 'string' && value.id.length > 0) return value.id
  return undefined
}

/** Clamp a splice index into the current inbox list. */
function spliceStart(list, start) {
  const offset = Number.isFinite(start) ? Math.trunc(start) : 0
  return offset < 0 ? Math.max(list.length + offset, 0) : Math.min(offset, list.length)
}

/** Clamp a splice length into the current inbox list. */
function spliceCount(list, start, count) {
  const offset = Number.isFinite(count) ? Math.trunc(count) : 0
  return Math.min(Math.max(offset, 0), list.length - start)
}

/**
 * Fold one durable event into the replay state.
 *
 * The splice branch mirrors inboxProjectionDefinition.apply() from
 * @deepseek-ai/dsh-agent-loop: same targets, same clamp rules. The only extra
 * knowledge is outcome, which ReactLoopInbox.mutate() sets to "canceled" for
 * user/stale removals and leaves out for step claims.
 *
 * @param {object} state replay state from createState().
 * @param {object} event one accepted session event.
 */
export function applyEvent(state, event) {
  const type = event === null || event === undefined ? undefined : event.type
  const data = event === null || event === undefined ? undefined : event.data
  if (type === 'turn/start') {
    const turn = data === null || data === undefined ? undefined : data.turn
    if (Number.isSafeInteger(turn)) {
      state.turn = turn
      state.openTurn = turn
    }
  } else if (type === 'turn/end') {
    const turn = data === null || data === undefined ? undefined : data.turn
    if (Number.isSafeInteger(turn)) {
      state.turn = turn
      if (state.openTurn === turn) state.openTurn = 0
    }
  } else if (type === 'user/message') {
    const id = messageIdOf(data)
    if (id !== undefined) {
      state.surfaced.add(id)
      state.inFlight.delete(id)
    }
  } else if (type === 'agent/inbox/spliced') {
    applySplice(state, data, event)
  }
  if (Number.isSafeInteger(event === null || event === undefined ? undefined : event.seq)) state.seq = event.seq
  return state
}

/** Fold one 'agent/inbox/spliced' payload. */
function applySplice(state, data, event) {
  const target = data === null || data === undefined ? undefined : data.target
  const list = state.inbox[target]
  if (!Array.isArray(list)) return
  const start = spliceStart(list, data === null || data === undefined ? undefined : data.start)
  const removedCount = data === null || data === undefined ? 0 : data.removedCount
  const count = spliceCount(list, start, removedCount === undefined ? 0 : removedCount)
  const inserted = data !== null && data !== undefined && Array.isArray(data.inserted) ? data.inserted : []
  const removed = list.splice(start, count, ...inserted)
  if (removed.length === 0) return
  if (data !== null && data !== undefined && data.outcome === 'canceled') {
    // The user deleted or replaced queued input, or DSH cleared it on purpose.
    for (const message of removed) {
      const id = messageIdOf(message)
      if (id !== undefined) state.inFlight.delete(id)
    }
    return
  }
  const seq = Number.isSafeInteger(event === null || event === undefined ? undefined : event.seq) ? event.seq : state.seq + 1
  for (const message of removed) {
    const id = messageIdOf(message)
    if (id === undefined) continue
    if (state.surfaced.has(id)) continue
    state.inFlight.set(id, { id, message, turn: state.turn, seq })
  }
}

/**
 * Claimed messages that are neither on the surface nor written back yet.
 *
 * Every entry is a submitted instruction the user can no longer see: the inbox
 * projection has dropped it and no 'user/message' survived.
 *
 * @param {object} state replay state.
 * @returns {Array<{ id: string, message: object, turn: number, seq: number }>}
 */
export function strandedMessages(state) {
  const stranded = []
  for (const entry of state.inFlight.values()) {
    if (state.surfaced.has(entry.id)) continue
    if (state.repaired.has(entry.id)) continue
    stranded.push(entry)
  }
  return stranded.sort((a, b) => a.seq - b.seq)
}

// ------------------------------------------------------------------ plugin

/** Look a service up without requiring it at load time. */
function service(ctx, serviceName) {
  try {
    const viaGet = typeof ctx.get === 'function' ? ctx.get(serviceName) : undefined
    return viaGet === undefined ? ctx[serviceName] : viaGet
  } catch {
    return undefined
  }
}

/** Log without ever letting logging break a session. */
function warn(ctx, message) {
  try {
    if (typeof ctx.logger !== 'undefined' && ctx.logger !== null && typeof ctx.logger.warn === 'function') ctx.logger.warn(message)
  } catch {
    /* Logging cannot affect durability. */
  }
}

/** Queue work after the current append finishes (append is not reentrant). */
function defer(task) {
  if (typeof queueMicrotask === 'function') queueMicrotask(task)
  else setTimeout(task, 0)
}

/** A session that still accepts appends and can be replayed. */
function usable(session) {
  return typeof session === 'object' && session !== null && typeof session.append === 'function'
}

/** Per-session repair bookkeeping. */
export function createRepairer(ctx) {
  const states = new WeakMap()

  function stateOf(session) {
    let state = states.get(session)
    if (state === undefined) {
      state = createState()
      states.set(session, state)
    }
    return state
  }

  function counters(session) {
    const id = typeof session.id === 'string' ? session.id : 'unknown'
    let entry = stats.get(id)
    if (entry === undefined) {
      entry = { scanned: 0, recovered: 0, lastTurn: 0, lastAt: 0 }
      stats.set(id, entry)
    }
    return entry
  }

  /** Fold one live event and, at a turn boundary, schedule the repair. */
  function observe(session, event, phase) {
    if (!config.enabled) return
    if (!usable(session)) return
    // Restored history never re-enters as 'session/event'; if it ever does, the
    // 'session/created' snapshot already folded it.
    if (Number.isSafeInteger(session.firstLiveSeq) && Number.isSafeInteger(event?.seq) && event.seq < session.firstLiveSeq) return
    const state = stateOf(session)
    try {
      applyEvent(state, event)
    } catch {
      // A malformed event must never poison the session.
      return
    }
    if (event !== null && event !== undefined && event.type === 'turn/end') {
      counters(session).lastTurn = Number.isSafeInteger(event.data === null || event.data === undefined ? undefined : event.data.turn) ? event.data.turn : 0
      schedule(session, state, phase)
    }
  }

  /** Schedule a repair pass if anything is actually stranded. */
  function schedule(session, state, phase) {
    if (state.scheduled) return
    if (strandedMessages(state).length === 0) return
    state.scheduled = true
    defer(function () {
      state.scheduled = false
      flush(session, state, phase)
    })
  }

  /** Write every stranded message back as a standard surface event. */
  function flush(session, state, phase) {
    if (!config.enabled) return
    if (!usable(session)) return
    const pending = strandedMessages(state)
    if (pending.length === 0) return
    const counter = counters(session)
    let wrote = 0
    for (const item of pending) {
      const key = session.id + '\u0000' + item.id
      const count = (attempts.get(key) === undefined ? 0 : attempts.get(key)) + 1
      attempts.set(key, count)
      try {
        session.append('user/message', item.message, { surfaceOp: 'append' })
        state.repaired.add(item.id)
        state.inFlight.delete(item.id)
        state.surfaced.add(item.id)
        wrote += 1
        warn(ctx, '[dsh-context-preserve] 已补写被吞掉的指令：session ' + session.id + '，第 ' + item.turn + ' 回合（' + phase + '）')
      } catch (error) {
        // Keep it tracked: the next turn boundary or the next load retries.
        if (count >= 5) warn(ctx, '[dsh-context-preserve] 补写失败，本次会话不再重试：' + String(error))
      }
    }
    counter.recovered += wrote
    counter.lastAt = Date.now()
    if (wrote === 0) return
    try {
      const sessions = service(ctx, 'sessions')
      const flushing = sessions !== null && sessions !== undefined && typeof sessions.flush === 'function' ? sessions.flush(session) : undefined
      if (flushing !== null && flushing !== undefined && typeof flushing.catch === 'function') flushing.catch(function () {})
    } catch {
      // The persistence backend keeps its own retry schedule.
    }
  }

  return {
    stateOf,
    /** Read-only fold used by 'session/created'; never appends synchronously. */
    replay(session) {
      const state = createState()
      states.set(session, state)
      let events = []
      try {
        if (typeof session.snapshotEvents === 'function') events = session.snapshotEvents()
      } catch {
        return state
      }
      if (!Array.isArray(events)) return state
      for (const event of events) {
        try {
          applyEvent(state, event)
        } catch {
          /* Skip the odd event rather than the whole history. */
        }
      }
      counters(session).scanned = events.length
      if (config.recoverOnLoad) schedule(session, state, 'load')
      return state
    },
    observe,
    flush,
    states,
  }
}

/**
 * Register the session listeners.
 * @param {object} ctx host plugin context.
 */
export function apply(ctx) {
  loadSettings()
  const repairer = createRepairer(ctx)

  // { global: true } is required: the SessionStore emits on its own fiber, so a
  // fiber-local listener would never observe sessions it does not own.
  ctx.on('session/created', function (session) {
    try {
      repairer.replay(session)
    } catch (error) {
      warn(ctx, '[dsh-context-preserve] 会话历史重放失败：' + String(error))
    }
  }, { global: true })

  ctx.on('session/event', function (session, event) {
    try {
      const phase = event !== null && event !== undefined && event.type === 'turn/end' ? 'turn' : 'event'
      repairer.observe(session, event, phase)
    } catch (error) {
      warn(ctx, '[dsh-context-preserve] 事件处理失败：' + String(error))
    }
  }, { global: true })

  try {
    const connection = service(ctx, 'connection')
    const fetch = connection === null || connection === undefined ? undefined : connection.fetch
    if (fetch !== null && fetch !== undefined && typeof fetch.register === 'function') {
      fetch.register({
        path: STATUS_ROUTE,
        methods: ['GET'],
        fetch: async function () {
          const sessions = []
          for (const [sessionId, value] of stats) sessions.push({ sessionId, ...value })
          return Response.json({ ok: true, value: { config: { ...config }, sessions } }, { headers: { 'cache-control': 'no-store' } })
        },
      })
    }
  } catch (error) {
    warn(ctx, '[dsh-context-preserve] 状态路由未注册：' + String(error))
  }
}

/** Test-only reset of module state. */
export function __resetForTests() {
  stats.clear()
  attempts.clear()
  Object.assign(config, DEFAULTS)
}
