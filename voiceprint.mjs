/**
 * 本地声纹（speaker verification）：3dspeaker campplus 16k 192 维嵌入，sherpa-onnx-node。
 * 用途：判断一段录音是不是阿归本人、区分不同说话人；不改变 ASR 文本。
 */
import { createRequire } from 'node:module'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const DATA = process.env.VOICE_NOTES || HERE
const DSH_NODE_MODULES = process.env.DSH_NODE_MODULES
  || '/data/user/0/com.dshmobile.probe/files/probe/rootfs/opt/node-v24.22.3-linux-arm64/lib/node_modules'
const require = createRequire(path.join(DSH_NODE_MODULES, '_resolve.cjs'))
const sherpa = require('sherpa-onnx-node')
const MODEL = process.env.VOICE_SPEAKER_MODEL
  || (process.env.HOME + '/.dsh/speech-to-text/speaker/3dspeaker_speech_campplus_sv_zh-cn_16k-common.onnx')
const OWNER = path.join(DATA, 'voiceprint/owner.json')

let extractor
function getExtractor() {
  if (!extractor) extractor = new sherpa.SpeakerEmbeddingExtractor({ model: MODEL, numThreads: 2, debug: 0 })
  return extractor
}
function loadWav(wavBuf) {
  const pcm = new DataView(wavBuf.buffer, wavBuf.byteOffset + 44, wavBuf.byteLength - 44)
  return Float32Array.from({ length: pcm.byteLength / 2 }, (_, i) => pcm.getInt16(i * 2, true) / 32768)
}
export function embed(wavBuf) {
  const ex = getExtractor(); const st = ex.createStream()
  st.acceptWaveform({ sampleRate: 16000, samples: loadWav(wavBuf) })
  return ex.compute(st)
}
export function similarity(a, b) {
  let d = 0, na = 0, nb = 0
  for (let i = 0; i < a.length; i++) { d += a[i] * b[i]; na += a[i] * a[i]; nb += b[i] * b[i] }
  return d / Math.sqrt(na * nb)
}
/** 与已登记的阿归声纹比对，返回 { isOwner, score }。阈值默认 0.5。 */
export function verifyOwner(wavBuf, threshold = 0.5) {
  const owner = JSON.parse(fs.readFileSync(OWNER, 'utf8'))
  const score = similarity(embed(wavBuf), Float32Array.from(owner.embedding))
  return { isOwner: score >= threshold, score }
}

/** 从 WAV 头粗略估时长（秒），解析失败返回 0。 */
export function wavSeconds(wavBuf) {
  try {
    let off = 12
    let rate = 16000, ch = 1, bits = 16, dataLen = 0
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

/**
 * 声纹闸门：短于 minSeconds 的短促语气词不做判断（样本太短不可靠），
 * 够长的音频要求余弦相似度 >= threshold 才当作阿归本人在说。
 */
export function ownerGate(wavBuf, threshold = 0.45, minSeconds = 1.2) {
  const duration = wavSeconds(wavBuf)
  if (duration < minSeconds) return { allow: true, isOwner: true, score: null, duration, skipped: true }
  try {
    const v = verifyOwner(wavBuf, threshold)
    return { allow: v.isOwner, isOwner: v.isOwner, score: v.score, duration, skipped: false }
  } catch {
    return { allow: true, isOwner: true, score: null, duration, skipped: true }
  }
}
