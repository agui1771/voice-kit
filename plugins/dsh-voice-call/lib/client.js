/**
 * dsh-voice-call —— 语音通话（浏览器侧）
 *
 * 点一下「电话」→ 连续听：说一句 → 静音 700ms 判说完 → 本地 ASR → 自动发进当前会话
 * → 等回复 → 用渊的声音逐句念 → 念完继续听。再点一下挂断。
 *
 * 首声：端点一到就先播预录的「我在」（/dsh-voice-call/ack?n=02），
 * 回答音频一出来就把短应答停掉。这样第一个声音来得早，但不抢话。
 *
 * 麦克风、播放都走同一个 AudioContext：播放用它解出来的 AudioBuffer，
 * 不另外开 <audio>，免得 WebView 的自动播放策略拦掉。
 */
window.__ModuleLoader__.load({
  id: 'dsh-voice-call',
  factory: (require) => {
    const react = require('react')

    // ── 参数 ──────────────────────────────────────────────────────
    const KEEP_MS = 16000        // 滚动缓冲留多长（够装一段最长的话）
    const PRE_ROLL_MS = 300      // 第一声之前留一点余量
    const POST_ROLL_MS = 300     // 最后一个字之后留一点余量
    const SILENCE_MS = 1600      // 静音多久算说完（原来 700ms，太短，话没说完就被切断）
    const MIN_SPEECH_MS = 180    // 短于这个算噪声
    const MAX_UTTER_MS = 14000   // 一段话最长
    const VAD_DB = -38           // 听的时候：超过它算有人在说话
    const BARGE_DB = -20         // 说的时候：超过它算打断（阈值高一点，免得被自己的声音打断）
    const BARGE_BLOCKS = 3       // 连续几块才算打断
    const ACK_N = '01'           // 预录短应答：嗯（原来播'我在'，太早太像打断）
    const ACK_DELAY_MS = 900     // 说完多久还没回复才播一个轻的'嗯'（原来 200ms 就播，抢话）
    const POLL_MS = 250          // 等回复的轮询间隔
    const STREAM_STABLE_MS = 400 // 流式停了、文字稳定多久算定稿
    const REPLY_TIMEOUT_MS = 60000
    const MAX_SPEAK_CHARS = 400  // 最多念多少字（多的只在屏幕上）
    const SPEED = 1.0

    // 出字之后先过一遍这张表：名字不能说错（跟 dsh-asr-hold 同一张）
    const FIX = [
      ['圆圆', '渊渊'], ['媛媛', '渊渊'], ['元元', '渊渊'], ['源源', '渊渊'],
      ['园园', '渊渊'], ['渊源', '渊渊'], ['源渊', '渊渊'], ['圆渊', '渊渊'],
      ['渊圆', '渊渊'],
    ]
    function fixText(t) {
      let out = t
      for (const [from, to] of FIX) out = out.split(from).join(to)
      return out
    }

    // ── 引擎（模块级，跨渲染保住）─────────────────────────────────
    const eng = {
      on: false,
      phase: 'off',        // off | listening | thinking | speaking
      gen: 0,              // 每次开/关都 +1，异步流程拿它作废旧活
      actions: null,
      sessionId: '',
      stream: null,
      ctx: null,
      node: null,
      opening: null,
      rate: 48000,
      chunks: [],          // {t0,t1,data}
      speechStart: 0,
      lastVoice: 0,
      voiced: false,
      cutBefore: 0,        // 打断之后，截取不再往前拿（免得把上一段回答录进去）
      barge: 0,
      vadMuteUntil: 0,
      msg: '',             // 这一轮听到的话 / 错误提示
      note: '',            // 挂断后留在按钮旁的一句提示
      noteTimer: 0,
      ackPromise: null,
      ackSrc: null,
      ackTimer: 0,
      playSrc: null,
      resolvePlay: null,
      playSources: [],     // 流式 PCM 排进 AudioContext 的 source 列表
      playNextAt: 0,       // 下一段 PCM 该排到哪个时间点（ctx.currentTime 轴）
      playAbort: null,     // 正在读的流式响应 AbortController
      streamBroken: false, // 这次通话里流式失败过 → 之后都退回整段 wav
      interrupted: false,
      answerStarting: false,
      paint: null,
      dom: null,
    }

    const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

    // ── 采集 ──────────────────────────────────────────────────────

    function stopStream() {
      try { eng.node && eng.node.disconnect() } catch {}
      try { eng.ctx && eng.ctx.close() } catch {}
      try { eng.stream && eng.stream.getTracks().forEach((t) => t.stop()) } catch {}
      eng.node = null
      eng.ctx = null
      eng.stream = null
      eng.opening = null
      eng.chunks = []
      eng.rate = 48000
    }

    function openStream() {
      if (eng.ctx && eng.stream) return Promise.resolve()
      if (eng.opening) return eng.opening
      if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
        return Promise.reject(new Error('这个页面拿不到麦克风'))
      }
      const g = eng.gen
      eng.opening = (async () => {
        const audio = { channelCount: 1, echoCancellation: true, noiseSuppression: true, autoGainControl: true }
        let stream
        try {
          stream = await navigator.mediaDevices.getUserMedia({ audio })
        } catch (e) {
          delete audio.deviceId
          stream = await navigator.mediaDevices.getUserMedia({ audio })
        }
        if (eng.gen !== g) {
          // 打开麦克风的过程中已经挂断了：把刚拿到的流还回去。
          try { stream.getTracks().forEach((t) => t.stop()) } catch {}
          return
        }
        const Ctx = window.AudioContext || window.webkitAudioContext
        const ctx = new Ctx()
        try { await ctx.resume() } catch {}
        const src = ctx.createMediaStreamSource(stream)
        const node = ctx.createScriptProcessor(4096, 1, 1)
        node.onaudioprocess = (ev) => {
          const input = ev.inputBuffer.getChannelData(0)
          const data = new Float32Array(input.length)
          data.set(input)
          onBlock(data, ctx.sampleRate)
        }
        src.connect(node)
        const mute = ctx.createGain()
        mute.gain.value = 0
        node.connect(mute)
        mute.connect(ctx.destination)
        eng.rate = ctx.sampleRate
        eng.stream = stream
        eng.ctx = ctx
        eng.node = node
        eng.opening = null
      })().catch((e) => { eng.opening = null; throw e })
      return eng.opening
    }

    /** 取出 [from, to] 这段时间的样本（performance.now 时间轴）。 */
    function slice(from, to) {
      const out = []
      let total = 0
      for (const c of eng.chunks) {
        if (c.t1 <= from || c.t0 >= to) continue
        const perSample = (c.t1 - c.t0) / c.data.length
        const i0 = Math.max(0, Math.floor((from - c.t0) / perSample))
        const i1 = Math.min(c.data.length, Math.ceil((to - c.t0) / perSample))
        if (i1 <= i0) continue
        out.push(c.data.subarray(i0, i1))
        total += i1 - i0
      }
      if (!out.length) return new Float32Array(0)
      const flat = new Float32Array(total)
      let o = 0
      for (const part of out) { flat.set(part, o); o += part.length }
      return flat
    }

    function resample16k(samples, srcRate) {
      if (!samples.length) return new Int16Array(0)
      const ratio = srcRate / 16000
      const n = Math.floor(samples.length / ratio)
      const out = new Int16Array(n)
      for (let i = 0; i < n; i++) {
        const a = Math.floor(i * ratio)
        const b = Math.min(samples.length, Math.floor((i + 1) * ratio))
        let sum = 0
        for (let j = a; j < b; j++) sum += samples[j]
        const v = b > a ? sum / (b - a) : samples[a] || 0
        out[i] = Math.max(-1, Math.min(1, v)) * 0x7fff
      }
      return out
    }

    function toWav(pcm16, rate) {
      const dataBytes = pcm16.length * 2
      const buf = new ArrayBuffer(44 + dataBytes)
      const v = new DataView(buf)
      const w = (o, s) => { for (let i = 0; i < s.length; i++) v.setUint8(o + i, s.charCodeAt(i)) }
      w(0, 'RIFF'); v.setUint32(4, 36 + dataBytes, true); w(8, 'WAVE')
      w(12, 'fmt '); v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, 1, true)
      v.setUint32(24, rate, true); v.setUint32(28, rate * 2, true); v.setUint16(32, 2, true)
      v.setUint16(34, 16, true); w(36, 'data'); v.setUint32(40, dataBytes, true)
      new Int16Array(buf, 44).set(pcm16)
      return buf
    }

    // ── 波形图：把这一句的 16k 样本画成一张小 PNG，随文字一起给渊看 ──

    function drawWavePng(pcm16) {
      const W = 480, H = 120
      const cv = document.createElement('canvas')
      cv.width = W
      cv.height = H
      const g = cv.getContext('2d')
      g.fillStyle = '#ffffff'
      g.fillRect(0, 0, W, H)
      g.strokeStyle = '#1a1a1a'
      g.lineWidth = 1
      g.beginPath()
      const n = pcm16.length
      if (n) {
        const per = n / W
        for (let x = 0; x < W; x++) {
          const a = Math.floor(x * per)
          const b = Math.max(a + 1, Math.min(n, Math.floor((x + 1) * per)))
          let lo = 32767, hi = -32768
          for (let i = a; i < b; i++) {
            const v = pcm16[i]
            if (v < lo) lo = v
            if (v > hi) hi = v
          }
          const y0 = (1 - hi / 32768) * (H / 2 - 4) + 4
          const y1 = (1 - lo / 32768) * (H / 2 - 4) + 4
          g.moveTo(x + 0.5, y0)
          g.lineTo(x + 0.5, Math.max(y1, y0 + 1))
        }
      }
      g.stroke()
      return new Promise((resolve) => {
        try { cv.toBlob((b) => resolve(b), 'image/png') } catch { resolve(null) }
      })
    }

    async function uploadWave(pcm16, sessionId) {
      try {
        const blob = await drawWavePng(pcm16)
        if (!blob) return ''
        const q = sessionId ? ('?session=' + encodeURIComponent(sessionId)) : ''
        const r = await fetch('/dsh-voice-call/wave' + q, { method: 'POST', body: blob })
        const j = await r.json().catch(() => null)
        return j && j.ok && typeof j.path === 'string' ? j.path.trim() : ''
      } catch { return '' }
    }

    // ── 播放 ──────────────────────────────────────────────────────

    function stopAck() {
      const s = eng.ackSrc
      eng.ackSrc = null
      if (s) {
        try { s.onended = null } catch {}
        try { s.stop() } catch {}
      }
    }

    function stopPlayback() {
      stopNative()
      try { eng.playAbort && eng.playAbort.abort() } catch {}
      eng.playAbort = null
      const src = eng.playSrc
      const finish = eng.resolvePlay
      eng.playSrc = null
      eng.resolvePlay = null
      if (src) {
        try { src.onended = null } catch {}
        try { src.stop() } catch {}
      }
      for (const s of eng.playSources) {
        try { s.onended = null } catch {}
        try { s.stop() } catch {}
      }
      eng.playSources = []
      eng.playNextAt = 0
      if (finish) finish()
    }

    /** 把一块 PCM（s16le 单声道 24k）排进 AudioContext，返回没凑成整帧的残留字节。 */
    function schedulePcm(chunk, leftover) {
      let bytes = chunk
      if (leftover && leftover.length) {
        const merged = new Uint8Array(leftover.length + chunk.length)
        merged.set(leftover, 0)
        merged.set(chunk, leftover.length)
        bytes = merged
      }
      const n = bytes.length >> 1
      const nextLeftover = (bytes.length & 1) ? bytes.slice(bytes.length - 1) : null
      if (!n) return nextLeftover
      const ctx = eng.ctx
      if (!ctx) return nextLeftover
      const ab = new ArrayBuffer(n * 2)
      new Uint8Array(ab).set(bytes.subarray(0, n * 2))
      const i16 = new Int16Array(ab)
      let audioBuf
      try { audioBuf = ctx.createBuffer(1, n, 24000) } catch { return nextLeftover }
      const ch = audioBuf.getChannelData(0)
      for (let i = 0; i < n; i++) ch[i] = i16[i] / 32768
      let src
      try {
        src = ctx.createBufferSource()
        src.buffer = audioBuf
        src.connect(ctx.destination)
      } catch { return nextLeftover }
      const at = Math.max(ctx.currentTime + 0.06, eng.playNextAt || 0)
      try { src.start(at) } catch { return nextLeftover }
      eng.playNextAt = at + audioBuf.duration
      eng.playSources.push(src)
      src.onended = () => {
        const i = eng.playSources.indexOf(src)
        if (i >= 0) eng.playSources.splice(i, 1)
      }
      return nextLeftover
    }

    /** 等已经排好的 PCM 播完（或被打断 / 挂断）。 */
    async function waitAudioDrain(g) {
      const ctx = eng.ctx
      if (!ctx) return
      while (eng.on && eng.gen === g && !eng.interrupted && eng.playNextAt > ctx.currentTime + 0.02) {
        await sleep(60)
      }
    }

    async function playOne(blob, g) {
      const ctx = eng.ctx
      if (!ctx) return
      let buffer
      try {
        const ab = await blob.arrayBuffer()
        buffer = await ctx.decodeAudioData(ab)
      } catch { return }
      if (!eng.on || eng.gen !== g || eng.interrupted) return
      return new Promise((resolve) => {
        let src
        try {
          src = ctx.createBufferSource()
          src.buffer = buffer
          src.connect(ctx.destination)
        } catch (e) { resolve(); return }
        let done = false
        const finish = () => {
          if (done) return
          done = true
          try { src.onended = null } catch {}
          if (eng.resolvePlay === finish) { eng.resolvePlay = null; eng.playSrc = null }
          resolve()
        }
        eng.playSrc = src
        eng.resolvePlay = finish
        src.onended = finish
        try { src.start() } catch { finish() }
      })
    }

    function preloadAck() {
      if (eng.ackPromise) return
      eng.ackPromise = (async () => {
        try {
          const r = await fetch('/dsh-voice-call/ack?n=' + ACK_N)
          if (!r.ok) return null
          const ctx = eng.ctx
          if (!ctx) return null
          return await ctx.decodeAudioData(await r.arrayBuffer())
        } catch { return null }
      })().then((b) => { if (!b) eng.ackPromise = null; return b })
    }

    // ── 系统 TTS（App 原生桥，DshAndroid.ttsSpeak）────────────────
    // 本地 Kokoro/Melo 合成比实时慢约 2 倍，一段念完才能念下一段，听感就是一顿一顿。
    // 手机自带语音引擎是实时的，先用它当「现成的嗓子」，顺了再说别的。
    let nativeResolve = null

    function nativeTts() {
      const b = window.DshAndroid
      return (b && typeof b.ttsSpeak === 'function') ? b : null
    }

    /** 读小喇叭（dsh-tts）选的引擎，通话也跟着它走，免得又冒出系统声。 */
    function readTtsCfg() {
      try {
        const raw = localStorage.getItem('dsh-tts.cfg.v1')
        return raw ? JSON.parse(raw) : null
      } catch { return null }
    }

    /** system | local | cloud | custom | host（没有原生桥时走宿主 /tts） */
    function speakMode() {
      const b = nativeTts()
      if (!b) return 'host'
      const c = readTtsCfg()
      const e = c && c.engine
      if (e === 'system' || e === 'local' || e === 'cloud' || e === 'custom') {
        if (e === 'cloud' && !(c.cloud && c.cloud.base)) return 'host'
        if (e === 'custom' && !(c.custom && c.custom.url)) return 'host'
        return e
      }
      return 'system'
    }

    /** 小喇叭的云端配置如果指的就是本机 cosy（默认如此），通话也直接走流式。 */
    function localCosyCfg() {
      const c = readTtsCfg()
      if (!c || c.engine !== 'cloud') return null
      const cl = c.cloud || {}
      const base = String(cl.base || '').replace(/\/+$/, '')
      if (!base) return null
      let u
      try { u = new URL(base, window.location.origin) } catch { return null }
      const local = u.origin === window.location.origin || u.hostname === '127.0.0.1' || u.hostname === 'localhost'
      if (!local || !/\/dsh-voice-cosy$/.test(u.pathname)) return null
      return { voice: String(cl.voice || 'd1'), speed: Number(cl.speed) || SPEED }
    }

    function ensureTtsHook() {
      const cur = window.__dshTtsEvent
      if (cur && cur.__voiceCallHook) return
      const prev = cur
      const fn = function (evt) {
        try { if (prev) prev(evt) } catch {}
        try {
          const t = evt && evt.type
          if ((t === 'done' || t === 'stopped' || t === 'error') && nativeResolve) {
            const r = nativeResolve
            nativeResolve = null
            r()
          }
        } catch {}
      }
      fn.__voiceCallHook = true
      window.__dshTtsEvent = fn
    }

    function nativeSpeak(text, g) {
      const b = nativeTts()
      if (!b) return Promise.resolve(false)
      const mode = speakMode()
      if (mode === 'host') return Promise.resolve(false)
      ensureTtsHook()
      return new Promise((resolve) => {
        if (!eng.on || eng.gen !== g || eng.interrupted) { resolve(true); return }
        nativeResolve = () => resolve(true)
        try {
          const c = readTtsCfg() || {}
          if (mode === 'cloud') {
            const cl = c.cloud || {}
            const headers = {}
            // 不传 Content-Type：App 原生会拿请求头判断响应是否 JSON，mp3 会被误解析
            if (cl.key) headers.Authorization = 'Bearer ' + cl.key
            b.ttsPlay(JSON.stringify({
              url: String(cl.base || '').replace(/\/+$/, '') + '/audio/speech',
              method: 'POST',
              headers: headers,
              body: JSON.stringify({
                model: cl.model || '',
                input: text,
                voice: cl.voice || '',
                speed: Number(cl.speed) || 1,
                response_format: 'mp3',
              }),
            }))
          } else if (mode === 'custom') {
            const cu = c.custom || {}
            let headers = {}
            try { headers = JSON.parse(cu.headers || '{}') } catch { headers = {} }
            if (headers && typeof headers === 'object') {
              for (const k of Object.keys(headers)) {
                if (k.toLowerCase() === 'content-type') delete headers[k]
              }
            }
            const body = String(cu.body || '').replace(/\{\{text\}\}/g, JSON.stringify(text).slice(1, -1))
            b.ttsPlay(JSON.stringify({
              url: cu.url,
              method: (cu.method || 'POST').toUpperCase(),
              headers: headers,
              body: body,
            }))
          } else if (mode === 'local') {
            const lo = c.local || {}
            b.ttsSpeak(text, JSON.stringify({
              engine: 'local',
              model: lo.model || '',
              speed: Number(lo.speed) || 1,
            }))
          } else {
            b.ttsSpeak(text, JSON.stringify({
              rate: Number(c.rate) || 1,
              pitch: Number(c.pitch) || 1,
              voice: c.voice || '',
            }))
          }
        } catch (e) {
          nativeResolve = null
          resolve(false)
        }
      })
    }

    function stopNative() {
      const r = nativeResolve
      nativeResolve = null
      try { const b = nativeTts(); if (b && b.ttsStop) b.ttsStop() } catch {}
      if (r) r()
    }

    async function playAck(g) {
      if (!eng.on || eng.gen !== g || eng.phase !== 'thinking' || eng.answerStarting) return
      if (!eng.ackPromise) preloadAck()
      const buffer = await eng.ackPromise
      if (!buffer || !eng.ctx || !eng.on || eng.gen !== g || eng.phase !== 'thinking' || eng.answerStarting) return
      stopAck()
      let src
      try {
        src = eng.ctx.createBufferSource()
        src.buffer = buffer
        src.connect(eng.ctx.destination)
      } catch { return }
      eng.ackSrc = src
      src.onended = () => { if (eng.ackSrc === src) eng.ackSrc = null }
      try { src.start() } catch { eng.ackSrc = null }
    }

    // ── 把回复切成能念的话 ────────────────────────────────────────

    function cleanForSpeech(t) {
      return String(t || '')
        .replace(/```[\s\S]*?```/g, ' ')
        .replace(/!\[[^\]]*\]\([^)]*\)/g, ' ')
        .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
        .replace(/`([^`]*)`/g, '$1')
        .replace(/^\s{0,3}(#{1,6}|[-*+]|\d+[.)])\s+/gm, '')
        .replace(/[*_~#>]/g, '')
        .replace(/\s+/g, ' ')
        .trim()
    }

    function sentencesOf(text) {
      const raw = String(text || '')
      const parts = raw.match(/[^。！？!?；;\n]+[。！？!?；;\n]*/g) || []
      const out = []
      let total = 0
      for (let p of parts) {
        p = cleanForSpeech(p)
        if (!p) continue
        if (total >= MAX_SPEAK_CHARS) break
        if (total + p.length > MAX_SPEAK_CHARS) {
          p = p.slice(0, Math.max(0, MAX_SPEAK_CHARS - total)).trim()
          if (p) out.push(p)
          break
        }
        out.push(p)
        total += p.length
      }
      return out
    }

    async function fetchTts(text) {
      const r = await fetch('/dsh-voice-call/tts', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ text, speed: SPEED }),
      })
      if (!r.ok) {
        let detail = ''
        try { detail = (await r.json()).error || '' } catch {}
        throw new Error('合成失败 ' + r.status + (detail ? '：' + detail : ''))
      }
      return await r.blob()
    }

    // ── 等回复：读 DOM（跟 dsh-tts 同一套标记）────────────────────

    function isStreaming(el) {
      if (!el) return false
      try {
        if (el.querySelector('[data-streaming]')) return true
        if (el.closest('[data-streaming]')) return true
      } catch {}
      return false
    }

    function textOf(root) {
      if (!root) return ''
      const SKIP = 'pre,code,kbd,button,[role=button],svg,img,video,audio,canvas,' +
        '[data-actions-reveal],[aria-hidden=true],style,script,noscript'
      const parts = []
      const BLOCK = /^(P|DIV|LI|H[1-6]|TR|BLOCKQUOTE|SECTION|ARTICLE|UL|OL|TABLE|HR)$/
      ;(function walk(node) {
        if (node.nodeType === 3) {
          const t = node.nodeValue
          if (t && t.trim()) parts.push(t)
          return
        }
        if (node.nodeType !== 1) return
        let tag = ''
        try { tag = node.tagName || '' } catch {}
        try { if (node.matches && node.matches(SKIP)) return } catch {}
        const block = BLOCK.test(tag)
        if (block) parts.push('\n')
        const kids = node.childNodes || []
        for (let i = 0; i < kids.length; i++) walk(kids[i])
        if (block) parts.push('\n')
      })(root)
      return parts.join('')
        .replace(/[ \t]+/g, ' ')
        .replace(/\n[ \t]+/g, '\n')
        .replace(/\n{2,}/g, '\n')
        .trim()
    }

    function answerKey(el) {
      let key = ''
      try {
        key = el.getAttribute('data-chat-flow-key') || ''
        if (!key) {
          const row = el.closest('[data-chat-flow-key]')
          if (row) key = row.getAttribute('data-chat-flow-key') || ''
        }
        if (!key) key = el.getAttribute('data-chat-group-key') || ''
        if (!key) {
          const turn = el.getAttribute('data-chat-turn')
          if (turn) key = 'turn:' + turn
        }
      } catch {}
      return key
    }

    function answerRows() {
      const out = []
      const els = document.querySelectorAll('[data-chat-group-part="response"]')
      for (const el of els) out.push({ el, key: answerKey(el) })
      return out
    }

    function snapshotAnswers() {
      const rows = answerRows()
      return {
        keys: new Set(rows.map((r) => r.key).filter(Boolean)),
        count: rows.length,
      }
    }

    /**
     * 一边等回复一边念：
     *   · 流式回复里一出现完整句（。！？!?；或换行），就先推去合成/播放；
     *   · 上一句在念的时候，下一句已经取好；
     *   · 第一句音频真的开始了才停短应答、切到 speaking。
     * 返回 { sawReply, spoke, error }；被打断/挂断时也返回，由调用方看 eng.interrupted。
     */
    async function speakReply(before, g) {
      const queue = []
      let closed = false
      let spokenChars = 0
      let emitted = 0
      let sawReply = false
      let spoke = false
      let error = ''
      let playerDone = false

      let chunkedOnce = false
      const enqueueText = (raw) => {
        if (spokenChars >= MAX_SPEAK_CHARS) return
        let s = String(raw || '').trim()
        if (!s) return
        if (spokenChars + s.length > MAX_SPEAK_CHARS) s = s.slice(0, MAX_SPEAK_CHARS - spokenChars)
        if (!s) return
        queue.push(s)
        spokenChars += s.length
      }
      // 把新出的句子并成较大的块：第一句单独先发（保低延迟），之后大约每 80 字一截，
      // 定稿后剩下的整段一次合成。每句单独合成要各等 ~1-2 秒，播放就会一段一顿。
      const push = (sents, joinAll) => {
        const list = (sents || []).map((x) => String(x || '').trim()).filter(Boolean)
        if (!list.length) return
        if (joinAll) { enqueueText(list.join('')); return }
        let buf = ''
        for (const s of list) {
          buf += s
          if (!chunkedOnce) { enqueueText(buf); buf = ''; chunkedOnce = true; continue }
          if (buf.length >= 80) { enqueueText(buf); buf = '' }
        }
        if (buf) enqueueText(buf)
      }

      const player = (async () => {
        let first = true
        let fails = 0
        let streamOk = !eng.streamBroken
        const markSpeaking = () => {
          if (!first) return
          first = false
          spoke = true
          eng.answerStarting = true
          clearTimeout(eng.ackTimer)
          stopAck()
          eng.phase = 'speaking'
          paint()
        }
        try {
          while (true) {
            if (!eng.on || eng.gen !== g || eng.interrupted) return
            if (!queue.length) {
              if (closed) break
              await sleep(40)
              continue
            }
            const text = queue.shift()
            const mode = speakMode()
            const cosy = mode === 'cloud' ? localCosyCfg() : null
            const useNative = mode !== 'host' && !cosy
            if (useNative) {
              markSpeaking()
              await nativeSpeak(text, g)
              continue
            }
            // 宿主路线：先走流式 PCM，边收边排进 AudioContext
            let streamed = false
            if (streamOk) {
              const ac = new AbortController()
              eng.playAbort = ac
              let started = false
              let leftover = null
              let gotBytes = 0
              try {
                const r = await fetch('/dsh-voice-call/tts-stream', {
                  method: 'POST',
                  headers: { 'content-type': 'application/json' },
                  body: JSON.stringify(cosy ? { text, speed: cosy.speed, voice: cosy.voice } : { text, speed: SPEED }),
                  signal: ac.signal,
                })
                if (r.ok && r.body) {
                  const reader = r.body.getReader()
                  try {
                    while (true) {
                      const { done, value } = await reader.read()
                      if (done) break
                      if (!eng.on || eng.gen !== g || eng.interrupted) {
                        try { ac.abort() } catch {}
                        try { reader.cancel() } catch {}
                        break
                      }
                      if (!value || !value.length) continue
                      gotBytes += value.length
                      if (!started) { started = true; markSpeaking() }
                      leftover = schedulePcm(value, leftover)
                    }
                  } finally {
                    try { reader.releaseLock() } catch {}
                  }
                }
              } catch (e) {
                if (!eng.on || eng.gen !== g || eng.interrupted) return
              }
              if (eng.playAbort === ac) eng.playAbort = null
              // 流式中途被掐断时服务端会正常结束响应：按「每字至少 0.07 秒」估算最低字节数，
              // 明显不够就当作断流，停掉已排的半截，退回整段 wav 重念这一块。
              const minBytes = Math.max(2400, Math.round(String(text || '').length * 0.07 * 24000 * 2))
              if (started && gotBytes < minBytes) {
                try { stopPlayback() } catch {}
                started = false
                leftover = null
              }
              if (started) streamed = true
            }
            if (!eng.on || eng.gen !== g || eng.interrupted) return
            if (!streamed) {
              // 流式没成（拿不到流或一个字都没排进去）→ 记住它坏了，这一段退回整段 wav
              streamOk = false
              eng.streamBroken = true
              if (cosy) {
                // 云端 cosy 的整段 wav 路线就是 App 原生播放器，照旧用它
                markSpeaking()
                await nativeSpeak(text, g)
                continue
              }
              try {
                const blob = await fetchTts(text)
                if (!eng.on || eng.gen !== g || eng.interrupted) return
                markSpeaking()
                await playOne(blob, g)
              } catch (e) {
                fails++
                if (first || fails >= 2) {
                  error = '合成失败：' + String(e && e.message || e)
                  eng.msg = error
                  paint()
                  return
                }
              }
            }
          }
          // 所有句子都排进 AudioContext 了：等最后一段真的播完再交回通话流程
          if (eng.on && eng.gen === g && !eng.interrupted) await waitAudioDrain(g)
        } finally {
          playerDone = true
        }
      })()

      const started = Date.now()
      let lastText = ''
      let lastAt = 0
      let emptyAt = 0
      while (Date.now() - started < REPLY_TIMEOUT_MS) {
        if (!eng.on || eng.gen !== g || eng.interrupted || (playerDone && !closed)) break
        const rows = answerRows()
        let cand = null
        if (rows.length) {
          const last = rows[rows.length - 1]
          if (last.key) {
            if (!before.keys.has(last.key)) cand = last
          } else if (rows.length > before.count) {
            cand = last
          }
        }
        if (cand) {
          sawReply = true
          const streaming = isStreaming(cand.el)
          const text = textOf(cand.el)
          if (!text && !streaming) {
            if (!emptyAt) emptyAt = Date.now()
            if (Date.now() - emptyAt > 1500) break
          } else {
            emptyAt = 0
          }
          if (streaming) {
            lastText = ''
            lastAt = 0
          } else if (text) {
            if (text === lastText) {
              if (Date.now() - lastAt >= STREAM_STABLE_MS) {
                const all = sentencesOf(text)
                if (all.length > emitted) {
                  push(all.slice(emitted), true)
                  emitted = all.length
                }
                break
              }
            } else {
              lastText = text
              lastAt = Date.now()
            }
          }
          if (text) {
            let end = -1
            for (let i = text.length - 1; i >= 0; i--) {
              if ('。！？!?；;\n'.indexOf(text[i]) >= 0) { end = i + 1; break }
            }
            if (end > 0) {
              const sents = sentencesOf(text.slice(0, end))
              if (sents.length > emitted) {
                push(sents.slice(emitted))
                emitted = sents.length
              }
            }
          }
        }
        await sleep(POLL_MS)
      }
      closed = true
      try { await player } catch {}
      return { sawReply, spoke, error }
    }

    // ── 收尾一轮：ASR → 提交 → 等回复 → 念 ────────────────────────

    async function finalizeUtterance() {
      if (eng.phase !== 'listening') return
      const g = eng.gen
      const to = eng.lastVoice + POST_ROLL_MS
      const from = Math.max(eng.speechStart - PRE_ROLL_MS, eng.cutBefore || 0)
      const spokenMs = eng.lastVoice - eng.speechStart
      eng.voiced = false
      eng.speechStart = 0
      eng.lastVoice = 0
      eng.cutBefore = 0
      eng.barge = 0
      eng.interrupted = false
      if (spokenMs < MIN_SPEECH_MS) return

      eng.phase = 'thinking'
      eng.msg = ''
      paint()

      clearTimeout(eng.ackTimer)
      eng.ackTimer = setTimeout(() => { playAck(g).catch(() => {}) }, ACK_DELAY_MS)

      try {
        const samples = slice(from, to)
        if (samples.length < eng.rate * 0.12) {
          clearTimeout(eng.ackTimer)
          stopAck()
          eng.phase = 'listening'
          eng.msg = '没声音'
          paint()
          return
        }
        const pcm16 = resample16k(samples, eng.rate)
        const wav = toWav(pcm16, 16000)
        try { await uploadWave(pcm16, eng.sessionId) } catch {}
        const r = await fetch('/dsh-voice-call/asr', { method: 'POST', body: wav })
        const j = await r.json().catch(() => ({ ok: false, error: '返回不是 JSON' }))
        if (!eng.on || eng.gen !== g) return
        if (!j.ok) throw new Error(j.error || '识别失败')
        const text = fixText(String(j.text || '').trim())
        if (!text) {
          clearTimeout(eng.ackTimer)
          stopAck()
          eng.phase = 'listening'
          eng.msg = '没听清'
          paint()
          return
        }
        eng.msg = text
        paint()

        const actions = eng.actions
        if (!actions) {
          clearTimeout(eng.ackTimer)
          stopAck()
          eng.phase = 'listening'
          eng.msg = '拿不到输入框'
          paint()
          return
        }
        const before = snapshotAnswers()
        const prosody = typeof j.prosody === 'string' ? j.prosody.trim() : ''
        if (prosody) {
          try {
            await fetch('/dsh-voice-call/meta', {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({ sessionId: eng.sessionId, prosody }),
            })
          } catch {}
        }
        actions.setDraft(text)
        actions.submit()

        const res = await speakReply(before, g)
        if (!eng.on || eng.gen !== g) return
        clearTimeout(eng.ackTimer)
        stopAck()
        eng.answerStarting = false
        if (eng.interrupted) return
        eng.phase = 'listening'
        eng.barge = 0
        eng.vadMuteUntil = performance.now() + 300
        eng.msg = res.error || (res.sawReply ? '' : '没等到回复')
        paint()
      } catch (e) {
        clearTimeout(eng.ackTimer)
        stopAck()
        if (!eng.on || eng.gen !== g) return
        eng.answerStarting = false
        eng.phase = 'listening'
        eng.barge = 0
        eng.vadMuteUntil = performance.now() + 300
        eng.msg = '出错：' + String(e && e.message || e)
        paint()
      }
    }

    // ── 每一块音频：VAD / 打断 ────────────────────────────────────

    function bargeIn(now) {
      eng.interrupted = true
      eng.answerStarting = false
      eng.phase = 'listening'
      eng.voiced = true
      eng.speechStart = now
      eng.lastVoice = now
      eng.cutBefore = now
      eng.barge = 0
      eng.vadMuteUntil = 0
      stopPlayback()
      stopAck()
      paint()
    }

    function onBlock(data, rate) {
      const dur = (data.length / rate) * 1000
      const t1 = performance.now()
      const t0 = t1 - dur
      eng.chunks.push({ t0, t1, data })
      const cut = t1 - KEEP_MS
      while (eng.chunks.length && eng.chunks[0].t1 < cut) eng.chunks.shift()

      let sum = 0
      for (let i = 0; i < data.length; i++) sum += data[i] * data[i]
      const rms = Math.sqrt(sum / Math.max(1, data.length))
      const db = 20 * Math.log10(rms + 1e-9)

      if (eng.phase === 'listening') {
        if (t1 < eng.vadMuteUntil) return
        if (db > VAD_DB) {
          if (!eng.voiced) {
            eng.voiced = true
            eng.speechStart = t0
          }
          eng.lastVoice = t1
          if (eng.lastVoice - eng.speechStart > MAX_UTTER_MS) {
            finalizeUtterance()
          }
        } else if (eng.voiced) {
          if (t1 - eng.lastVoice >= SILENCE_MS) {
            finalizeUtterance()
          }
        }
      } else if (eng.phase === 'speaking') {
        if (t1 >= eng.vadMuteUntil && db > BARGE_DB) {
          eng.barge++
          if (eng.barge >= BARGE_BLOCKS) bargeIn(t1)
        } else {
          eng.barge = 0
        }
      }
    }

    // ── 开 / 关 ──────────────────────────────────────────────────

    function paint() {
      if (eng.paint) eng.paint()
    }

    function setNote(text) {
      eng.note = text
      clearTimeout(eng.noteTimer)
      if (text) {
        eng.noteTimer = setTimeout(() => { eng.note = ''; paint() }, 6000)
      }
      paint()
    }

    function stopCall() {
      eng.gen++
      eng.on = false
      try { window.__dshVoiceCallActive = false } catch {}
      eng.phase = 'off'
      eng.voiced = false
      eng.speechStart = 0
      eng.lastVoice = 0
      eng.cutBefore = 0
      eng.barge = 0
      eng.interrupted = false
      eng.answerStarting = false
      eng.msg = ''
      clearTimeout(eng.ackTimer)
      stopPlayback()
      stopAck()
      stopStream()
      paint()
    }

    async function startCall(actions, sessionId) {
      if (eng.on) return
      eng.actions = actions
      eng.sessionId = sessionId || ''
      eng.gen++
      const g = eng.gen
      eng.on = true
      try { window.__dshVoiceCallActive = true } catch {}
      eng.streamBroken = false
      eng.playNextAt = 0
      eng.playSources = []
      eng.playAbort = null
      eng.phase = 'listening'
      eng.voiced = false
      eng.speechStart = 0
      eng.lastVoice = 0
      eng.cutBefore = 0
      eng.barge = 0
      eng.msg = ''
      eng.note = ''
      eng.interrupted = false
      eng.answerStarting = false
      eng.vadMuteUntil = performance.now() + 250
      paint()
      fetch('/dsh-voice-call/warm', { method: 'POST' }).catch(() => {})
      try {
        await openStream()
        if (!eng.on || eng.gen !== g) return
        preloadAck()
        eng.phase = 'listening'
        eng.vadMuteUntil = performance.now() + 200
        paint()
      } catch (e) {
        if (eng.gen !== g) return
        stopCall()
        setNote('麦克风打不开：' + String(e && e.message || e))
      }
    }

    // ── 组件：按钮/状态条挂到 document.body，别挤进输入框那一栏 ──

    function CallButton(props) {
      const actions = props.inputActions
      const sessionId = props.sessionId
      const ref = react.useRef({})

      react.useEffect(() => {
        const btn = document.createElement('button')
        btn.type = 'button'
        btn.tabIndex = -1
        btn.setAttribute('aria-label', '语音通话')
        btn.textContent = '📞 打电话'
        btn.style.cssText = [
          'position:fixed', 'right:10px', 'bottom:202px', 'z-index:2147483000',
          'min-width:72px', 'height:42px', 'border-radius:21px', 'padding:0 14px',
          'border:1px solid #2f7d5a', 'background:#2f7d5a',
          'box-shadow:0 4px 14px rgba(0,0,0,0.22)', 'color:#fff',
          'font-size:14px', 'font-weight:600', 'line-height:1.15', 'text-align:center', 'cursor:pointer',
          'user-select:none', '-webkit-user-select:none',
          'touch-action:none', '-webkit-touch-callout:none',
        ].join(';')

        const strip = document.createElement('div')
        strip.style.cssText = [
          'position:fixed', 'left:10px', 'right:10px', 'bottom:248px', 'z-index:2147483000',
          'display:none', 'align-items:center', 'min-height:30px', 'border-radius:12px',
          'padding:5px 12px', 'background:rgba(255,255,255,0.95)',
          'box-shadow:0 4px 14px rgba(0,0,0,0.12)', 'border:1px solid #e3e5e8',
          'color:#555', 'font-size:12px', 'line-height:1.35',
          'white-space:nowrap', 'overflow:hidden', 'text-overflow:ellipsis',
          'pointer-events:none', 'user-select:none', '-webkit-user-select:none',
        ].join(';')

        const tip = document.createElement('div')
        tip.style.cssText = [
          'position:fixed', 'left:16px', 'right:16px', 'bottom:252px', 'z-index:2147483000',
          'display:none', 'text-align:center', 'font-size:12px', 'color:#d64545',
          'pointer-events:none', 'white-space:pre-wrap',
        ].join(';')
        tip.textContent = eng.note || ''

        eng.paint = () => {
          const on = eng.on
          btn.textContent = on ? '📞 挂断' : '📞 打电话'
          btn.style.color = on ? '#fff' : '#fff'
          btn.style.borderColor = on ? '#d64545' : '#2f7d5a'
          btn.style.background = on ? '#d64545' : '#2f7d5a'
          strip.style.display = on ? 'flex' : 'none'
          const label = eng.phase === 'listening' ? '在听…'
            : eng.phase === 'thinking' ? '在想…'
              : eng.phase === 'speaking' ? '在说…' : ''
          strip.textContent = (label + (eng.msg ? '  ·  ' + eng.msg : '')).trim()
          tip.style.display = (!on && eng.note) ? 'block' : 'none'
          tip.textContent = eng.note || ''
        }

        const block = (e) => { try { e.preventDefault(); e.stopPropagation() } catch {} }
        const toggle = (e) => {
          block(e)
          if (eng.on) stopCall()
          else startCall(actions, sessionId)
        }
        btn.addEventListener('pointerdown', toggle)
        btn.addEventListener('touchstart', block, { passive: false })
        btn.addEventListener('contextmenu', block)
        btn.addEventListener('mousedown', block)

        document.body.appendChild(btn)
        document.body.appendChild(strip)
        document.body.appendChild(tip)

        eng.actions = actions
        eng.sessionId = sessionId || ''
        eng.paint()
        ref.current.el = btn

        const onVis = () => {
          if (document.visibilityState === 'hidden' && eng.on) {
            stopCall()
            setNote('页面切走了，通话已挂断')
          }
        }
        document.addEventListener('visibilitychange', onVis)

        return () => {
          stopCall()
          document.removeEventListener('visibilitychange', onVis)
          eng.paint = null
          eng.actions = null
          try { document.body.removeChild(btn) } catch {}
          try { document.body.removeChild(strip) } catch {}
          try { document.body.removeChild(tip) } catch {}
        }
      }, [actions, sessionId])

      return null
    }

    function apply(ctx) {
      try {
        ctx.effect(() => ctx.slots.inject('conversation.input.left', () => ctx.slots.register({
          name: 'conversation.input.left',
          id: 'dsh-voice-call',
          order: 60,
        }, CallButton)), 'voice-call: 电话按钮')
      } catch (e) { }
    }

    const module = { exports: {} }
    module.exports.apply = apply
    module.exports.inject = ['slots']
    return module.exports
  },
})
