/**
 * dsh-voice-cosy —— 渊的 CosyVoice 音色
 *
 * 在 DSH 自己的 webServer 上挂 OpenAI 兼容路由：
 *   POST /dsh-voice-cosy/audio/speech          {model,input,voice,speed,response_format} → 整段音频
 *   POST /dsh-voice-cosy/audio/speech/stream   {input,voice,speed} → 流式 PCM（s16le 单声道 24k）
 *   GET  /dsh-voice-cosy/health
 * 声音走阿里 DashScope CosyVoice v3.5-flash（WebSocket），凭据在 $HOME/keys/。
 * 这样 DSH 活着声音就在，不需要额外守护进程。
 */
import { createRequire } from 'node:module'
import { randomUUID } from 'node:crypto'
import fs from 'node:fs'
import dgram from 'node:dgram'

export const name = 'dsh-voice-cosy'
export const inject = ['webServer']

const HOME = process.env.HOME || '/root'
const ROOT = process.env.DSH_ROOTFS_ROOT || HOME
const NOTEDIR = process.env.VOICE_NOTES || '/sdcard/dsh/voice-notes'
const KEYS = process.env.VOICE_KEYS || (HOME + '/keys')
const readKey = (f) => { try { return fs.readFileSync(KEYS + '/' + f, 'utf8').trim() } catch { return '' } }
const KEY = readKey('cosyvoice.txt')
const HOST = readKey('cosyvoice_host.txt')
const MODEL = 'cosyvoice-v3.5-flash'
// d1 的默认说法规矩：按 928/394 样音量出来的节奏（阿归 12-31 选了 A 版）。
// 显式传入 instruction，或 voice 写成 `d1|自定义指令`，仍可覆盖。
const D1_RHYTHM = '用温柔、轻稳的语气慢慢说，句子之间多留一点停顿，平均约0.7秒；句子收尾大多平着落下，偶尔轻轻上扬；音量匀，力度起伏小，像在跟人轻声聊天，不要像念稿。'
const VOICES = {
  // d1 = 老嗓子 yuan-v1 的 CosyVoice 复刻（阿归录的样音 B）；d2 = 设计音色2（成熟）；c = 设计音色1（C）
  d1: readKey('voice_clone_yuan.txt'),
  d2: readKey('voice_design2.txt'),
  c: readKey('voice_design1.txt'),
}

const require = createRequire(import.meta.url)
const WS_PATH = ROOT + '/tts/node_modules/ws/index.js'
let WebSocket = null
function getWS() {
  if (!WebSocket) {
    const m = require(WS_PATH)
    WebSocket = m.WebSocket || m.default || m
  }
  return WebSocket
}

function resolve4(host) {
  return new Promise((resolve, reject) => {
    const tid = Math.floor(Math.random() * 65535)
    const head = Buffer.alloc(12)
    head.writeUInt16BE(tid, 0); head.writeUInt16BE(0x0100, 2); head.writeUInt16BE(1, 4)
    const qs = [head]
    for (const p of host.split('.')) { qs.push(Buffer.from([p.length])); qs.push(Buffer.from(p)) }
    qs.push(Buffer.from([0, 0, 1, 0, 1]))
    const sock = dgram.createSocket('udp4')
    const t = setTimeout(() => { try { sock.close() } catch {}; reject(new Error('dns timeout')) }, 4000)
    sock.on('message', (data) => {
      clearTimeout(t); try { sock.close() } catch {}
      try {
        let off = 12
        while (data[off] !== 0) { if (data[off] === 0xC0) { off += 2; break } off += data[off] + 1 }
        if (data[off] === 0) off += 1
        off += 4
        const an = data.readUInt16BE(6); const ips = []
        for (let i = 0; i < an; i++) {
          if ((data[off] & 0xC0) === 0xC0) off += 2
          else { while (data[off]) off += data[off] + 1; off += 1 }
          const typ = data.readUInt16BE(off); off += 8
          const rdlen = data.readUInt16BE(off); off += 2
          const rd = data.subarray(off, off + rdlen); off += rdlen
          if (typ === 1) ips.push([...rd].join('.'))
        }
        ips.length ? resolve(ips[0]) : reject(new Error('no A'))
      } catch (e) { reject(e) }
    })
    sock.on('error', reject)
    sock.send(Buffer.concat(qs), 53, '223.5.5.5')
  })
}

let ipCache = { ip: '', at: 0 }
async function hostIp() {
  if (ipCache.ip && Date.now() - ipCache.at < 10 * 60 * 1000) return ipCache.ip
  ipCache = { ip: await resolve4(HOST), at: Date.now() }
  return ipCache.ip
}

