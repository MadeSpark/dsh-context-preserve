/**
 * 单测：折叠语义 + 回合结束补写 + 冷启动抢救 + 幂等。
 * 运行：node --test test/
 */

import assert from 'node:assert/strict'
import test from 'node:test'
import {
  __resetForTests,
  applyEvent,
  createRepairer,
  createState,
  strandedMessages,
} from '../index.js'

let counter = 0

/** Minimal stand-in for @deepseek-ai/dsh-session's Session. */
class FakeSession {
  constructor(id) {
    this.id = id ?? 'session-fake-' + ++counter
    this.log = []
    this.listeners = new Set()
    this.flushes = 0
  }

  get seq() {
    return this.log.length
  }

  snapshotEvents() {
    return this.log.slice()
  }

  append(type, data, options) {
    const event = { type, seq: this.log.length, data: structuredClone(data), options }
    this.log.push(event)
    for (const listener of this.listeners) listener(event)
    return event
  }

  /** Simulate the loop replaying a previously persisted log. */
  static fromLog(id, events) {
    const session = new FakeSession(id)
    session.log = events.map(function (event, index) {
      return { type: event.type, seq: index, data: event.data, options: event.options }
    })
    return session
  }
}

function attach(repairer, session) {
  const seen = []
  session.listeners.add(function (event) {
    seen.push(event)
    repairer.observe(session, event, event.type === 'turn/end' ? 'turn' : 'event')
  })
  return seen
}

function fakeCtx() {
  const warnings = []
  const ctx = {
    warnings,
    logger: { warn: function (message) { warnings.push(message) } },
    handlers: {},
    on: function (type, handler) { ctx.handlers[type] = handler },
    sessions: { flush: function () { return Promise.resolve() } },
  }
  return ctx
}

/** The real shape of one user prompt as the loop stores it in the inbox. */
function prompt(text, rpcId) {
  return { content: [{ type: 'text', text }], source: { kind: 'user', rpcId, clientTimeZone: 'Asia/Shanghai' }, role: 'user', id: 'msg-' + rpcId }
}

function insert(target, message, seq, start = 0) {
  return { type: 'agent/inbox/spliced', seq, data: { target, start, inserted: [message] } }
}

function claim(target, seq) {
  return { type: 'agent/inbox/spliced', seq, data: { target, start: 0, removedCount: 1, inserted: [] } }
}

function cancel(target, seq) {
  return { type: 'agent/inbox/spliced', seq, data: { target, start: 0, removedCount: 1, inserted: [], outcome: 'canceled' } }
}

/** The exact event shape of session-54cd8d87 turn 7 (MODEL_SWITCH_COMPACTION_FAILED). */
const turnSeven = [
  insert('next-turn', prompt('先做一个控制台，只能上传拓竹模型', 'rpc-7'), 1253),
  { type: 'turn/start', seq: 1254, data: { turn: 7 } },
  claim('next-turn', 1255),
  { type: 'turn/end', seq: 1264, data: { turn: 7, reason: { kind: 'error', error: { code: 'MODEL_SWITCH_COMPACTION_FAILED', message: 'context compaction failed' } } } },
]

function tick() {
  return new Promise(function (resolve) { setTimeout(resolve, 0) })
}

test.beforeEach(function () { __resetForTests() })

test('被回合取走但没落成 user/message 的指令会被判定为丢失', function () {
  const state = createState()
  for (const event of turnSeven) applyEvent(state, event)
  const stranded = strandedMessages(state)
  assert.equal(stranded.length, 1)
  assert.equal(stranded[0].turn, 7)
  assert.equal(stranded[0].id, 'msg-rpc-7')
  assert.equal(stranded[0].seq, 1255)
})

test('已经 surface 的指令不算丢失', function () {
  const state = createState()
  for (const event of turnSeven.slice(0, 3)) applyEvent(state, event)
  applyEvent(state, { type: 'user/message', seq: 1256, data: prompt('先做一个控制台', 'rpc-7') })
  applyEvent(state, turnSeven[3])
  assert.deepEqual(strandedMessages(state), [])
})

test('用户主动取消的队列项永不复活', function () {
  const state = createState()
  applyEvent(state, insert('next-turn', prompt('算了', 'rpc-c'), 1))
  applyEvent(state, { type: 'turn/start', seq: 2, data: { turn: 1 } })
  applyEvent(state, cancel('next-turn', 3))
  applyEvent(state, { type: 'turn/end', seq: 4, data: { turn: 1, reason: { kind: 'completed' } } })
  assert.deepEqual(strandedMessages(state), [])
})

