#!/usr/bin/env node
/**
 * scan-session.mjs — 对一份真实的 session.v4.jsonl.zstd 做离线诊断：
 * 列出「被回合取走、却从未成为 user/message」的用户指令，
 * 也就是 dsh-context-preserve 上线时将会补写回去的那些消息。
 *
 * 用法：
 *   node tools/scan-session.mjs <session.v4.jsonl.zstd | session.jsonl> [--json]
 *
 * 退出码：0 = 无丢失；2 = 发现丢失指令。
 */

import fs from 'node:fs'
import zlib from 'node:zlib'
import { pathToFileURL } from 'node:url'
import { applyEvent, createState, strandedMessages } from '../index.js'

const ZSTD_MAGIC = Buffer.from([0x28, 0xb5, 0x2f, 0xfd])

/** Find every zstd frame start in a multi-frame store. */
export function frameOffsets(buffer) {
  const offsets = []
  let at = buffer.indexOf(ZSTD_MAGIC, 0)
  while (at !== -1) {
    offsets.push(at)
    at = buffer.indexOf(ZSTD_MAGIC, at + 4)
  }
  return offsets
}

/** Decode a multi-frame zstd session log (one frame per append batch). */
export function decodeSessionFile(file) {
  const buffer = fs.readFileSync(file)
  if (!buffer.subarray(0, 4).equals(ZSTD_MAGIC)) return buffer.toString('utf8')
  const offsets = frameOffsets(buffer)
  const parts = []
  for (let index = 0; index < offsets.length; index += 1) {
    const start = offsets[index]
    const end = index + 1 < offsets.length ? offsets[index + 1] : buffer.length
    parts.push(zlib.zstdDecompressSync(buffer.subarray(start, end)))
  }
  return Buffer.concat(parts).toString('utf8')
}

/** Parse a decoded log into events. */
export function readEvents(text) {
  const events = []
  for (const line of text.split('\n')) {
    const trimmed = line.trim()
    if (trimmed === '') continue
    try {
      events.push(JSON.parse(trimmed))
    } catch {
      /* A torn tail is normal after a crash. */
    }
  }
  return events
}

/** Fold a whole event list and return the stranded instructions. */
export function scan(events) {
  const state = createState()
  for (const event of events) applyEvent(state, event)
  return { state, stranded: strandedMessages(state) }
}

/** Best-effort text preview of a message body. */
function preview(message) {
  const blocks = Array.isArray(message?.content) ? message.content : []
  const text = blocks
    .filter(function (block) { return block !== null && block !== undefined && block.type === 'text' })
    .map(function (block) { return String(block.text) })
    .join(' ')
    .replace(/\s+/g, ' ')
    .trim()
  const images = blocks.filter(function (block) { return block !== null && block !== undefined && block.type === 'image' }).length
  const suffix = images > 0 ? ' [+' + images + ' image]' : ''
  return (text.length > 120 ? text.slice(0, 120) + '…' : text) + suffix
}

function main(argv) {
  const file = argv[0]
  if (file === undefined) {
    console.error('usage: node tools/scan-session.mjs <session file> [--json]')
    process.exit(64)
  }
  const { state, stranded } = scan(readEvents(decodeSessionFile(file)))
  const report = {
    file,
    events: state.seq + 1,
    pending: {
      'next-turn': state.inbox['next-turn'].map(function (message) { return message?.id ?? null }),
      'next-step': state.inbox['next-step'].map(function (message) { return message?.id ?? null }),
    },
    openTurn: state.openTurn,
    stranded: stranded.map(function (item) {
      return {
        id: item.id,
        turn: item.turn,
        seq: item.seq,
        rpcId: item.message?.source?.rpcId ?? null,
        preview: preview(item.message),
        message: item.message,
      }
    }),
  }
  if (argv.includes('--json')) {
    console.log(JSON.stringify(report, null, 2))
  } else {
    console.log('会话 ' + file)
    console.log('  事件数 ' + report.events + '，未结束回合 ' + report.openTurn + '，待处理收件箱 ' + (report.pending['next-turn'].length + report.pending['next-step'].length))
    if (report.stranded.length === 0) console.log('  没有丢失的指令。')
    for (const item of report.stranded) console.log('  ✗ turn ' + item.turn + ' (claim seq ' + item.seq + ') ' + item.preview)
  }
  process.exit(stranded.length === 0 ? 0 : 2)
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) main(process.argv.slice(2))
