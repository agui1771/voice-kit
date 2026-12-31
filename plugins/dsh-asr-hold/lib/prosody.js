// 从一句 16k 单声道 WAV 里提取粗略的「语气」特征，变成一行文字给 agent 读。
// 只做稳健的声学统计，不做情绪分类模型；失败也不抛。

function parseWavPcm16(buf) {
  if (!buf || buf.length < 44) return null
  if (buf.toString('latin1', 0, 4) !== 'RIFF' || buf.toString('latin1', 8, 12) !== 'WAVE') return null
  let off = 12
  let fmt = null
  let data = null
  while (off + 8 <= buf.length) {
    const id = buf.toString('latin1', off, off + 4)
    const size = buf.readUInt32LE(off + 4)
    const start = off + 8
    const end = Math.min(start + size, buf.length)
    if (id === 'fmt ' && size >= 16) {
      fmt = {
        format: buf.readUInt16LE(start),
        channels: buf.readUInt16LE(start + 2),
        rate: buf.readUInt32LE(start + 4),
        bits: buf.readUInt16LE(start + 14),
      }
    } else if (id === 'data') {
      data = { start, end }
    }
    off = start + size + (size % 2)
  }
  if (!fmt || !data) return null
  if (fmt.format !== 1 || fmt.bits !== 16) return null
  if (!fmt.channels || fmt.channels > 2 || !fmt.rate) return null
  return { ...fmt, data }
}

function median(arr) {
  if (!arr.length) return NaN
  const a = arr.slice().sort((x, y) => x - y)
  const m = a.length >> 1
  return a.length % 2 ? a[m] : (a[m - 1] + a[m]) / 2
}

/** 归一化自相关估基频。返回 Hz，失败返回 0。 */
function estimateF0(frame, sr) {
  const n = frame.length
  const minLag = Math.floor(sr / 500)
  const maxLag = Math.floor(sr / 70)
  if (n <= maxLag + 2) return 0
  let energy = 0
  for (let i = 0; i < n; i++) energy += frame[i] * frame[i]
  if (energy < 1e-6) return 0
  let bestLag = 0
  let best = 0
  for (let lag = minLag; lag <= maxLag; lag++) {
    let sum = 0
    let e1 = 0
    let e2 = 0
    const len = n - lag
    for (let i = 0; i < len; i++) {
      const a = frame[i]
      const b = frame[i + lag]
      sum += a * b
      e1 += a * a
      e2 += b * b
    }
    const corr = sum / Math.sqrt(e1 * e2 + 1e-12)
    if (corr > best) { best = corr; bestLag = lag }
  }
  if (best < 0.35 || !bestLag) return 0
  return sr / bestLag
}

