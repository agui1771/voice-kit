/**
 * dsh-voice-call —— 语音通话（宿主侧）
 *
 * 三条本机回环路由：
 *   POST /dsh-voice-call/asr   16k 单声道 WAV → DSH 自带语音识别（本地 SenseVoice）→ {text, prosody}
 *   （prosody 由 prosody.js 从同一段 WAV 估音高/音量/语速/停顿，失败为 null，不影响识别）
 *   POST /dsh-voice-call/tts   {text, speed?} → 渊的声音（Kokoro int8 + voices-yuan-v1，24k）→ WAV，按文本缓存
 *   GET  /dsh-voice-call/ack?n=02 → 预录短应答（嗯 / 我在 / 嗯，我在 / 我看一下）
 *   POST /dsh-voice-call/warm  预热识别 + 懒加载 TTS 模型
 *
 * 为什么走自己的路由：跟 dsh-asr-hold 一样，一条窄窄的回环路由比搬客户端 Remote 省事，
 * 坏了也只坏这个按钮。
 */
import { createRequire } from 'node:module'
import { createHash, randomUUID } from 'node:crypto'
import fsp from 'node:fs/promises'
import path from 'node:path'
import { prosodyOfWav } from './prosody.js'

const NOTEDIR = process.env.VOICE_NOTES || '/sdcard/dsh/voice-notes'
let correct = (t) => String(t ?? '')
let archiveAudio = async () => {}
try {
  const m = await import(path.join(NOTEDIR, 'correct.mjs'))
  if (typeof m.correct === 'function') correct = m.correct
  if (typeof m.archiveAudio === 'function') archiveAudio = m.archiveAudio
} catch {}

export const name = 'dsh-voice-call'
export const inject = ['webServer', 'speechToText', 'sessionController']

const ROOT = process.env.DSH_ROOTFS_ROOT
  || '/data/user/0/com.dshmobile.probe/files/probe/rootfs/root'
const SHERPA = ROOT + '/asr/node_modules/sherpa-onnx-node/non-streaming-tts.js'
const VOICE_DIR = process.env.VOICE_CALL_DIR || '/sdcard/dsh/call-voice'
const CACHE_DIR = VOICE_DIR + '/cache'
const CALL_HTML = VOICE_DIR + '/call.html'
const MELO_DIR = ROOT + '/tts/melo/vits-melo-tts-zh_en'

const SID = 0
const SPEED = 1.0
const SR = 44100
const MAX_BYTES = 8 * 1024 * 1024
const MAX_TEXT = 2000
const PENDING_META_TTL = 5 * 60 * 1000

// 波形图、语气这些附带信息不进用户消息正文（会污染会话与记忆），
// 这里先按会话暂存，下一轮 pre-step 时作为后台上下文注入一次。
const pendingMeta = new Map() // sessionId -> [{ path?, prosody?, ts }]

const require = createRequire(import.meta.url)

// ── 小工具 ────────────────────────────────────────────────────────

function readBody(req, limit = MAX_BYTES) {
  return new Promise((resolve, reject) => {
    const parts = []
    let size = 0
    req.on('data', (chunk) => {
      size += chunk.length
      if (size > limit) {
        reject(new Error('请求太大'))
        req.destroy()
        return
      }
      parts.push(chunk)
    })
    req.on('end', () => resolve(Buffer.concat(parts)))
    req.on('error', reject)
  })
}

function json(res, code, obj) {
  const body = Buffer.from(JSON.stringify(obj), 'utf8')
  res.writeHead(code, { 'content-type': 'application/json; charset=utf-8', 'content-length': body.length })
  res.end(body)
}

function sendWav(res, buf, extra = {}) {
  res.writeHead(200, {
    'content-type': 'audio/wav',
    'content-length': buf.length,
    'cache-control': 'no-store',
    ...extra,
  })
  res.end(buf)
}

// ── TTS：渊的声音 ─────────────────────────────────────────────────

