/**
 * dsh-asr-hold —— 按住说话（宿主侧）
 *
 * 只做两件事：
 *   POST /dsh-asr-hold   收一段 16k 单声道 WAV，交给 DSH 自带的语音识别，回 {text}
 *   POST /dsh-asr-warm   唤醒识别进程（页面一打开就先叫一次，别等用户按下去）
 *
 * 为什么走自己的路由而不是客户端 Remote：
 *   官方那个 Remote 是实验性 typert 生成的，客户端插件要复用它得搬一大段生成代码；
 *   一条本机回环路由窄得多，坏了也只坏这个按钮。
 */
export const name = 'asr-hold'
export const inject = ['webServer', 'speechToText']
import { prosodyOfWav } from './prosody.js'
import path from 'node:path'

const NOTEDIR = process.env.VOICE_NOTES || '/sdcard/dsh/voice-notes'
let correct = (t) => String(t ?? '')
let archiveAudio = async () => {}
try {
  const m = await import(path.join(NOTEDIR, 'correct.mjs'))
  if (typeof m.correct === 'function') correct = m.correct
  if (typeof m.archiveAudio === 'function') archiveAudio = m.archiveAudio
} catch {}

// 只留一条：每次覆盖。想留某一句，趁下一条还没录，把 last.wav 复制走就行。
// 路径用 ASCII，免得后面 shell 里带中文/括号出事。
const KEEP_DIR = NOTEDIR
const KEEP_WAV = KEEP_DIR + '/last.wav'
const KEEP_META = KEEP_DIR + '/last.json'

async function keep(buf, text) {
  try {
    const fs = await import('node:fs/promises')
    await fs.mkdir(KEEP_DIR, { recursive: true })
    await fs.writeFile(KEEP_WAV, buf)
    await fs.writeFile(KEEP_META, JSON.stringify({ at: new Date().toISOString(), text }, null, 1), 'utf8')
  } catch (e) {
    // 留不留存不影响出字，别让它把识别拖失败
  }
}

const MAX_BYTES = 8 * 1024 * 1024

function readBody(req) {
  return new Promise((resolve, reject) => {
    const parts = []
    let size = 0
    req.on('data', (chunk) => {
      size += chunk.length
      if (size > MAX_BYTES) {
        reject(new Error('音频太大'))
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

function pickProvider(speech) {
  const providers = speech.listProviders()
  if (!providers.length) return undefined
  const wanted = speech.config?.defaultProvider?.get?.()
  return providers.find((p) => p.id === wanted) ?? providers[0]
}

export function apply(ctx) {
  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: '/dsh-asr-warm',
    handler: async (req, res) => {
      try {
        const provider = pickProvider(ctx.speechToText)
        if (provider) ctx.speechToText.prepare(provider.id)
        json(res, 200, { ok: true, provider: provider?.id ?? null })
      } catch (e) {
        json(res, 500, { ok: false, error: String(e && e.message || e) })
      }
    },
  }), 'asr-hold: 预热路由')

  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: '/dsh-asr-hold',
    handler: async (req, res) => {
      const started = Date.now()
      try {
        const body = await readBody(req)
        if (body.length < 44 || body.toString('latin1', 0, 4) !== 'RIFF') {
          json(res, 400, { ok: false, error: '不是 WAV' })
          return
        }
        const speech = ctx.speechToText
        const provider = pickProvider(speech)
        if (!provider) throw new Error('没有可用的识别器')

        // 只在真的没准备好时才唤醒。
        // 2026-11-18 01:20 改的：原来每次转写都调一次 prepare，
        // 而它会把工作进程重新拉起 —— 表现就是"有时候快、有时候慢"（慢的那次在重载模型）。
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
        keep(body, text)
        archiveAudio(body, text, 'press').catch(() => {})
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
  }), 'asr-hold: 转写路由')
}
