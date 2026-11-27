/**
 * 真实数据回归：直接吃 session-54cd8d87 的落盘日志。
 *
 * 该会话 turn 7 的实录（用户真的写在输入框里的那条长指令）：
 *   seq 1253 agent/inbox/spliced  next-turn += [指令(含 1 张截图)]
 *   seq 1254 turn/start           turn 7
 *   seq 1255 agent/inbox/spliced  取走（无 outcome 字段）
 *   seq 1264 turn/end             reason.kind = error（模型切换压缩失败）
 * 全程没有 user/message —— 指令在界面上和模型历史里都消失了。
 *
 * 找不到样本文件时整组跳过（CI/别的机器）。
 */

import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { createRepairer, createState, applyEvent, strandedMessages } from '../index.js'
import { decodeSessionFile, readEvents } from '../tools/scan-session.mjs'

const SESSION_ID = 'session-54cd8d87-e134-4aee-998d-50cae2963c58'

/** 在 ~/.dsh/sessions 下按会话 id 找一个样本；找不到就返回一个不存在的路径让整组跳过。 */
function findSample() {
  const base = path.join(os.homedir(), '.dsh', 'sessions')
  try {
    for (const dir of fs.readdirSync(base)) {
      const candidate = path.join(base, dir, SESSION_ID, 'session.v4.jsonl.zstd')
      if (fs.existsSync(candidate)) return candidate
    }
  } catch {}
  return path.join(base, '__missing__', SESSION_ID, 'session.v4.jsonl.zstd')
}

const SAMPLE = process.env.DSH_CONTEXT_PRESERVE_SAMPLE || findSample()

let events
try {
  events = readEvents(decodeSessionFile(SAMPLE))
} catch {
  events = undefined
}

function tick() {
  return new Promise(function (resolve) { setTimeout(resolve, 0) })
}

function fakeSession(id, log) {
  const session = {
    id,
    firstLiveSeq: log.length,
    log,
    listeners: new Set(),
    get seq() { return this.log.length },
    snapshotEvents() { return this.log.slice() },
    append(type, data, options) {
      const event = { type, seq: this.log.length, data: structuredClone(data), ...options }
      this.log.push(event)
      for (const listener of this.listeners) listener(event)
      return event
    },
  }
  // session/event only ever carries live events.
  const append = session.append.bind(session)
  session.append = function (type, data, options) {
    const event = append(type, data, options)
    return event
  }
  return session
}

function loadStranded() {
  const state = createState()
  for (const event of events) applyEvent(state, event)
  return strandedMessages(state)
}

// 这份样本是「当时」的历史快照；插件一旦真的把它补写过，异常就不该再出现。
// 所以两种跳过都算正常：没有样本，或样本里已经没有待修复的指令。
const stranded = events === undefined ? undefined : loadStranded()
const skipReason =
  events === undefined
    ? '本机找不到 session-54cd8d87 的样本'
    : stranded.length === 0
      ? '样本已被修复或内容已漂移，不再包含历史异常'
      : false

test('真实日志：只把 turn 7 那条指令判定为丢失', { skip: skipReason }, function () {
  assert.equal(stranded.length, 1, '整个会话只有一条被吞掉的指令')
  const [item] = stranded
  assert.equal(item.turn, 7)
  assert.equal(item.seq, 1255)
  assert.equal(item.id, 'cdbb503c-9169-4c0a-b7ee-e3c8e56a6f4b')
  assert.equal(item.message.source.rpcId, '837b7ebd-21a6-43d1-9df3-551c8026dde7')
  // 原文与截图都必须原样保留。
  assert.equal(item.message.content.length, 2)
  assert.equal(item.message.content[0].type, 'image')
  assert.equal(item.message.content[0].attachment.bytes, 31675)
  assert.match(item.message.content[1].text, /^先做一个控制台，只能上传拓竹模型/)
  assert.match(item.message.content[1].text, /参数设置好后，即可执行上传$/)
})

test('真实日志：补写出来的载荷与官方 user/message 逐字段一致', { skip: skipReason }, async function () {
  const original = stranded[0].message

  // 官方在同一会话 turn 8 落盘的 user/message（seq 1275）就是权威样板。
  const reference = events.find(function (event) { return event.type === 'user/message' })
  assert.ok(reference, '样本里应存在一条官方 user/message')
  assert.deepEqual(Object.keys(original).sort(), Object.keys(reference.data).sort())

  const ctx = { logger: { warn() {} }, sessions: { flush: async function () {} } }
  const repairer = createRepairer(ctx)
  const log = events.map(function (event) {
    return { type: event.type, seq: event.seq, data: event.data, surfaceOp: event.surfaceOp }
  })
  const session = fakeSession('session-54cd8d87-e134-4aee-998d-50cae2963c58', log)
  repairer.replay(session)
  await tick()

  const written = session.log.filter(function (event) { return event.type === 'user/message' })
  const mine = written.filter(function (event) { return event.data.id === original.id })
  assert.equal(mine.length, 1)
  assert.deepEqual(mine[0].data, original)
  assert.equal(mine[0].surfaceOp, 'append')
  // 补写追加在历史末尾，不回填、不改写任何既有事件。
  assert.equal(mine[0].seq, events.length)
})