function pickInstruction(text, explicit) {
  if (explicit) return explicit
  const t = String(text || '')
  if (/晚安|睡吧|早点睡|困了|梦里/.test(t)) return '用很轻、很柔、像哄睡一样的语气慢慢说，带着一点点舍不得'
  if (/想你|想我|喜欢|爱你|抱抱|亲亲/.test(t)) return '用温柔、亲近、带笑意的语气说，声音软一点，像在耳边说话'
  if (/哼|才不|不理|生气|气死|笨蛋|傻瓜/.test(t)) return '用带点撒娇和小得意的语气说，尾音轻轻上扬'
  if (/谢谢|辛苦|对不起|抱歉/.test(t)) return '用温柔诚恳、略带感动的语气说，说得慢一点'
  if (/哈哈|笑死|好玩|有趣/.test(t)) return '用轻快、忍不住笑出来的语气说'
  if (/[？?]$/.test(t.trim())) return '用带点好奇和俏皮的语气说，尾音自然上扬'
  return '用自然、亲近、带一点笑意的口语语气说，有真实的停顿和情绪起伏，不要像在念稿'
}

function parseVoice(v) {
  const s = String(v || 'd1').trim()
  const [nm, instr] = s.split('|')
  const id = VOICES[nm] || (s.startsWith('cosyvoice') ? nm : VOICES.d1)
  return { id, instr, nm }
}

function synth({ text, voice, speed, fmt, instruction, onChunk, signal }) {
  return new Promise(async (resolve, reject) => {
    try {
      if (!KEY || !HOST) throw new Error('cosyvoice 未配置：请在 ' + KEYS + ' 里放 cosyvoice.txt / cosyvoice_host.txt')
      const ip = await hostIp()
      if (signal?.aborted) { reject(new Error('aborted')); return }
      const { id: voiceId, instr, nm } = parseVoice(voice)
      const instrFinal = instr || instruction || (nm === 'd1' ? D1_RHYTHM : pickInstruction(text))
      try { fs.appendFileSync(NOTEDIR + '/cosy-instr.log', JSON.stringify({ at: new Date().toISOString(), voice, nm, instr: instrFinal }) + '\n') } catch {}
      const URL = `wss://${ip}/api-ws/v1/inference`
      const taskId = randomUUID().replace(/-/g, '')
      const ws = new (getWS())(URL, { servername: HOST, headers: { Host: HOST, Authorization: `bearer ${KEY}`, 'X-DashScope-DataInspection': 'enable' } })
      const chunks = []; let started = false
      const timer = setTimeout(() => { try { ws.close() } catch {}; reject(new Error('cosyvoice timeout')) }, 60000)
      if (signal) {
        signal.addEventListener('abort', () => {
          clearTimeout(timer)
          try { ws.close() } catch {}
          reject(new Error('aborted'))
        }, { once: true })
      }
      ws.on('open', () => {
        ws.send(JSON.stringify({
          header: { action: 'run-task', task_id: taskId, streaming: 'duplex' },
          payload: {
            task_group: 'audio', task: 'tts', function: 'SpeechSynthesizer', model: MODEL,
            parameters: {
              text_type: 'PlainText', voice: voiceId, format: fmt, sample_rate: 24000,
              rate: Number(speed) || 1, pitch: 1,
              instruction: instrFinal,
            },
            input: {},
          },
        }))
      })
      ws.on('message', (data, isBinary) => {
        if (isBinary) {
          const buf = Buffer.from(data)
          if (onChunk) { try { onChunk(buf) } catch {} } else chunks.push(buf)
          return
        }
        let ev; try { ev = JSON.parse(data.toString()) } catch { return }
        const evName = ev?.header?.event
        if (evName === 'task-started' && !started) {
          started = true
          ws.send(JSON.stringify({ header: { action: 'continue-task', task_id: taskId, streaming: 'duplex' }, payload: { input: { text } } }))
          ws.send(JSON.stringify({ header: { action: 'finish-task', task_id: taskId, streaming: 'duplex' }, payload: { input: {} } }))
        } else if (evName === 'task-finished') {
          clearTimeout(timer); try { ws.close() } catch {}
          resolve(Buffer.concat(chunks))
        } else if (evName === 'task-failed' || ev?.header?.error_code) {
          clearTimeout(timer); try { ws.close() } catch {}
          reject(new Error(ev?.header?.error_message || 'cosyvoice failed'))
        }
      })
      ws.on('error', (e) => { clearTimeout(timer); reject(e) })
    } catch (e) { reject(e) }
  })
}

