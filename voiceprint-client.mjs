/**
 * 声纹子进程客户端：插件通过它问声纹，不把 sherpa 原生库加载进 DSH 主进程。
 * 子进程崩溃/超时只返回 ok:false，调用方应当放行（宁可不过滤，不要卡住说话）。
 */
import { spawn } from 'node:child_process'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const WORKER = path.join(process.env.VOICE_NOTES || HERE, 'voiceprint-worker.mjs')
let child = null
let seq = 0
let buffer = ''
let isReady = false
const pending = new Map()
let readyWaiters = []

function startWorker() {
  if (child && !child.killed) return
  isReady = false
  child = spawn(process.execPath, [WORKER], { stdio: ['pipe', 'pipe', 'ignore'] })
  buffer = ''
  child.stdout.on('data', (chunk) => {
    buffer += chunk.toString('utf8')
    let nl
    while ((nl = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, nl); buffer = buffer.slice(nl + 1)
      if (!line.trim()) continue
      let msg; try { msg = JSON.parse(line) } catch { continue }
      if (msg.ready) { isReady = true; for (const w of readyWaiters) w(); readyWaiters = []; continue }
      const p = pending.get(msg.id)
      if (p) { pending.delete(msg.id); p.resolve(msg) }
    }
  })
  const fail = () => {
    child = null
    isReady = false
    for (const p of pending.values()) p.resolve({ ok: false, error: '声纹子进程不可用' })
    pending.clear()
    for (const w of readyWaiters) w(); readyWaiters = []
  }
  child.on('exit', fail)
  child.on('error', fail)
}

function waitReady(timeoutMs = 6000) {
  if (!child) return Promise.resolve(false)
  if (isReady) return Promise.resolve(true)
  return new Promise((resolve) => {
    let done = false
    const finish = (ok) => { if (done) return; done = true; clearTimeout(t); resolve(ok) }
    const t = setTimeout(() => finish(true), timeoutMs)
    readyWaiters.push(() => finish(true))
  })
}

export async function verifyOwnerInChild(wavBuf, threshold = 0.45, timeoutMs = 6000) {
  try {
    startWorker()
    if (!child) return { ok: false, error: '声纹子进程不可用' }
    await waitReady()
    if (!child) return { ok: false, error: '声纹子进程退出' }
    const id = ++seq
    const p = new Promise((resolve) => {
      pending.set(id, { resolve })
      setTimeout(() => { if (pending.delete(id)) resolve({ ok: false, error: '声纹超时' }) }, timeoutMs)
    })
    child.stdin.write(JSON.stringify({ id, threshold, wavBase64: Buffer.from(wavBuf).toString('base64') }) + '\n')
    const r = await p
    return r.ok ? { ok: true, isOwner: !!r.isOwner, score: r.score } : { ok: false, error: r.error }
  } catch (e) {
    return { ok: false, error: String(e && e.message || e) }
  }
}

export function wavSeconds(wavBuf) {
  try {
    let off = 12, rate = 16000, ch = 1, bits = 16, dataLen = 0
    while (off + 8 <= wavBuf.length) {
      const id = wavBuf.toString('latin1', off, off + 4)
      const size = wavBuf.readUInt32LE(off + 4)
      const s = off + 8
      if (id === 'fmt ') { ch = wavBuf.readUInt16LE(s + 2); rate = wavBuf.readUInt32LE(s + 4); bits = wavBuf.readUInt16LE(s + 14) }
      else if (id === 'data') { dataLen = Math.min(size, wavBuf.length - s); break }
      off = s + size + (size % 2)
    }
    return dataLen / (rate * ch * (bits / 8))
  } catch { return 0 }
}
