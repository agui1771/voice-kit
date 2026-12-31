/**
 * 错字库自进化：
 *   输入：校验记录.jsonl（本地 vs 云端对照）、云本地对照-1231.json（历史对照）
 *   处理：按字对齐，找「本地/云端不同但拼音相同或极近」的片段，带上下文累积。
 *   输出：
 *     - 错字库.json：所有候选（含出现次数、来源、拼音特征）
 *     - corrections.json：出现 >=2 次的同音片段自动转正（与手工词条合并）
 * 每次云端复核后由 cloud-check.mjs 自动调用，也可手动：node evolve.mjs
 */
import fs from 'node:fs'
import path from 'node:path'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const DATA = process.env.VOICE_NOTES || HERE
const require = createRequire(import.meta.url)
let pinyin = null
for (const p of [path.join(DATA, 'node_modules/pinyin-pro'), 'pinyin-pro']) {
  try { pinyin = require(p).pinyin; break } catch {}
}
if (!pinyin) console.error('[evolve] 缺少 pinyin-pro，按拼音的近似匹配会退化；请在 voice-kit 里运行 npm i pinyin-pro')

const RECORD = path.join(DATA, '校验记录.jsonl')
const HIST = path.join(DATA, '云本地对照-1231.json')
const DB = path.join(DATA, '错字库.json')
const CORR = path.join(DATA, 'corrections.json')
const NOISE = /[，。！？、,.!?;；:：\s"'“”‘’（）()…—\-~～]/g

function clean(s) { return String(s || '').replace(NOISE, '') }
function pyChar(ch) {
  if (!pinyin) return ch.toLowerCase()
  try { return String(pinyin(ch, { type: 'array', toneType: 'none' })[0] || ch).toLowerCase() } catch { return ch.toLowerCase() }
}
function py(s) { return [...clean(s)].map(pyChar) }

/** 编辑距离对齐：返回对齐后的序列对（等长，含空串表示插入/删除）。 */
function align(a, b) {
  const n = a.length, m = b.length
  const dp = Array.from({ length: n + 1 }, () => new Uint16Array(m + 1))
  for (let i = 0; i <= n; i++) dp[i][0] = i
  for (let j = 0; j <= m; j++) dp[0][j] = j
  for (let i = 1; i <= n; i++) for (let j = 1; j <= m; j++) {
    const cost = a[i - 1] === b[j - 1] ? 0 : 1
    dp[i][j] = Math.min(dp[i - 1][j] + 1, dp[i][j - 1] + 1, dp[i - 1][j - 1] + cost)
  }
  const ops = []
  let i = n, j = m
  while (i > 0 || j > 0) {
    if (i > 0 && j > 0 && dp[i][j] === dp[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1)) {
      ops.push([a[i - 1], b[j - 1]]); i--; j--
    } else if (i > 0 && dp[i][j] === dp[i - 1][j] + 1) { ops.push([a[i - 1], '']); i-- }
    else { ops.push(['', b[j - 1]]); j-- }
  }
  return ops.reverse()
}

function similarPinyin(p, q) {
  if (!p.length || !q.length) return false
  if (p.join('') === q.join('')) return true
  const n = Math.max(p.length, q.length)
  let same = 0
  for (let i = 0; i < n; i++) {
    const x = p[i] || '', y = q[i] || ''
    if (x && (x === y || x[0] === y[0] || x.slice(0, 1) === y.slice(-1) || x.slice(-1) === y.slice(0, 1))) same++
  }
  return same / n >= 0.75
}

/** 从一对 local/cloud 文本里抽取候选纠错片段。 */
export function extractPairs(local, cloud) {
  const a = [...clean(local)], b = [...clean(cloud)]
  const ops = align(a, b)
  // 把对齐结果拼回等长索引；找出连续差异块
  const al = [], bl = [], alPy = [], blPy = []
  for (const [x, y] of ops) { al.push(x); bl.push(y) }
  const p = al.map(x => x ? pyChar(x) : '')
  const q = bl.map(x => x ? pyChar(x) : '')
  const out = []
  let i = 0
  while (i < ops.length) {
    if (ops[i][0] === ops[i][1]) { i++; continue }
    let j = i
    while (j < ops.length && ops[j][0] !== ops[j][1]) j++
    // 差异块本身长度 >=2 就用它；只错一个字时前后各带 1 个字做上下文（避免单字误伤）
    let s = i, e = j
    if (j - i < 2) { s = Math.max(0, i - 1); e = Math.min(ops.length, j + 1) }
    const from = al.slice(s, e).join(''), to = bl.slice(s, e).join('')
    const fromPy = p.slice(s, e).filter(Boolean), toPy = q.slice(s, e).filter(Boolean)
    if (from && to && from !== to && from.length >= 2 && from.length <= 30 && similarPinyin(fromPy, toPy)) {
      out.push({ from, to, pinyin: fromPy.join(' ') })
    }
    i = j
  }
  return out
}

function readJson(path, fallback) { try { return JSON.parse(fs.readFileSync(path, 'utf8')) } catch { return fallback } }

export async function learnAll(verbose = true) {
  const records = []
  try {
    for (const line of fs.readFileSync(RECORD, 'utf8').trim().split('\n')) {
      if (!line) continue
      try { const r = JSON.parse(line); if (r.local && r.cloud) records.push({ local: r.local, cloud: r.cloud, file: r.file, at: r.at, owner: r.owner }) } catch {}
    }
  } catch {}
  try {
    const { verifyOwner } = await import(path.join(DATA, 'voiceprint.mjs'))
    for (const r of readJson(HIST, [])) {
      if (!r.local || !r.cloud) continue
      let owner
      try { const v = verifyOwner(fs.readFileSync(path.join(DATA, r.file))); owner = { isOwner: v.isOwner, score: Number(v.score.toFixed(3)) } } catch {}
      records.push({ local: r.local, cloud: r.cloud, file: r.file, owner })
    }
  } catch {}
  const db = readJson(DB, [])
  const byKey = new Map(db.map(e => [e.from + '→' + e.to, e]))
  for (const r of records) {
    for (const c of extractPairs(r.local, r.cloud)) {
      const key = c.from + '→' + c.to
      let e = byKey.get(key)
      if (!e) { e = { from: c.from, to: c.to, pinyin: c.pinyin, count: 0, hits: [], status: 'candidate' }; byKey.set(key, e); db.push(e) }
      // 同一个来源音频只记一次
      const hit = e.hits.find(h => h.file === r.file)
      if (!hit) {
        e.count++
        e.hits.push({ file: r.file, at: r.at, owner: r.owner })
        e.lastAt = r.at || new Date().toISOString()
      } else if (!hit.owner && r.owner) hit.owner = r.owner
    }
  }
  fs.writeFileSync(DB, JSON.stringify(db, null, 1))

  // 转正：出现 >=2 次；或手工录入的旧词条保留
  const manual = readJson(CORR, []).filter(e => e.manual)
  const active = new Map()
  for (const e of manual) active.set(e.from + '→' + e.to, { from: e.from, to: e.to, manual: true })
  let promoted = 0
  for (const e of db) {
    // 自动转正需要：出现 >=2 次，且至少一次来自「声纹确认是阿归本人」的录音（保持专属个人）
    const ownerSeen = e.hits.some(h => h.owner && h.owner.isOwner)
    if (e.count >= 2 && ownerSeen && e.status !== 'active') { e.status = 'active'; promoted++ }
    if (e.count >= 2 && ownerSeen) active.set(e.from + '→' + e.to, { from: e.from, to: e.to, count: e.count, source: 'evolved' })
  }
  // 旧表里原本没有 manual 标记的词条，视为手工种子保留
  const old = readJson(CORR, [])
  for (const e of old) {
    const key = e.from + '→' + e.to
    if (!active.has(key) && !db.some(d => d.from === e.from && d.to === e.to)) active.set(key, { from: e.from, to: e.to, manual: true })
    else if (!active.has(key)) active.set(key, { from: e.from, to: e.to, manual: true })
  }
  const next = [...active.values()]
  fs.writeFileSync(CORR, JSON.stringify(next, null, 1))
  if (verbose) {
    console.log(`记录 ${records.length} 条 · 候选 ${db.length} 条 · 新转正 ${promoted} 条 · 生效词条 ${next.length} 条`)
    const top = db.filter(e => e.count >= 2).sort((x, y) => y.count - x.count).slice(0, 10)
    for (const e of top) console.log(`  ${e.from} → ${e.to}  (${e.count}次)`)
  }
  return { records: records.length, candidates: db.length, promoted, active: next.length }
}

if (process.argv[1] && process.argv[1].endsWith('evolve.mjs')) await learnAll(true)