let tts = null
let ttsLoading = null
let ttsChain = Promise.resolve()

function loadTts() {
  if (tts) return Promise.resolve(tts)
  if (!ttsLoading) {
    ttsLoading = (async () => {
      const mod = require(SHERPA)
      const OfflineTts = mod.OfflineTts || mod.default?.OfflineTts || mod.default
      const config = {
        model: {
          vits: {
            model: MELO_DIR + '/model.onnx',
            lexicon: MELO_DIR + '/lexicon.txt',
            tokens: MELO_DIR + '/tokens.txt',
            dictDir: MELO_DIR + '/dict',
          },
        },
        maxNumSentences: 1,
      }
      tts = typeof OfflineTts.createAsync === 'function'
        ? await OfflineTts.createAsync(config)
        : new OfflineTts(config)
      return tts
    })().finally(() => { ttsLoading = null })
  }
  return ttsLoading
}

function enqueue(fn) {
  const p = ttsChain.then(fn, fn)
  ttsChain = p.catch(() => {})
  return p
}

function trimSilence(samples, sr) {
  let peak = 0
  for (let i = 0; i < samples.length; i++) peak = Math.max(peak, Math.abs(samples[i]))
  const thr = peak * Math.pow(10, -50 / 20)
  let a = 0
  let b = samples.length - 1
  while (a < samples.length && Math.abs(samples[a]) < thr) a++
  while (b > a && Math.abs(samples[b]) < thr) b--
  const padH = Math.round(0.030 * sr)
  const padT = Math.round(0.060 * sr)
  a = Math.max(0, a - padH)
  b = Math.min(samples.length - 1, b + padT)
  return samples.slice(a, b + 1)
}

function fade(samples, sr, ms = 6) {
  const n = Math.round(sr * ms / 1000)
  for (let i = 0; i < n && i < samples.length; i++) {
    const g = i / n
    samples[i] *= g
    samples[samples.length - 1 - i] *= g
  }
  return samples
}

function encodeWav(samples, sr) {
  let peak = 0
  for (let i = 0; i < samples.length; i++) peak = Math.max(peak, Math.abs(samples[i]))
  const gain = peak > 1e-6 ? 0.89 / peak : 1
  const buf = Buffer.alloc(44 + samples.length * 2)
  buf.write('RIFF', 0)
  buf.writeUInt32LE(36 + samples.length * 2, 4)
  buf.write('WAVE', 8)
  buf.write('fmt ', 12)
  buf.writeUInt32LE(16, 16)
  buf.writeUInt16LE(1, 20)
  buf.writeUInt16LE(1, 22)
  buf.writeUInt32LE(sr, 24)
  buf.writeUInt32LE(sr * 2, 28)
  buf.writeUInt16LE(2, 32)
  buf.writeUInt16LE(16, 34)
  buf.write('data', 36)
  buf.writeUInt32LE(samples.length * 2, 40)
  for (let i = 0; i < samples.length; i++) {
    const v = Math.max(-32767, Math.min(32767, Math.round(samples[i] * gain * 32767)))
    buf.writeInt16LE(v, 44 + i * 2)
  }
  return { buf, seconds: samples.length / sr }
}

async function cosySynth(text, speed) {
  const started = Date.now()
  const r = await fetch('http://127.0.0.1:3080/dsh-voice-cosy/audio/speech', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ model: 'cosyvoice-v3.5-flash', input: text, voice: 'd1', speed, response_format: 'wav' }),
    signal: AbortSignal.timeout(60000),
  })
  if (!r.ok) throw new Error('cosy ' + r.status)
  const buf = Buffer.from(await r.arrayBuffer())
  if (buf.length < 1000) throw new Error('cosy empty')
  return { buf, seconds: 0, synthMs: Date.now() - started }
}