export function prosodyOfWav(buf) {
  const w = parseWavPcm16(buf)
  if (!w) return null
  const sr = w.rate
  const ch = w.channels
  const n = Math.floor((w.data.end - w.data.start) / (2 * ch))
  if (n < sr * 0.15) return null
  const samples = new Float32Array(n)
  for (let i = 0; i < n; i++) {
    let s = 0
    for (let c = 0; c < ch; c++) s += buf.readInt16LE(w.data.start + (i * ch + c) * 2)
    samples[i] = s / ch / 32768
  }

  const frameLen = Math.round(sr * 0.03)
  const hop = Math.round(sr * 0.01)
  const rmsDb = []
  const f0s = []
  const voiced = []
  const frameTimes = []
  for (let off = 0; off + frameLen <= n; off += hop) {
    let sum = 0
    for (let i = 0; i < frameLen; i++) sum += samples[off + i] * samples[off + i]
    const rms = Math.sqrt(sum / frameLen)
    const db = 20 * Math.log10(rms + 1e-9)
    rmsDb.push(db)
    frameTimes.push(off / sr)
    const isV = db > -42
    voiced.push(isV)
    if (isV) {
      const f = estimateF0(samples.subarray(off, off + frameLen), sr)
      if (f > 0) f0s.push(f)
    }
  }
  if (!rmsDb.length) return null

  const durationMs = Math.round((n / sr) * 1000)
  const f0All = f0s.filter((f) => f >= 70 && f <= 500)
  const f0Med = f0All.length ? median(f0All) : NaN
  const f0P10 = f0All.length ? median(f0All.slice().sort((a, b) => a - b).slice(0, Math.max(1, Math.floor(f0All.length * 0.1)))) : NaN
  const f0P90 = f0All.length ? median(f0All.slice().sort((a, b) => a - b).slice(Math.max(0, Math.floor(f0All.length * 0.9)))) : NaN

  // 音高走向：前 1/3 与后 1/3 的中位音高
  const f0Sorted = f0All
  let trend = '平稳'
  if (f0Sorted.length >= 6) {
    // f0 序列有跳过，近似按帧序前后分
    const k = Math.floor(f0All.length / 3)
    const head = median(f0All.slice(0, k))
    const tail = median(f0All.slice(f0All.length - k))
    const pct = (tail - head) / (head || 1)
    if (pct > 0.08) trend = '往上走'
    else if (pct < -0.08) trend = '往下沉'
  }

  // 音量起伏
  const rmsMed = median(rmsDb)
  const mean = rmsDb.reduce((a, b) => a + b, 0) / rmsDb.length
  const std = Math.sqrt(rmsDb.reduce((a, b) => a + (b - mean) * (b - mean), 0) / rmsDb.length)

  // 停顿：连续低于 -42dB 且持续 >= 200ms
  let pauseMs = 0
  let pauseCount = 0
  let runStart = -1
  for (let i = 0; i < voiced.length; i++) {
    if (!voiced[i]) {
      if (runStart < 0) runStart = i
    } else if (runStart >= 0) {
      const ms = (i - runStart) * 10
      if (ms >= 200) { pauseMs += ms; pauseCount++ }
      runStart = -1
    }
  }

  // 音节/声调起伏的近似：能量包络过阈值的次数
  let nuclei = 0
  let lastOnset = -1
  let above = false
  for (let i = 0; i < rmsDb.length; i++) {
    const nowAbove = rmsDb[i] > -32
    if (nowAbove && !above) {
      if (lastOnset < 0 || i - lastOnset >= 12) nuclei++
      lastOnset = i
    }
    above = nowAbove
  }
  const voicedSec = Math.max(0.3, voiced.filter(Boolean).length * 0.01)
  const rate = nuclei / voicedSec

  const feats = {
    durationMs,
    f0Median: Number.isFinite(f0Med) ? Math.round(f0Med) : null,
    f0P10: Number.isFinite(f0P10) ? Math.round(f0P10) : null,
    f0P90: Number.isFinite(f0P90) ? Math.round(f0P90) : null,
    f0Trend: trend,
    rmsMedianDb: Math.round(rmsMed),
    rmsStdDb: Number(std.toFixed(1)),
    pauseCount,
    pauseRatio: Number((pauseMs / Math.max(1, durationMs)).toFixed(2)),
    nucleiPerSec: Number(rate.toFixed(2)),
  }

  const parts = []
  if (feats.f0Median) {
    const p = feats.f0Median
    const level = p < 120 ? '偏低' : p < 175 ? '中等' : p < 240 ? '偏高' : '很高'
    parts.push(`音高约${p}Hz（${level}，${feats.f0Trend}）`)
  }
  parts.push(feats.rmsStdDb >= 6 ? '音量起伏大' : feats.rmsStdDb >= 3 ? '音量有些起伏' : '音量平稳')
  if (feats.nucleiPerSec < 2.6) parts.push('语速偏慢')
  else if (feats.nucleiPerSec < 4.4) parts.push('语速正常')
  else parts.push('语速偏快')
  if (feats.pauseCount === 0) parts.push('几乎没停顿')
  else parts.push(feats.pauseRatio >= 0.25 ? '停顿多' : '停顿少')

  return { features: feats, descriptor: parts.join('，') }
}
