#!/usr/bin/env node
/**
 * 登记声纹：从一段你自己的 WAV（16k 单声道）算出说话人嵌入，写进 voiceprint/owner.json。
 * 之后 verifyOwner / ownerGate 就能判断一段录音是不是你本人在说。
 *
 *   node enroll-voiceprint.mjs <你的录音.wav> [阈值]
 *
 * 需要 rootfs 里的 sherpa-onnx-node 与 3dspeaker 模型；
 * 模型路径可用 $VOICE_SPEAKER_MODEL 覆盖。
 */
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const DATA = process.env.VOICE_NOTES || HERE
const wavPath = process.argv[2]
if (!wavPath) { console.error('用法: node enroll-voiceprint.mjs <录音.wav>'); process.exit(1) }
if (!fs.existsSync(wavPath)) { console.error('找不到文件: ' + wavPath); process.exit(1) }

const { embed } = await import(path.join(DATA, 'voiceprint.mjs'))
const emb = embed(fs.readFileSync(wavPath))
const out = path.join(DATA, 'voiceprint/owner.json')
fs.mkdirSync(path.dirname(out), { recursive: true })
fs.writeFileSync(out, JSON.stringify({
  at: new Date().toISOString(),
  source: path.basename(wavPath),
  embedding: Array.from(emb),
}, null, 1))
console.log('已登记声纹 → ' + out)
