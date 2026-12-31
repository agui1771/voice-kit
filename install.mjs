#!/usr/bin/env node
/**
 * 把 voice-kit 装到 DSH：
 *   1. 脚本与数据模板复制到数据目录（默认 /sdcard/dsh/voice-notes）
 *   2. 初始化个人化空表（不覆盖已有）
 *   3. 插件复制到当前 profile 的 node_modules（已有同名目录先备份）
 *
 *   node install.mjs [--target /sdcard/dsh/voice-notes] [--plugins <node_modules>]
 *   node install.mjs --dry-run
 */
import fs from 'node:fs'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const args = process.argv.slice(2)
const opt = (name, def) => {
  const i = args.indexOf(name)
  return i >= 0 && args[i + 1] ? args[i + 1] : def
}
const dry = args.includes('--dry-run')
const TARGET = opt('--target', process.env.VOICE_NOTES || '/sdcard/dsh/voice-notes')
const PLUGINS = opt('--plugins',
  path.join(process.env.HOME || '/root', '.dsh/profiles/web/node_modules'))
const stamp = new Date().toISOString().replace(/[:.]/g, '-')

const files = [
  'correct.mjs', 'evolve.mjs', 'cloud-check.mjs',
  'voiceprint.mjs', 'voiceprint-worker.mjs', 'voiceprint-client.mjs',
  'init.mjs', 'enroll-voiceprint.mjs', 'package.json',
]
const pluginDirs = ['dsh-voice-cosy', 'dsh-voice-call', 'dsh-asr-hold', 'dsh-voice-bubble', 'dsh-tts']

console.log(`目标数据目录: ${TARGET}`)
console.log(`插件目录: ${PLUGINS}`)
if (dry) console.log('（dry-run，不写任何东西）')

if (!dry) fs.mkdirSync(TARGET, { recursive: true })
for (const f of files) {
  const src = path.join(HERE, f)
  const dst = path.join(TARGET, f)
  if (!fs.existsSync(src)) { console.log('源缺失，跳过：' + f); continue }
  if (dry) { console.log('将复制：' + f); continue }
  fs.copyFileSync(src, dst)
  console.log('复制：' + f)
}

if (!dry) {
  console.log('运行 init.mjs …')
  const r = spawnSync(process.execPath, [path.join(HERE, 'init.mjs'), TARGET], { stdio: 'inherit' })
  if (r.status !== 0) process.exit(r.status || 1)
}

for (const name of pluginDirs) {
  const src = path.join(HERE, 'plugins', name)
  const dst = path.join(PLUGINS, name)
  if (!fs.existsSync(src)) continue
  if (dry) { console.log('将安装插件：' + name); continue }
  fs.mkdirSync(PLUGINS, { recursive: true })
  if (fs.existsSync(dst)) {
    const bak = dst + '.bak-' + stamp
    fs.renameSync(dst, bak)
    console.log('已备份旧插件：' + bak)
  }
  fs.cpSync(src, dst, { recursive: true, dereference: true })
  console.log('安装插件：' + name)
}
console.log('完成。重启 DSH 后生效。')
