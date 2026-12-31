/**
 * 声纹子进程：加载 3dspeaker 模型，从 stdin 逐行收 JSON {id, wavBase64}，往 stdout 回 {id, ok, score, isOwner}。
 * 崩了只崩子进程，不影响 DSH 主进程。
 */
import fs from 'node:fs'
import path from 'node:path'
import readline from 'node:readline'
import { createRequire } from 'node:module'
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
let ownerEmb = null
try { ownerEmb = Float32Array.from(JSON.parse(fs.readFileSync(OWNER, 'utf8')).embedding) } catch {}
const ex = new sherpa.SpeakerEmbeddingExtractor({ model: MODEL, numThreads: 2, debug: 0 })

function loadWav(wavBuf) {
  const pcm = new DataView(wavBuf.buffer, wavBuf.byteOffset + 44, wavBuf.byteLength - 44)
  return Float32Array.from({ length: pcm.byteLength / 2 }, (_, i) => pcm.getInt16(i * 2, true) / 32768)
}
function similarity(a, b) {
  let d = 0, na = 0, nb = 0
  for (let i = 0; i < a.length; i++) { d += a[i] * b[i]; na += a[i] * a[i]; nb += b[i] * b[i] }
  return d / Math.sqrt(na * nb)
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity })
rl.on('line', (line) => {
  if (!line.trim()) return
  let msg
  try { msg = JSON.parse(line) } catch { return }
  try {
    if (!ownerEmb) throw new Error('声纹未登记：请先运行 enroll 登记 owner.json')
    const buf = Buffer.from(msg.wavBase64 || '', 'base64')
    const st = ex.createStream()
    st.acceptWaveform({ sampleRate: 16000, samples: loadWav(buf) })
    const score = similarity(ex.compute(st), ownerEmb)
    console.log(JSON.stringify({ id: msg.id, ok: true, score, isOwner: score >= (msg.threshold ?? 0.45) }))
  } catch (e) {
    console.log(JSON.stringify({ id: msg.id, ok: false, error: String(e && e.message || e) }))
  }
})
console.log(JSON.stringify({ ready: true }))
