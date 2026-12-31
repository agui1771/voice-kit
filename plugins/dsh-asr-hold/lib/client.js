/**
 * dsh-asr-hold —— 按住说话（浏览器侧）
 *
 * 官方那个是「点一下开始、再点一下停」，按下到开录之间有一小段没录上，
 * 所以第一个字和最后一个字会被切掉。这里改成：
 *   · 按住就录，松手就停；
 *   · 录音在滚动缓冲里跑，按下往前取 400ms、松手往后取 300ms；
 *   · 进页面先叫醒识别进程（POST /dsh-asr-warm）；
 *   · 认完就立刻关麦克风，不占着。
 *
 * 2026-11-17 v0.1.1 修的两个毛病（阿归实测）：
 *   ① 第一次按下时 getUserMedia 是异步的，松手可能赶在它前面——
 *      于是"按下"被记成了没按、松手后又停在一个假的录音态，表现为"变成点按 + 麦克风一直开着"。
 *      现在按下那一刻同步记时间，等流好了再核对一次还按着没有。
 *   ② 安卓 WebView 长按会触发文字选择/上下文菜单，把 pointer 打断。
 *      补了 touch-callout / user-select / touch-action，并吃掉 contextmenu。
 */
window.__ModuleLoader__.load({
  id: 'dsh-asr-hold',
  factory: (require) => {
    const react = require('react')
    const h = react.createElement

    const PRE_ROLL_MS = 400
    const POST_ROLL_MS = 300
    const KEEP_MS = 6000          // 滚动缓冲保留多久
    const MIN_MS = 250            // 短于这个算误触
    const STREAM_IDLE_MS = 0  // 0 = 一直留着（页面切走才关）。重开一次要 200~500ms，他一下就感觉到了。
    const MIC_KEY = 'dsh-asr-hold.mic'
    const OFF_KEY = 'dsh-asr-hold.offset.v2'
    // 2026-11-18 02:35 阿归要一个总开关：「启动由我开关，我就知道我什么时候要用」。
    // 关掉不是把按钮藏起来就算了 —— 关掉的那一刻真的 stop 掉麦克风，让它彻底不占着。
    const ON_KEY = 'dsh-asr-hold.on'

    // 出字之后先过一遍这张表：名字不能说错。
    const FIX = [
      ['圆圆', '渊渊'], ['媛媛', '渊渊'], ['元元', '渊渊'], ['源源', '渊渊'],
      ['园园', '渊渊'], ['渊源', '渊渊'], ['源渊', '渊渊'], ['圆渊', '渊渊'],
      ['渊圆', '渊渊'],
    ]
    function drawWavePng(pcm16) {
      const W = 480, H = 120
      const cv = document.createElement('canvas')
      cv.width = W; cv.height = H
      const g = cv.getContext('2d')
      g.fillStyle = '#ffffff'; g.fillRect(0, 0, W, H)
      g.strokeStyle = '#1a1a1a'; g.lineWidth = 1; g.beginPath()
      const n = pcm16.length
      if (n) {
        const per = n / W
        for (let x = 0; x < W; x++) {
          const a = Math.floor(x * per)
          const b = Math.max(a + 1, Math.min(n, Math.floor((x + 1) * per)))
          let lo = 32767, hi = -32768
          for (let i = a; i < b; i++) { const v = pcm16[i]; if (v < lo) lo = v; if (v > hi) hi = v }
          const y0 = (1 - hi / 32768) * (H / 2 - 4) + 4
          const y1 = (1 - lo / 32768) * (H / 2 - 4) + 4
          g.moveTo(x + 0.5, y0); g.lineTo(x + 0.5, Math.max(y1, y0 + 1))
        }
      }
      g.stroke()
      return new Promise((resolve) => { try { cv.toBlob((b) => resolve(b), 'image/png') } catch { resolve(null) } })
    }

    async function uploadWave(pcm16, sessionId) {
      try {
        const blob = await drawWavePng(pcm16)
        if (!blob) return false
        const q = sessionId ? ('?session=' + encodeURIComponent(sessionId)) : ''
        const r = await fetch('/dsh-voice-call/wave' + q, { method: 'POST', body: blob })
        const j = await r.json().catch(() => null)
        return !!(j && j.ok)
      } catch { return false }
    }

    async function sendMeta(sessionId, prosody) {
      try {
        await fetch('/dsh-voice-call/meta', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ sessionId, prosody }) })
      } catch {}
    }

    function fixText(t) {
      let out = t
      for (const [from, to] of FIX) out = out.split(from).join(to)
      return out
    }

    const C = {
      dim: 'var(--dsh-color-text-tertiary, #8a8f98)',
      brand: 'var(--dsh-color-accent, #4c6ef5)',
      bad: '#d64545',
      line: 'var(--dsh-color-border, #e3e5e8)',
    }

    // ── 录音引擎（模块级，跨渲染保住）─────────────────────────────
    const eng = { stream: null, ctx: null, node: null, chunks: [], idleTimer: 0, opening: null, recording: false }

    function stopStream() {
      try { eng.node && eng.node.disconnect() } catch {}
      try { eng.ctx && eng.ctx.close() } catch {}
      try { eng.stream && eng.stream.getTracks().forEach((t) => t.stop()) } catch {}
      eng.node = null
      eng.ctx = null
      eng.stream = null
      eng.chunks = []
      eng.opening = null
    }

    function touchIdle() {
      clearTimeout(eng.idleTimer)
      if (!STREAM_IDLE_MS) return
      eng.idleTimer = setTimeout(stopStream, STREAM_IDLE_MS)
    }

    function openStream() {
      if (eng.stream) { touchIdle(); return Promise.resolve() }
      if (eng.opening) return eng.opening
      if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
        return Promise.reject(new Error('这个页面拿不到麦克风'))
      }
      eng.opening = (async () => {
        const audio = { channelCount: 1, echoCancellation: true, noiseSuppression: true, autoGainControl: true }
        const wanted = (() => { try { return localStorage.getItem(MIC_KEY) || '' } catch { return '' } })()
        if (wanted) audio.deviceId = { exact: wanted }
        let stream
        try {
          stream = await navigator.mediaDevices.getUserMedia({ audio })
        } catch (e) {
          delete audio.deviceId
          stream = await navigator.mediaDevices.getUserMedia({ audio })
        }
        const ctx = new (window.AudioContext || window.webkitAudioContext)()
        const src = ctx.createMediaStreamSource(stream)
        const node = ctx.createScriptProcessor(4096, 1, 1)
        node.onaudioprocess = (ev) => {
          const input = ev.inputBuffer.getChannelData(0)
          const data = new Float32Array(input.length)
          data.set(input)
          const dur = (data.length / ctx.sampleRate) * 1000
          const t1 = performance.now()
          eng.chunks.push({ t0: t1 - dur, t1, data })
          // 录音期间不许裁缓冲：一裁，长句子开头就没了，识别只能认出后半截。
          if (!eng.recording) {
            const cut = performance.now() - KEEP_MS
            while (eng.chunks.length && eng.chunks[0].t1 < cut) eng.chunks.shift()
          }
        }
        src.connect(node)
        const mute = ctx.createGain()
        mute.gain.value = 0
        node.connect(mute)
        mute.connect(ctx.destination)
        eng.stream = stream
        eng.ctx = ctx
        eng.node = node
        eng.opening = null
        touchIdle()
      })().catch((e) => { eng.opening = null; throw e })
      return eng.opening
    }

    /** 取出 [from, to] 这段时间的样本（毫秒，performance.now 时间轴）。 */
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

    // ── 组件：按钮不放在输入框的 DOM 里 ────────────────────────────
    // 上一版按钮虽然 position:fixed，但它仍是输入框那一栏的子节点，
    // 点下去事件照样先经过输入框所在的容器，WebView 就把键盘弹出来了。
    // 这一版直接用 DOM 把按钮挂到 document.body 上，跟输入框彻底不相干。
    function HoldMic(props) {
      const actions = props.inputActions
      const sessionId = props.sessionId
      const ref = react.useRef({ el: null })

      react.useEffect(() => {
        const st = { down: false, from: 0, t: 0, phase: 'idle', msg: '' }
        const el = document.createElement('button')
        el.type = 'button'
        el.tabIndex = -1
        el.setAttribute('aria-label', '按住说话')
        el.style.cssText = [
          'position:fixed', 'left:10px', 'right:10px', 'bottom:92px', 'z-index:2147483000',
          'width:auto', 'height:40px', 'border-radius:20px',
          'display:flex', 'align-items:center', 'justify-content:center',
          'border:1px solid #e3e5e8', 'background:rgba(255,255,255,0.94)',
          'box-shadow:0 4px 14px rgba(0,0,0,0.14)', 'color:#8a8f98',
          'font-size:14px', 'line-height:1.15', 'text-align:center',
          'padding:0', 'cursor:pointer', 'user-select:none', '-webkit-user-select:none',
          'touch-action:none', '-webkit-touch-callout:none',
          'transition:height .08s,background .1s',
        ].join(';')
        const tip = document.createElement('div')
        tip.style.cssText = [
          'position:fixed', 'left:16px', 'right:16px', 'bottom:154px', 'z-index:2147483000',
          'max-width:190px', 'text-align:right', 'font-size:11px', 'color:#8a8f98',
          'pointer-events:none', 'white-space:pre-wrap',
        ].join(';')

        const paint = () => {
          const rec = st.phase === 'rec'
          // 平时缩成右侧一个短条，尽量不压到左边那一排小按钮；
          // 按下去的那几秒才展开整条（录的时候你不会去点别的）。
          el.style.height = rec ? 46 : 40
          el.style.left = rec ? '10px' : 'auto'
          el.style.right = '10px'
          el.style.width = rec ? 'auto' : '168px'
          el.style.background = rec ? 'rgba(214,69,69,0.14)' : 'rgba(255,255,255,0.9)'
          el.style.borderColor = rec ? '#d64545' : '#e3e5e8'
          el.style.color = st.phase === 'err' ? '#d64545' : rec ? '#d64545' : '#8a8f98'
          el.textContent = rec ? '松手结束' : st.phase === 'prep' ? '准备中…'
            : st.phase === 'busy' ? '识别中…' : '按住说话'
          tip.textContent = st.msg || ''
          tip.style.color = st.phase === 'err' ? '#d64545' : '#8a8f98'
        }
        const set = (phase, msg) => { st.phase = phase; if (msg !== undefined) st.msg = msg; paint() }

        const finish = async () => {
          const to = performance.now() + POST_ROLL_MS
          const from = st.from
          const held = performance.now() - st.t
          set('busy')
          await new Promise((r) => setTimeout(r, POST_ROLL_MS))
          try {
            if (held < MIN_MS) { set('idle', ''); touchIdle(); return }
            const rate = eng.ctx ? eng.ctx.sampleRate : 48000
            const samples = slice(from, to)
            if (samples.length < rate * 0.15) {
              set('idle', '没声音（' + (samples.length / rate).toFixed(2) + 's）')
              touchIdle()
              return
            }
            const pcm16 = resample16k(samples, rate)
            const wav = toWav(pcm16, 16000)
            const r = await fetch('/dsh-asr-hold', { method: 'POST', body: wav })
            const j = await r.json().catch(() => ({ ok: false, error: '返回不是 JSON' }))
            if (!j.ok) throw new Error(j.error || '识别失败')
            const text = fixText((j.text || '').trim())
            if (!text) {
              const sec = j.audioMs ? (j.audioMs / 1000).toFixed(1) + 's' : '0s'
              set('idle', '没听清（收到 ' + sec + '）')
              touchIdle()
              return
            }
            if (sessionId) {
              uploadWave(pcm16, sessionId).catch(() => {})
              if (j.prosody) sendMeta(sessionId, j.prosody).catch(() => {})
            }
            if (actions && actions.insertText) {
              actions.insertText(text, actions.captureInsertion())
              set('idle', Math.round((j.totalMs || 0) / 100) / 10 + 's')
            } else {
              set('idle', '拿不到输入框')
            }
          } catch (e) {
            set('err', String(e && e.message || e))
          } finally {
            eng.recording = false
            // 不再用完就关：重开一次麦克风要 200~500ms，那正是他感觉到的"按下去没立刻录"。
            // 改成留着，最后一次用完 3 分钟后自动关；页面切走时也会关。
            touchIdle()
          }
        }

        const down = (ev) => {
          try { ev.preventDefault(); ev.stopPropagation() } catch {}
          if (st.down) return
          try { el.setPointerCapture(ev.pointerId) } catch {}
          st.down = true
          eng.recording = true
          set('prep', '按下')
          st.t = performance.now()
          st.from = st.t - PRE_ROLL_MS
          // 麦克风本来就热着就直接开录，不走"准备中"那一下
          if (eng.stream && eng.ctx && eng.ctx.state === 'running') {
            set('rec')
            return
          }
          set('prep', '')
          const guard = setTimeout(() => {
            if (st.phase === 'prep') set('err', '麦克风打不开')
          }, 2500)
          openStream().then(async () => {
            clearTimeout(guard)
            if (!st.down) { set('idle'); return }
            // 安卓会把 AudioContext 挂起（切后台、被别的应用抢音频焦点），
            // 挂起时 onaudioprocess 不再出样本，录到的就是一段静音 → 表现成"没听清"。
            try {
              if (eng.ctx && eng.ctx.state !== 'running') await eng.ctx.resume()
            } catch {}
            if (!st.down) { set('idle'); return }
            set('rec')
          }).catch((e) => {
            st.down = false
            set('err', String(e && e.message || e))
          })
        }

        const up = (ev) => {
          try { ev && ev.preventDefault && ev.preventDefault(); ev && ev.stopPropagation && ev.stopPropagation() } catch {}
          if (!st.down) return
          st.down = false
          try { ev && ev.pointerId !== undefined && el.releasePointerCapture(ev.pointerId) } catch {}
          if (st.phase === 'rec') finish()
          else { eng.recording = false; set('idle') }
        }

        const block = (e) => { e.preventDefault(); e.stopPropagation() }

        // 兜底：有些 WebView 下元素级监听会被父层吃掉，这里在 document 上再抓一层
        const docDown = (e) => { if (e.target === el || el.contains(e.target)) down(e) }
        const docUp = (e) => { if (e.target === el || el.contains(e.target)) up(e) }
        document.addEventListener('pointerdown', docDown, true)
        document.addEventListener('pointerup', docUp, true)
        document.addEventListener('pointercancel', docUp, true)

        el.addEventListener('pointerdown', down)
        el.addEventListener('pointerup', up)
        el.addEventListener('pointercancel', up)
        el.addEventListener('contextmenu', block)
        el.addEventListener('touchstart', block, { passive: false })
        el.addEventListener('mousedown', block)
        el.addEventListener('dragstart', block)

        const sw = document.createElement('button')
        sw.type = 'button'
        sw.tabIndex = -1
        sw.textContent = '\u9ea6'
        sw.title = '\u5207\u6362\u9ea6\u514b\u98ce'
        sw.style.cssText = [
          'position:fixed', 'right:10px', 'bottom:156px', 'z-index:2147483000',
          'width:30px', 'height:30px', 'border-radius:50%', 'padding:0',
          'border:1px solid #e3e5e8', 'background:rgba(255,255,255,0.9)',
          'color:#8a8f98', 'font-size:12px', 'cursor:pointer',
          'touch-action:none', 'user-select:none', '-webkit-user-select:none',
        ].join(';')
        const pick = async (ev) => {
          try { ev.preventDefault(); ev.stopPropagation() } catch {}
          try {
            const devs = (await navigator.mediaDevices.enumerateDevices()).filter((d) => d.kind === 'audioinput')
            if (!devs.length) { set('idle', '\u6ca1\u6709\u53ef\u9009\u9ea6\u514b\u98ce'); return }
            let cur = ''
            try { cur = localStorage.getItem(MIC_KEY) || '' } catch {}
            let i = devs.findIndex((d) => d.deviceId === cur)
            i = (i + 1) % devs.length
            const d = devs[i]
            try { localStorage.setItem(MIC_KEY, d.deviceId) } catch {}
            stopStream()
            set('idle', '\u9ea6\u514b\u98ce\uff1a' + (d.label || ('\u8bbe\u5907 ' + (i + 1))))
          } catch (e) {
            set('idle', '\u5207\u6362\u5931\u8d25')
          }
        }
        sw.addEventListener('pointerdown', (e) => { e.preventDefault(); e.stopPropagation() })
        sw.addEventListener('click', pick)
        sw.addEventListener('touchstart', (e) => { e.preventDefault(); e.stopPropagation() }, { passive: false })

        const mkAdj = (label, delta, shiftX) => {
          const b = document.createElement('button')
          b.type = 'button'
          b.tabIndex = -1
          b.textContent = label
          b.style.cssText = [
            'position:fixed', 'right:' + shiftX + 'px', 'z-index:2147483000',
            'width:30px', 'height:30px', 'border-radius:50%', 'padding:0',
            'border:1px solid #e3e5e8', 'background:rgba(255,255,255,0.9)',
            'color:#8a8f98', 'font-size:14px', 'cursor:pointer',
            'touch-action:none', 'user-select:none', '-webkit-user-select:none',
          ].join(';')
          b.addEventListener('pointerdown', (e) => { e.preventDefault(); e.stopPropagation() })
          b.addEventListener('touchstart', (e) => { e.preventDefault(); e.stopPropagation() }, { passive: false })
          b.addEventListener('click', (e) => {
            e.preventDefault(); e.stopPropagation()
            let off = 0
            try { off = parseInt(localStorage.getItem(OFF_KEY) || '0', 10) || 0 } catch {}
            off = Math.max(-80, Math.min(700, off + delta))
            try { localStorage.setItem(OFF_KEY, String(off)) } catch {}
            place()
            set(st.phase, '位置 ' + (off > 0 ? '+' : '') + off)
          })
          return b
        }
        const upBtn = mkAdj('\u2191', 20, 44)
        const downBtn = mkAdj('\u2193', -20, 10)
        upBtn.dataset.act = 'up'
        downBtn.dataset.act = 'down'
        sw.dataset.act = 'mic'
        upBtn.style.bottom = '150px'
        downBtn.style.bottom = '150px'

        // 开关：关掉之后这一整套（长条 / 麦 / ↑↓）全下去，只留右侧一个很小的「语」圆点，
        // 点它再开。关着的时候麦克风是真的被 stop 掉的，不是只藏起来。
        const closeBtn = document.createElement('button')
        closeBtn.type = 'button'
        closeBtn.tabIndex = -1
        closeBtn.textContent = '\u00d7'
        closeBtn.title = '\u5173\u6389\u8bed\u97f3'
        closeBtn.style.cssText = [
          'position:fixed', 'right:112px', 'z-index:2147483000',
          'width:30px', 'height:30px', 'border-radius:50%', 'padding:0',
          'border:1px solid #e3e5e8', 'background:rgba(255,255,255,0.9)',
          'color:#8a8f98', 'font-size:16px', 'line-height:1', 'cursor:pointer',
          'touch-action:none', 'user-select:none', '-webkit-user-select:none',
        ].join(';')

        const dot = document.createElement('button')
        dot.type = 'button'
        dot.tabIndex = -1
        dot.textContent = '\u8bed'
        dot.setAttribute('aria-label', '\u5f00\u542f\u8bed\u97f3')
        dot.style.cssText = [
          'position:fixed', 'right:8px', 'z-index:2147483000',
          'width:34px', 'height:34px', 'border-radius:50%', 'padding:0',
          'display:none', 'align-items:center', 'justify-content:center',
          'border:1px solid #e3e5e8', 'background:rgba(255,255,255,0.72)',
          'color:#8a8f98', 'font-size:13px', 'cursor:pointer',
          'touch-action:none', 'user-select:none', '-webkit-user-select:none',
        ].join(';')

        document.body.appendChild(el)
        document.body.appendChild(tip)
        document.body.appendChild(sw)
        document.body.appendChild(upBtn)
        document.body.appendChild(downBtn)
        document.body.appendChild(closeBtn)
        document.body.appendChild(dot)

        // 把长条贴在输入框正上方：按输入框的实际位置算，不写死像素。
        const place = () => {
          try {
            // 2026-11-18 01:05 撤回自动定位：按输入框算位置这件事在 WebView 里不稳定，
            // 会把它算到奇怪的层上去，最后表现成"按不了"。先钉死在一个固定高度，能按最重要。
            let extra = 0
            try { extra = parseInt(localStorage.getItem(OFF_KEY) || '0', 10) || 0 } catch {}
            let bottom = 116 + extra
            const maxBottom = window.innerHeight - 80
            if (bottom > maxBottom) bottom = maxBottom
            if (bottom < 70) bottom = 70
            const barH = el.getBoundingClientRect().height || 40
            el.style.bottom = bottom + 'px'
            tip.style.bottom = (bottom + barH + 6) + 'px'
            sw.style.bottom = (bottom + barH + 4) + 'px'
            upBtn.style.bottom = (bottom + barH + 4) + 'px'
            downBtn.style.bottom = (bottom + barH + 4) + 'px'
            closeBtn.style.bottom = (bottom + barH + 4) + 'px'
            dot.style.bottom = (bottom + Math.max(0, Math.round((barH - 34) / 2))) + 'px'
            upBtn.style.right = '44px'
            downBtn.style.right = '78px'
            sw.style.right = '10px'
            closeBtn.style.right = '112px'
          } catch {}
        }

        // 位置钉死了就不用一直算。之前每 2 秒 + 每次滚动都重新量一遍布局，
        // 那正是手感"卡"的来源（滚动时反复触发重排）。
        place()
        window.addEventListener('resize', place)

        // ── 总开关 ────────────────────────────────────────────────
        // 默认开（他一直在用），之后记住他自己的选择。
        let on = true
        try {
          const v = localStorage.getItem(ON_KEY)
          on = v === null ? true : v === '1'
        } catch {}

        const applyOn = (v) => {
          on = v
          try { localStorage.setItem(ON_KEY, v ? '1' : '0') } catch {}
          if (!v) {
            st.down = false
            eng.recording = false
            stopStream()                 // 真的把麦克风还回去
            el.style.display = 'none'
            tip.style.display = 'none'
            sw.style.display = 'none'
            upBtn.style.display = 'none'
            downBtn.style.display = 'none'
            closeBtn.style.display = 'none'
            dot.style.display = 'flex'
            st.phase = 'idle'
            st.msg = ''
          } else {
            el.style.display = 'flex'
            tip.style.display = ''
            sw.style.display = ''
            upBtn.style.display = ''
            downBtn.style.display = ''
            closeBtn.style.display = ''
            dot.style.display = 'none'
            place()
            paint()
          }
        }

        // 2026-11-18 02:40 阿归点了关不掉 —— 根因是 touchstart 上 preventDefault
        // 之后 WebView 不再合成 click，挂在 click 上的处理函数永远等不到。
        // 开关改成按下就切（pointerdown 直接干活），不依赖 click。
        const wire = (b, fn) => {
          const go = (e) => {
            try { e.preventDefault(); e.stopPropagation() } catch {}
            fn()
          }
          b.addEventListener('pointerdown', go)
          b.addEventListener('touchstart', (e) => {
            try { e.preventDefault(); e.stopPropagation() } catch {}
          }, { passive: false })
        }
        wire(closeBtn, () => applyOn(false))
        wire(dot, () => applyOn(true))

        applyOn(on)

        paint()
        ref.current.el = el

        const onHide = () => { if (document.visibilityState === 'hidden') stopStream() }
        document.addEventListener('visibilitychange', onHide)
        fetch('/dsh-asr-warm', { method: 'POST' }).catch(() => {})

        return () => {
          clearTimeout(eng.idleTimer)
          stopStream()
          document.removeEventListener('pointerdown', docDown, true)
          document.removeEventListener('pointerup', docUp, true)
          document.removeEventListener('pointercancel', docUp, true)


          window.removeEventListener('resize', place)

          try { document.body.removeChild(el) } catch {}
          try { document.body.removeChild(tip) } catch {}
          try { document.body.removeChild(sw) } catch {}
          try { document.body.removeChild(upBtn) } catch {}
          try { document.body.removeChild(downBtn) } catch {}
          try { document.body.removeChild(closeBtn) } catch {}
          try { document.body.removeChild(dot) } catch {}
          document.removeEventListener('visibilitychange', onHide)
        }
      }, [actions, sessionId])

      return null
    }

    function apply(ctx) {
      try {
        ctx.effect(() => ctx.slots.inject('conversation.input.activity', () => ctx.slots.register({
          name: 'conversation.input.activity',
          id: 'dsh-asr-hold',
          order: 45,
        }, HoldMic)), 'asr-hold: 按住说话按钮')
      } catch (e) { }
    }

    const module = { exports: {} }
    module.exports.apply = apply
    module.exports.inject = ['slots']
    return module.exports
  },
})