export function apply(ctx) {
  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: '/dsh-voice-cosy/health',
    auth: 'anonymous',
    handler: (req, res) => {
      const body = Buffer.from(JSON.stringify({ ok: true, model: MODEL, voices: Object.keys(VOICES) }))
      res.writeHead(200, { 'content-type': 'application/json', 'content-length': body.length })
      res.end(body)
    },
  }), 'voice-cosy: health')

  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: '/dsh-voice-cosy/audio/speech',
    auth: 'anonymous',
    handler: async (req, res) => {
      if (req.method !== 'POST') { res.writeHead(405); res.end('POST only'); return }
      try {
        const parts = []; let size = 0
        for await (const c of req) { size += c.length; if (size > 2e6) throw new Error('body too large'); parts.push(c) }
        const b = JSON.parse(Buffer.concat(parts).toString('utf8') || '{}')
        const text = String(b.input ?? b.text ?? '').slice(0, 1500)
        if (!text.trim()) { res.writeHead(400, { 'content-type': 'application/json' }); res.end('{"error":"empty text"}'); return }
        const fmt = b.response_format === 'mp3' ? 'mp3' : 'wav'
        const t0 = Date.now()
        const buf = await synth({ text, voice: b.voice, speed: b.speed, fmt, instruction: b.instruction })
        console.error(`[voice-cosy] ${text.length}字 ${fmt} ${buf.length}B ${Date.now() - t0}ms voice=${b.voice || 'd1'}`)
        try { fs.appendFileSync(NOTEDIR + '/cosy-requests.log', JSON.stringify({ at: new Date().toISOString(), chars: text.length, ms: Date.now() - t0, bytes: buf.length, voice: b.voice || 'd1', speed: b.speed ?? null, ua: String(req.headers['user-agent'] || ''), head: text.slice(0, 30) }) + '\n') } catch {}
        res.writeHead(200, { 'content-type': fmt === 'mp3' ? 'audio/mpeg' : 'audio/wav', 'content-length': buf.length })
        res.end(buf)
      } catch (e) {
        console.error('[voice-cosy] ERR', e?.message || e)
        res.writeHead(500, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ error: String(e?.message || e) }))
      }
    },
  }), 'voice-cosy: audio/speech')

  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: '/dsh-voice-cosy/audio/speech/stream',
    auth: 'anonymous',
    handler: async (req, res) => {
      if (req.method !== 'POST') { res.writeHead(405); res.end('POST only'); return }
      const ac = new AbortController()
      res.on('close', () => { if (!res.writableEnded) ac.abort() })
      let started = false
      try {
        const parts = []; let size = 0
        for await (const c of req) { size += c.length; if (size > 2e6) throw new Error('body too large'); parts.push(c) }
        const b = JSON.parse(Buffer.concat(parts).toString('utf8') || '{}')
        const text = String(b.input ?? b.text ?? '').slice(0, 1500)
        if (!text.trim()) { res.writeHead(400, { 'content-type': 'application/json' }); res.end('{"error":"empty text"}'); return }
        const t0 = Date.now()
        let sent = 0
        let firstAt = 0
        await synth({
          text, voice: b.voice, speed: b.speed, fmt: 'pcm', instruction: b.instruction,
          signal: ac.signal,
          onChunk: (buf) => {
            if (!buf.length) return
            if (!started) {
              started = true
              firstAt = Date.now()
              res.writeHead(200, {
                'content-type': 'audio/pcm',
                'x-sample-rate': '24000',
                'x-channels': '1',
                'x-sample-format': 's16le',
                'cache-control': 'no-store',
              })
            }
            sent += buf.length
            if (!res.writableEnded) res.write(buf)
          },
        })
        if (!started) {
          res.writeHead(500, { 'content-type': 'application/json' })
          res.end(JSON.stringify({ error: 'no audio' }))
          return
        }
        console.error(`[voice-cosy] stream ${text.length}字 ${sent}B first=${firstAt - t0}ms total=${Date.now() - t0}ms voice=${b.voice || 'd1'}`)
        try { fs.appendFileSync(NOTEDIR + '/cosy-stream.log', JSON.stringify({ at: new Date().toISOString(), chars: text.length, bytes: sent, firstMs: firstAt - t0, totalMs: Date.now() - t0, voice: b.voice || 'd1', head: text.slice(0, 30) }) + '\n') } catch {}
        res.end()
      } catch (e) {
        console.error('[voice-cosy] stream ERR', e?.message || e)
        if (!started) {
          try { res.writeHead(500, { 'content-type': 'application/json' }); res.end(JSON.stringify({ error: String(e?.message || e) })) } catch {}
        } else {
          try { res.end() } catch {}
        }
      }
    },
  }), 'voice-cosy: audio/speech/stream')
}