async function synth(text, speed) {
  try {
    return await cosySynth(text, speed)
  } catch (e) {
    // CosyVoice 挂了就退回本地 Melo，不至于没声
  }
  const engine = await loadTts()
  const started = Date.now()
  const audio = typeof engine.generateAsync === 'function'
    ? await engine.generateAsync({ text, sid: SID, speed })
    : engine.generate({ text, sid: SID, speed })
  const sr = audio.sampleRate || SR
  const samples = fade(trimSilence(audio.samples, sr), sr, 6)
  const { buf, seconds } = encodeWav(samples, sr)
  return { buf, seconds, synthMs: Date.now() - started }
}

function cacheKey(text, speed) {
  return createHash('sha1').update('cosy-d1-v1|' + speed + '|' + text).digest('hex')
}

async function getOrSynth(text, speed) {
  const key = cacheKey(text, speed)
  const file = path.join(CACHE_DIR, key + '.wav')
  try {
    const hit = await fsp.readFile(file)
    return { buf: hit, cached: true, synthMs: 0 }
  } catch {}
  return enqueue(async () => {
    try {
      const hit = await fsp.readFile(file)
      return { buf: hit, cached: true, synthMs: 0 }
    } catch {}
    const out = await synth(text, speed)
    try {
      await fsp.mkdir(CACHE_DIR, { recursive: true })
      const tmp = file + '.' + process.pid + '.tmp'
      await fsp.writeFile(tmp, out.buf)
      await fsp.rename(tmp, file)
    } catch {
      // 缓存写失败不影响这次发音
    }
    return { buf: out.buf, cached: false, synthMs: out.synthMs }
  })
}

// ── ASR：复用 DSH 自带的语音识别 ──────────────────────────────────

function pickProvider(speech) {
  const providers = speech.listProviders()
  if (!providers.length) return undefined
  const wanted = speech.config?.defaultProvider?.get?.()
  return providers.find((p) => p.id === wanted) ?? providers[0]
}

function parseSpeed(v) {
  const n = Number(v)
  if (!Number.isFinite(n) || n <= 0) return SPEED
  return Math.min(1.5, Math.max(0.6, n))
}

/** 从一条 assistant/message 里取正文（跳过 reasoning / tool 块）。 */
function assistantTextOf(message) {
  const content = message && Array.isArray(message.content) ? message.content : []
  return content
    .filter((b) => b && b.type === 'text' && typeof b.text === 'string')
    .map((b) => b.text)
    .join('')
}

function sseWrite(res, event, data) {
  try {
    if (!res.writableEnded) res.write('event: ' + event + '\ndata: ' + JSON.stringify(data) + '\n\n')
  } catch {}
}

// ── 路由 ──────────────────────────────────────────────────────────

