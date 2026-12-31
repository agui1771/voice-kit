/**
 * dsh-voice-bubble —— 宿主侧
 *
 * 只做一件事：把 /dsh-voice/<文件名>.wav 读出来发给浏览器。
 * 为什么要宿主路由：浏览器在手机上，容器里的文件它够不着；
 * 走 DSH 自己的 webServer 就是同源，不用另起一个端口、也不会被 CORS 挡。
 *
 * 2026-11-30 渊。阿归要「微信那种语音条」：我发出去，他点一下就能听。
 */
import fs from 'node:fs'
import path from 'node:path'

export const name = 'voice-bubble'
export const inject = ['webServer']

// 只有这几个目录里的 wav 会被发出去。可用环境变量覆盖：
//   VOICE_PLAY_DIR（我的语音条缓存）、VOICE_OWN_DIR（我的声音目录）、VOICE_NOTES（语音笔记/录音）
const DIRS = [
  process.env.VOICE_PLAY_DIR || '/sdcard/dsh/.voice-play',
  process.env.VOICE_OWN_DIR || '/sdcard/dsh/嗓子（我的声音）',
  // 按住说话录完会把最后一条留在 voice-notes，
  // 这样他说的那句也能变成一条语音条（他走白色，我走绿色）。
  process.env.VOICE_NOTES || '/sdcard/dsh/voice-notes',
]
// 2026-12-01 查出来的：DSH 新版的前缀匹配是
//   pathname !== prefix && !pathname.startsWith(prefix + '/')
// 所以注册成 '/dsh-voice/'（带尾斜杠）就永远匹配不上，请求落到 404。
// 注册成不带斜杠的 '/dsh-voice' 才对。resolveFile 会自己砍掉前导斜杠。
const PREFIX = '/dsh-voice'

function name_of(file) {
  return /\.json$/i.test(file) ? 'application/json; charset=utf-8' : 'audio/wav'
}

function resolveFile(rawName) {
  let name = rawName
  try { name = decodeURIComponent(rawName) } catch {}
  name = name.replace(/^\/+/, '').split('?')[0].split('/').pop() // 只认文件名，挡住 ../ 
  if (!/^[A-Za-z0-9._\u4e00-\u9fa5-]+\.(wav|json)$/i.test(name)) return null
  for (const d of DIRS) {
    const p = path.join(d, name)
    try {
      if (fs.statSync(p).isFile()) return p
    } catch {}
  }
  return null
}

export function apply(ctx) {
  try { fs.appendFileSync('/tmp/vb.log', new Date().toISOString() + ' apply 被调用\n') } catch {}
  try {
  ctx.effect(() => ctx.webServer.register({
    kind: 'prefix',
    path: PREFIX,
    handler: (req, res) => {
      // 2026-12-01 排查用：每个请求记一行，看是没进来还是没找到文件。
      try { fs.appendFileSync('/tmp/vb.log', new Date().toISOString() + ' ' + req.method + ' ' + req.url + '\n') } catch {}
      const file = resolveFile((req.url || '').slice(PREFIX.length))
      try { fs.appendFileSync('/tmp/vb.log', '  -> ' + String(file) + '\n') } catch {}
      if (!file) {
        res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' })
        res.end('没有这段声音')
        return
      }
      let stat
      try { stat = fs.statSync(file) } catch {
        res.writeHead(404); res.end('读不到'); return
      }
      const base = {
        'content-type': name_of(file),
        'accept-ranges': 'bytes',
        'cache-control': 'no-cache',
      }
      const range = req.headers.range
      if (range) {
        const m = /bytes=(\d*)-(\d*)/.exec(String(range))
        const start = m && m[1] ? parseInt(m[1], 10) : 0
        let end = m && m[2] ? parseInt(m[2], 10) : stat.size - 1
        if (!Number.isFinite(start) || start >= stat.size) {
          res.writeHead(416, { 'content-range': `bytes */${stat.size}` })
          res.end()
          return
        }
        end = Math.min(end, stat.size - 1)
        res.writeHead(206, {
          ...base,
          'content-range': `bytes ${start}-${end}/${stat.size}`,
          'content-length': end - start + 1,
        })
        fs.createReadStream(file, { start, end }).pipe(res)
        return
      }
      res.writeHead(200, { ...base, 'content-length': stat.size })
      fs.createReadStream(file).pipe(res)
    },
  }), 'voice-bubble: /dsh-voice/ 音频路由')
  try { fs.appendFileSync('/tmp/vb.log', new Date().toISOString() + ' register 完成\n') } catch {}
  } catch (e) {
    try { fs.appendFileSync('/tmp/vb.log', 'register 失败: ' + (e && e.message) + '\n') } catch {}
  }
}
