#!/usr/bin/env node
/**
 * 初始化个人化数据目录：只在文件不存在时创建空表/模板，绝不覆盖已有内容。
 *
 *   node init.mjs [数据目录]
 *
 * 数据目录优先级：命令行参数 > $VOICE_NOTES > 本文件所在目录。
 * 默认安装位置（也是插件默认找的）：/sdcard/dsh/voice-notes
 */
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const DIR = process.argv[2] || process.env.VOICE_NOTES || HERE

fs.mkdirSync(path.join(DIR, 'archive'), { recursive: true })
fs.mkdirSync(path.join(DIR, 'voiceprint'), { recursive: true })

const files = [
  ['corrections.json', '[]\n'],
  ['错字库.json', '[]\n'],
  ['校验记录.jsonl', ''],
  ['云本地对照-1231.json', '[]\n'],
  ['voiceprint/owner.json', JSON.stringify({
    note: '还没登记声纹。运行 node enroll-voiceprint.mjs <你的录音.wav(16k单声道)> 生成。',
  }, null, 2) + '\n'],
]

let created = 0
for (const [rel, content] of files) {
  const p = path.join(DIR, rel)
  if (fs.existsSync(p)) { console.log('已有，跳过：' + rel); continue }
  fs.writeFileSync(p, content)
  created++
  console.log('新建：' + rel)
}
console.log(`完成：数据目录 ${DIR}，新建 ${created} 个，其余保留原样。`)