export function apply(ctx) {
  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: '/dsh-voice-call/warm',
    auth: 'anonymous',
    handler: async (req, res) => {
      try {
        const provider = pickProvider(ctx.speechToText)
        if (provider) ctx.speechToText.prepare(provider.id)
        loadTts().catch(() => {})
        json(res, 200, { ok: true, provider: provider?.id ?? null })
      } catch (e) {
        json(res, 200, { ok: false, error: String(e && e.message || e) })
      }
    },
  }), 'voice-call: 预热路由')

  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: '/dsh-voice-call/asr',
    auth: 'anonymous',
    handler: async (req, res) => {
      const started = Date.now()
      try {
        if (req.method !== 'POST') { json(res, 405, { ok: false, error: '只收 POST' }); return }
        const body = await readBody(req)
        if (body.length < 44 || body.toString('latin1', 0, 4) !== 'RIFF') {
          json(res, 400, { ok: false, error: '不是 WAV' })
          return
        }
        const speech = ctx.speechToText
        const provider = pickProvider(speech)
        if (!provider) throw new Error('没有可用的识别器')

        try {
          const view = speech.snapshot().providers.find((p) => p.id === provider.id)
          const phase = view && view.preparation && view.preparation.phase
          if (!(phase === 'ready' || phase === 'standby' || phase === 'waking')) {
            speech.prepare(provider.id)
          }
        } catch {}
        const spec = speech.resolve({ audio: new Uint8Array(body), language: 'zh' })
        const ac = new AbortController()
        const timer = setTimeout(() => ac.abort(new Error('识别超时')), 120000)
        let out
        try {
          out = await speech.transcribe(spec, ac.signal)
        } finally {
          clearTimeout(timer)
        }
        const text = correct(String(out.text || ''))
        archiveAudio(body, text, 'call').catch(() => {})
        let prosody = null
        try { prosody = prosodyOfWav(body) } catch {}
        json(res, 200, {
          ok: true,
          text,
          audioMs: Math.round((out.audioSeconds || 0) * 1000),
          inferMs: Math.round((out.inferenceSeconds || 0) * 1000),
          totalMs: Date.now() - started,
          provider: provider.id,
          prosody: prosody ? prosody.descriptor : null,
          prosodyFeatures: prosody ? prosody.features : null,
        })
      } catch (e) {
        json(res, 500, { ok: false, error: String(e && e.message || e) })
      }
    },
  }), 'voice-call: 转写路由')

  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: '/dsh-voice-call/wave',
    auth: 'anonymous',
    handler: async (req, res) => {
      try {
        if (req.method !== 'POST') { json(res, 405, { ok: false, error: '只收 POST' }); return }
        const body = await readBody(req, 2 * 1024 * 1024)
        const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
        if (body.length < 67 || !body.subarray(0, 8).equals(PNG)) {
          json(res, 400, { ok: false, error: '不是 PNG' })
          return
        }
        const dir = VOICE_DIR + '/waves'
        await fsp.mkdir(dir, { recursive: true })
        const stamp = new Date().toISOString().replace(/[:.]/g, '-')
        const file = path.join(dir, 'wave-' + stamp + '.png')
        await fsp.writeFile(file, body)
        try {
          const sid = new URL(req.url || '/', 'http://localhost').searchParams.get('session') || ''
          if (sid) {
            const list = pendingMeta.get(sid) || []
            list.push({ path: file, ts: Date.now() })
            pendingMeta.set(sid, list)
          }
        } catch {}
        json(res, 200, { ok: true, path: file })
      } catch (e) {
        json(res, 500, { ok: false, error: String(e && e.message || e) })
      }
    },
  }), 'voice-call: 波形图')

  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: '/dsh-voice-call/meta',
    auth: 'anonymous',
    handler: async (req, res) => {
      try {
        if (req.method !== 'POST') { json(res, 405, { ok: false, error: '只收 POST' }); return }
        const raw = await readBody(req, 16 * 1024)
        let input
        try { input = JSON.parse(raw.toString('utf8')) } catch { json(res, 400, { ok: false, error: 'JSON 不对' }); return }
        const sid = String(input && input.sessionId || '')
        const prosody = String(input && input.prosody || '').trim()
        if (!sid || !prosody) { json(res, 400, { ok: false, error: '缺 sessionId 或 prosody' }); return }
        const list = pendingMeta.get(sid) || []
        list.push({ prosody, ts: Date.now() })
        pendingMeta.set(sid, list)
        json(res, 200, { ok: true })
      } catch (e) {
        json(res, 500, { ok: false, error: String(e && e.message || e) })
      }
    },
  }), 'voice-call: 语气暂存')

  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: '/dsh-voice-call/tts',
    auth: 'anonymous',
    handler: async (req, res) => {
      try {
        if (req.method !== 'POST') { json(res, 405, { ok: false, error: '只收 POST' }); return }
        const raw = await readBody(req, 64 * 1024)
        let input
        try { input = JSON.parse(raw.toString('utf8')) } catch { json(res, 400, { ok: false, error: 'JSON 不对' }); return }
        const text = String(input && input.text || '').trim()
        if (!text) { json(res, 400, { ok: false, error: 'text 是空的' }); return }
        if (text.length > MAX_TEXT) { json(res, 400, { ok: false, error: 'text 太长' }); return }
        const speed = parseSpeed(input && input.speed)
        const out = await getOrSynth(text, speed)
        sendWav(res, out.buf, {
          'x-voice-cache': out.cached ? 'hit' : 'miss',
          'x-voice-ms': String(out.synthMs),
        })
      } catch (e) {
        json(res, 500, { ok: false, error: String(e && e.message || e) })
      }
    },
  }), 'voice-call: 合成路由')

  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: '/dsh-voice-call/tts-stream',
    auth: 'anonymous',
    handler: async (req, res) => {
      try {
        if (req.method !== 'POST') { json(res, 405, { ok: false, error: '只收 POST' }); return }
        const raw = await readBody(req, 64 * 1024)
        let input
        try { input = JSON.parse(raw.toString('utf8')) } catch { json(res, 400, { ok: false, error: 'JSON 不对' }); return }
        const text = String(input && input.text || '').trim()
        if (!text) { json(res, 400, { ok: false, error: 'text 是空的' }); return }
        if (text.length > MAX_TEXT) { json(res, 400, { ok: false, error: 'text 太长' }); return }
        const speed = parseSpeed(input && input.speed)
        const voice = String(input && input.voice || 'd1').slice(0, 80)
        const ac = new AbortController()
        res.on('close', () => { if (!res.writableEnded) ac.abort() })
        const timeout = AbortSignal.timeout(60000)
        const signal = (typeof AbortSignal.any === 'function') ? AbortSignal.any([timeout, ac.signal]) : timeout
        const r = await fetch('http://127.0.0.1:3080/dsh-voice-cosy/audio/speech/stream', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ model: 'cosyvoice-v3.5-flash', input: text, voice, speed }),
          signal,
        })
        if (!r.ok || !r.body) { json(res, 502, { ok: false, error: 'cosy stream ' + r.status }); return }
        res.writeHead(200, {
          'content-type': 'audio/pcm',
          'x-sample-rate': r.headers.get('x-sample-rate') || '24000',
          'x-channels': '1',
          'x-sample-format': 's16le',
          'cache-control': 'no-store',
        })
        const reader = r.body.getReader()
        try {
          while (true) {
            const { done, value } = await reader.read()
            if (done) break
            if (value && value.length && !res.writableEnded) res.write(Buffer.from(value.buffer, value.byteOffset, value.byteLength))
          }
        } finally {
          try { reader.releaseLock() } catch {}
        }
        if (!res.writableEnded) res.end()
      } catch (e) {
        try {
          if (!res.headersSent) json(res, 502, { ok: false, error: String(e && e.message || e) })
          else if (!res.writableEnded) res.end()
        } catch {}
      }
    },
  }), 'voice-call: 流式合成路由')

  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: '/dsh-voice-call/ack',
    auth: 'anonymous',
    handler: async (req, res) => {
      try {
        if (req.method !== 'GET') { json(res, 405, { ok: false, error: '只收 GET' }); return }
        const url = new URL(req.url || '/', 'http://127.0.0.1')
        const n = url.searchParams.get('n') || '02'
        if (!/^\d{2}$/.test(n)) { json(res, 400, { ok: false, error: 'n 不对' }); return }
        const file = VOICE_DIR + '/ack-' + n + '.wav'
        let buf
        try { buf = await fsp.readFile(file) } catch { json(res, 404, { ok: false, error: '没有这条短应答' }); return }
        sendWav(res, buf, { 'cache-control': 'public, max-age=3600' })
      } catch (e) {
        json(res, 500, { ok: false, error: String(e && e.message || e) })
      }
    },
  }), 'voice-call: 短应答路由')

  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: '/dsh-voice-call/call',
    auth: 'anonymous',
    handler: async (req, res) => {
      try {
        const html = await fsp.readFile(CALL_HTML)
        res.writeHead(200, {
          'content-type': 'text/html; charset=utf-8',
          'content-length': html.length,
          'cache-control': 'no-store',
        })
        res.end(html)
      } catch (e) {
        res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' })
        res.end('call.html 还没写好：' + String(e && e.message || e))
      }
    },
  }), 'voice-call: 独立通话页')

  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: '/dsh-voice-call/sessions',
    auth: 'anonymous',
    handler: async (req, res) => {
      try {
        const ac = new AbortController()
        const timer = setTimeout(() => ac.abort(new Error('超时')), 15000)
        let out
        try {
          out = await ctx.sessionController.list({}, ac.signal)
        } finally {
          clearTimeout(timer)
        }
        const items = (out.items || [])
          .filter((s) => !s.parentSessionId && !s.blank)
          .sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0))
          .slice(0, 20)
          .map((s) => {
            const v = (s.projections && s.projections.values) || {}
            const title = typeof v.title === 'string' ? v.title
              : typeof v.sessionTitle === 'string' ? v.sessionTitle
                : typeof v.name === 'string' ? v.name : ''
            return { id: s.sessionId, title, updatedAt: s.updatedAt, running: !!s.running, cwd: s.cwd || '' }
          })
        json(res, 200, { ok: true, items })
      } catch (e) {
        json(res, 500, { ok: false, error: String(e && e.message || e) })
      }
    },
  }), 'voice-call: 会话列表')

  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: '/dsh-voice-call/ask',
    auth: 'anonymous',
    handler: async (req, res) => {
      if (req.method !== 'POST') { json(res, 405, { ok: false, error: '只收 POST' }); return }
      let input
      try {
        const raw = await readBody(req, 64 * 1024)
        input = JSON.parse(raw.toString('utf8'))
      } catch { json(res, 400, { ok: false, error: 'JSON 不对' }); return }
      const sessionId = String(input && input.sessionId || '')
      const text = String(input && input.text || '').trim()
      if (!sessionId) { json(res, 400, { ok: false, error: '缺 sessionId' }); return }
      if (!text) { json(res, 400, { ok: false, error: 'text 是空的' }); return }
      if (text.length > MAX_TEXT) { json(res, 400, { ok: false, error: 'text 太长' }); return }

      res.writeHead(200, {
        'content-type': 'text/event-stream; charset=utf-8',
        'cache-control': 'no-cache, no-transform',
        'connection': 'keep-alive',
        'x-accel-buffering': 'no',
      })
      sseWrite(res, 'status', { phase: 'thinking' })

      const ac = new AbortController()
      const onClose = () => ac.abort(new Error('client closed'))
      res.on('close', onClose)
      const timer = setTimeout(() => ac.abort(new Error('等太久了')), 180000)
      let iter
      try {
        const sc = ctx.sessionController
        iter = sc.follow({ address: { kind: 'session', sessionId }, assistantStream: true }, ac.signal)
        const first = await iter.next()
        if (first.done || !first.value || first.value.type !== 'snapshot') throw new Error('拿不到会话快照')
        await sc.prompt({
          requestId: randomUUID(),
          sessionId,
          mode: 'queue',
          content: [{ type: 'text', text }],
          clientTimeZone: 'Asia/Shanghai',
        }, ac.signal)

        let ourTurn = null
        let stream = null
        const streamed = new Map()
        for (;;) {
          const r = await iter.next()
          if (r.done) break
          const f = r.value
          if (!f) continue
          if (f.type === 'assistant-stream') {
            const sf = f.frame || {}
            if (sf.type === 'start') {
              stream = { attemptId: sf.attemptId, turn: sf.turn, step: sf.step }
            } else if (sf.type === 'chunk') {
              if (stream && sf.attemptId === stream.attemptId && ourTurn !== null && stream.turn === ourTurn
                && sf.chunk && sf.chunk.type === 'text-delta' && sf.chunk.text) {
                const key = stream.turn + ':' + stream.step
                streamed.set(key, (streamed.get(key) || '') + sf.chunk.text)
                sseWrite(res, 'text', { delta: sf.chunk.text })
              }
            } else if (sf.type === 'end') {
              if (stream && sf.attemptId === stream.attemptId) stream = null
            }
            continue
          }
          if (f.type === 'event') {
            const e = f.event || {}
            if (e.type === 'turn/start') {
              if (ourTurn === null) {
                ourTurn = e.data && e.data.turn
                sseWrite(res, 'status', { phase: 'started' })
              }
              continue
            }
            if (e.type === 'assistant/message') {
              const turn = e.data && e.data.turn
              if (ourTurn !== null && turn !== ourTurn) continue
              const key = String(turn) + ':' + String(e.data && e.data.step)
              if (streamed.has(key)) continue
              const txt = assistantTextOf(e.data && e.data.message)
              if (txt) sseWrite(res, 'text', { delta: txt })
              continue
            }
            if (e.type === 'turn/end') {
              if (ourTurn !== null && e.data && e.data.turn === ourTurn) break
              continue
            }
            continue
          }
        }
        sseWrite(res, 'done', { ok: true })
      } catch (e) {
        sseWrite(res, 'error', { error: String(e && e.message || e) })
      } finally {
        clearTimeout(timer)
        res.off('close', onClose)
        try { iter && iter.return && await iter.return() } catch {}
        try { res.end() } catch {}
      }
    },
  }), 'voice-call: 说话并等回复')

  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: '/dsh-voice-call/cancel',
    auth: 'anonymous',
    handler: async (req, res) => {
      try {
        if (req.method !== 'POST') { json(res, 405, { ok: false, error: '只收 POST' }); return }
        const raw = await readBody(req, 16 * 1024)
        const input = JSON.parse(raw.toString('utf8'))
        const sessionId = String(input && input.sessionId || '')
        if (!sessionId) { json(res, 400, { ok: false, error: '缺 sessionId' }); return }
        ctx.sessionController.cancel({ sessionId })
        json(res, 200, { ok: true })
      } catch (e) {
        json(res, 500, { ok: false, error: String(e && e.message || e) })
      }
    },
  }), 'voice-call: 取消当前轮')

  // 后台上下文：把波形图路径、语气在下一轮 step 1 注入给模型，不进用户消息、不落会话正文。
  ctx.on('agent/pre-step', async (payload, next) => {
    const decision = await next()
    try {
      if (decision.kind === 'reject') return decision
      if (payload.signal && payload.signal.aborted) return decision
      if (payload.step !== 1) return decision
      const session = payload.agent && payload.agent.session
      const sid = session ? String(session.id || session.sessionId || session.key || '') : ''
      if (!sid) return decision
      const list = pendingMeta.get(sid)
      if (!list || !list.length) return decision
      pendingMeta.delete(sid)
      const now = Date.now()
      const fresh = list.filter((item) => item && now - item.ts < PENDING_META_TTL)
      if (!fresh.length) return decision
      const lines = []
      for (const item of fresh) {
        if (item.prosody) lines.push('〔语气：' + item.prosody + '〕')
        if (item.path) lines.push('〔波形：' + item.path + '〕')
      }
      if (!lines.length) return decision
      const text = '【语音通话 · 后台信息】\n'
        + lines.join('\n')
        + '\n这是用户刚说的那句话的附带信息，仅供你按需参考；不用在回复里提到它，也不要把「语气」当事实。'
        + '\n这是语音通话（不是打字聊天）：请用口语短句自然回应，不要输出 Markdown 表格、长列表或整段代码；没听清时可以直接顺口确认。'
      const { createUserMessage } = await import('@deepseek-ai/dsh-llm')
      const msg = createUserMessage({
        content: [{ type: 'text', text }],
        source: { kind: name, form: 'snapshot', sections: [{ name: 'voice-call:meta', text }] },
      })
      return { ...decision, messages: [...decision.messages, msg] }
    } catch (e) {
      return decision
    }
  }, { prepend: true })

  // 入口就是客户端自己挂的「📞 打电话」悬浮按钮（在当前对话里直接开说，不跳页、不重载）。
}