test('仍在收件箱里排队的指令不算丢失', function () {
  const state = createState()
  applyEvent(state, insert('next-turn', prompt('第一条', 'rpc-1'), 1, 0))
  // 官方 append() 用 start = 长度，所以第二条排在后面。
  applyEvent(state, insert('next-turn', prompt('第二条', 'rpc-2'), 2, 1))
  applyEvent(state, { type: 'turn/start', seq: 3, data: { turn: 1 } })
  applyEvent(state, claim('next-turn', 4))
  applyEvent(state, { type: 'turn/end', seq: 5, data: { turn: 1, reason: { kind: 'completed' } } })
  // claim 移除的是 index 0，剩第二条在 inbox 中排队。
  assert.deepEqual(state.inbox['next-turn'].map(function (m) { return m.id }), ['msg-rpc-2'])
  // 只有被取走的那条进入 in-flight，排队中的那条不参与丢失判定。
  assert.deepEqual(strandedMessages(state).map(function (item) { return item.id }), ['msg-rpc-1'])
})

test('回合以 error 结束时补写丢失的指令并 flush', async function () {
  const ctx = fakeCtx()
  const repairer = createRepairer(ctx)
  const session = new FakeSession()
  let flushes = 0
  ctx.sessions.flush = function () { flushes += 1; return Promise.resolve() }
  attach(repairer, session)

  for (const event of turnSeven) session.append(event.type, event.data)
  await tick()

  const written = session.log.filter(function (event) { return event.type === 'user/message' })
  assert.equal(written.length, 1)
  assert.equal(written[0].data.id, 'msg-rpc-7')
  assert.equal(written[0].data.source.rpcId, 'rpc-7')
  assert.equal(written[0].options.surfaceOp, 'append')
  assert.equal(flushes, 1)
  // 补写发生在 turn/end 之后，模型下一回合一定能看到它。
  const lastTurnEnd = session.log.findIndex(function (event) { return event.type === 'turn/end' })
  assert.ok(session.log.findIndex(function (event) { return event.type === 'user/message' }) > lastTurnEnd)
})

test('aborted 回合里已 surface 的指令不会被重复写入', async function () {
  const ctx = fakeCtx()
  const repairer = createRepairer(ctx)
  const session = new FakeSession()
  attach(repairer, session)

  session.append('agent/inbox/spliced', { target: 'next-turn', start: 0, inserted: [prompt('继续', 'rpc-a')] })
  session.append('turn/start', { turn: 9 })
  session.append('agent/inbox/spliced', { target: 'next-turn', start: 0, removedCount: 1, inserted: [] })
  session.append('user/message', prompt('继续', 'rpc-a'), { surfaceOp: 'append' })
  session.append('turn/end', { turn: 9, reason: { kind: 'aborted', reason: { kind: 'user' } } })
  await tick()

  assert.equal(session.log.filter(function (event) { return event.type === 'user/message' }).length, 1)
})

test('冷启动重放历史：旧版本留下的丢失指令会被补回', async function () {
  const ctx = fakeCtx()
  const repairer = createRepairer(ctx)
  const session = FakeSession.fromLog('session-54cd8d87', turnSeven)
  attach(repairer, session)

  repairer.replay(session)
  await tick()

  const written = session.log.filter(function (event) { return event.type === 'user/message' })
  assert.equal(written.length, 1)
  assert.equal(written[0].data.id, 'msg-rpc-7')
  assert.match(ctx.warnings.join('\n'), /补写/)
})

test('补写是幂等的：重启后再次重放不会写第二条', async function () {
  const ctx = fakeCtx()
  const repairer = createRepairer(ctx)
  const session = FakeSession.fromLog('session-54cd8d87', turnSeven)
  attach(repairer, session)
  repairer.replay(session)
  await tick()
  assert.equal(session.log.filter(function (event) { return event.type === 'user/message' }).length, 1)

  // 重启：新的插件实例 + 新的 repairer，重放落盘后的历史。
  const restarted = FakeSession.fromLog('session-54cd8d87', session.log)
  const again = createRepairer(ctx)
  attach(again, restarted)
  again.replay(restarted)
  await tick()
  assert.equal(restarted.log.filter(function (event) { return event.type === 'user/message' }).length, 1)
})

test('append 抛错时插件不崩，且不丢跟踪', async function () {
  const ctx = fakeCtx()
  const repairer = createRepairer(ctx)
  const session = new FakeSession()
  attach(repairer, session)
  const append = session.append.bind(session)
  let fail = true
  session.append = function (type, data, options) {
    if (fail && type === 'user/message') throw new Error('session append cannot reenter')
    return append(type, data, options)
  }

  for (const event of turnSeven) append(event.type, event.data)
  await tick()
  assert.equal(session.log.filter(function (event) { return event.type === 'user/message' }).length, 0)

  fail = false
  // 下一个回合边界重试。
  append('turn/start', { turn: 8 })
  append('turn/end', { turn: 8, reason: { kind: 'completed' } })
  await tick()
  assert.equal(session.log.filter(function (event) { return event.type === 'user/message' }).length, 1)
})

test('一个坏事件不会污染后续折叠', function () {
  const state = createState()
  applyEvent(state, { type: 'agent/inbox/spliced', seq: 1, data: null })
  applyEvent(state, { type: 'agent/inbox/spliced', seq: 2, data: { target: 'next-turn', start: 99, removedCount: -3, inserted: [] } })
  for (const event of turnSeven) applyEvent(state, event)
  assert.equal(strandedMessages(state).length, 1)
})
