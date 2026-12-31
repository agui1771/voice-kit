/**
 * 云端复核：拿一段本地归档的录音（wav）同时跑本地 SenseVoice 与 DeepSeek 云端 ASR，
 * 打印差异并追加到 /sdcard/dsh/voice-notes/校验记录.jsonl。
 * 用法：
 *   node /sdcard/dsh/voice-notes/cloud-check.mjs [wav路径]
 *   不传路径时取 /sdcard/dsh/voice-notes/archive/index.jsonl 最后一条的录音。
 * 确认云端文本正确后，把「本地错→云端对」写进 corrections.json（错字表）。
 * 只有核对可疑片段时才调用云端，不默认走云端（计费）。
 */
import fs from 'node:fs'
import path from 'node:path'
import { createRequire } from 'node:module'
import { fileURLToPath, pathToFileURL } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const DATA = process.env.VOICE_NOTES || HERE
const DSH_NODE_MODULES = process.env.DSH_NODE_MODULES
  || '/data/user/0/com.dshmobile.probe/files/probe/rootfs/opt/node-v24.22.3-linux-arm64/lib/node_modules'
const require = createRequire(path.join(DSH_NODE_MODULES, '_resolve.cjs'))
const sherpa = require('sherpa-onnx-node')

function loadEnvKey() {
  if (process.env.DEEPSEEK_API_KEY) return process.env.DEEPSEEK_API_KEY
  try {
    const t = fs.readFileSync(process.env.HOME + '/.dsh/.env-launch', 'utf8')
    const m = t.match(/DEEPSEEK_API_KEY\s*=\s*["']?([^"'\s]+)/)
    if (m) return m[1]
  } catch {}
  return ''
}

function localText(wavBuf) {
  const SV = process.env.VOICE_SENSEVOICE_DIR
    || (process.env.HOME + '/.dsh/speech-to-text/sensevoice/models/sensevoice-onnx')
  const r = new sherpa.OfflineRecognizer({
    featConfig: { sampleRate: 16000, featureDim: 80 },
    modelConfig: {
      senseVoice: { model: SV + '/model.int8.onnx', language: 'zh', useInverseTextNormalization: 1 },
      tokens: SV + '/tokens.txt', numThreads: 2, provider: 'cpu', debug: 0,
    },
  })
  const pcm = new DataView(wavBuf.buffer, wavBuf.byteOffset + 44, wavBuf.byteLength - 44)
  const samples = Float32Array.from({ length: pcm.byteLength / 2 }, (_, i) => pcm.getInt16(i * 2, true) / 32768)
  const s = r.createStream(); s.acceptWaveform({ sampleRate: 16000, samples }); r.decode(s)
  return r.getResult(s).text.trim()
}

let wav = process.argv[2]
if (!wav) {
  const lines = fs.readFileSync(path.join(DATA, 'archive/index.jsonl'), 'utf8').trim().split('\n')
  const last = JSON.parse(lines[lines.length - 1])
  wav = path.join(DATA, 'archive', last.file)
}
const key = loadEnvKey()
if (!key) { console.error('没有 DEEPSEEK_API_KEY'); process.exit(1) }
const buf = fs.readFileSync(wav)
const local = localText(buf)
const fd = new FormData()
fd.append('file', new Blob([buf], { type: 'audio/wav' }), 'recording.wav')
let cloud = ''
try {
  const r = await fetch('https://api.deepseek.com/v1/tools/asr', {
    method: 'POST', headers: { authorization: 'Bearer ' + key }, body: fd, signal: AbortSignal.timeout(60000),
  })
  const t = await r.text()
  if (!r.ok) { console.error('云端失败 HTTP ' + r.status + ' ' + t.slice(0, 200)); process.exit(2) }
  try { cloud = JSON.parse(t).text || '' } catch { cloud = t }
} catch (e) {
  console.error('云端不可用：' + e.message)
  process.exit(3)
}
console.log('文件:', wav)
console.log('本地:', local)
console.log('云端:', cloud)
let owner
try {
  const { verifyOwner } = await import(pathToFileURL(path.join(DATA, 'voiceprint.mjs')).href)
  const v = verifyOwner(buf)
  owner = { isOwner: v.isOwner, score: Number(v.score.toFixed(3)) }
  console.log('声纹:', owner.isOwner ? '阿归' : '非阿归', owner.score)
} catch {}
try {
  fs.appendFileSync(path.join(DATA, '校验记录.jsonl'),
    JSON.stringify({ at: new Date().toISOString(), file: wav, local, cloud, owner }) + '\n')
} catch {}
try {
  const { learnAll } = await import(pathToFileURL(path.join(DATA, 'evolve.mjs')).href)
  await learnAll(true)
} catch (e) { console.error('自进化失败:', e.message) }
