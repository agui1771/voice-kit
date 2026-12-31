/**
 * 本地错字纠正表：把本地 ASR（SenseVoice int8）常听错的词按 corrections.json 替换。
 * 表是普通 JSON 数组 [{ from, to }]，按顺序 replace；热更新（看 mtime）。
 * 来源：同一段录音本地 vs DeepSeek 云端 ASR 的对照（蒸馏式纠错）。
 */
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

// 数据目录：优先环境变量 VOICE_NOTES，否则用本文件所在目录（整个文件夹搬走也能跑）
const HERE = path.dirname(fileURLToPath(import.meta.url))
const DATA = process.env.VOICE_NOTES || HERE
const FILE = path.join(DATA, 'corrections.json')
const ARCHIVE_DIR = path.join(DATA, 'archive')
let cache = { mtimeMs: -1, pairs: [] }

function pairs() {
  try {
    const st = fs.statSync(FILE)
    if (st.mtimeMs !== cache.mtimeMs) {
      cache = { mtimeMs: st.mtimeMs, pairs: JSON.parse(fs.readFileSync(FILE, 'utf8')) }
    }
  } catch {}
  return cache.pairs
}

/** 对识别文本做错字纠正。 */
export function correct(text) {
  let out = String(text ?? '')
  for (const p of pairs()) {
    if (p && p.from) out = out.split(p.from).join(p.to ?? '')
  }
  return out
}

/** 把一条录音归档（同名 .wav + 追加到 archive/index.jsonl），方便以后继续用云端对照蒸馏错字表。 */
export async function archiveAudio(wavBuf, text, tag = 'rec') {
  try {
    await fs.promises.mkdir(ARCHIVE_DIR, { recursive: true })
    const at = new Date().toISOString()
    const base = at.replace(/[:.]/g, '-') + '-' + tag
    await fs.promises.writeFile(path.join(ARCHIVE_DIR, base + '.wav'), wavBuf)
    await fs.promises.appendFile(path.join(ARCHIVE_DIR, 'index.jsonl'),
      JSON.stringify({ at, tag, file: base + '.wav', text }) + '\n')
  } catch {}
}
