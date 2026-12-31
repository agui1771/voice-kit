# voice-kit —— 会自己长出来的声音套件

把 DSH 里「按住说话 → 本地识别 → 错字纠正 → 云端复核 → 声音合成」这条链路，连同它的插件和可进化脚本，打成一份**可以整包复制给别人**的工具箱。

里面**不包含任何人的隐私数据**：错字表是空的、声纹没登记、key 全是占位符。所有「你的专属」都靠后面几节让使用者自己长出来。

---

## 一、包里有什么

```
voice-kit/
├── README.md                ← 你在看的这份
├── init.mjs                 ← 生成空表（不覆盖已有）
├── install.mjs              ← 复制脚本 + 装插件 + 初始化
├── enroll-voiceprint.mjs    ← 登记自己的声纹
├── correct.mjs              ← 错字纠正（热更新 corrections.json）
├── evolve.mjs               ← 错字库自进化（本地/云端对照 → 候选 → 转正）
├── cloud-check.mjs          ← 云端复核一段录音，喂给 evolve
├── voiceprint*.mjs          ← 声纹提取 / 子进程 / 客户端
├── keys.example/            ← 云端音色与 key 的占位说明
└── plugins/                 ← 5 个语音插件（cosy / call / asr-hold / bubble / tts）
```

## 二、安装

```bash
cd /sdcard/dsh/voice-kit
node install.mjs
```

它会：
1. 把脚本复制到数据目录（默认 `/sdcard/dsh/voice-notes`，**也是插件默认找的位置**）；
2. 调 `init.mjs` 只补缺的空表，已有文件原样保留；
3. 把 `plugins/` 里 5 个插件复制进当前 profile 的 `node_modules`，旧目录先备份成 `*.bak-<时间戳>`。

> 想装别的位置：`node install.mjs --target /你的/路径`，并设置环境变量 `VOICE_NOTES=/你的/路径`。
> 只演练不落盘：`node install.mjs --dry-run`。

装完重启 DSH。插件是否加载得起取决于 DSH 自身提供的能力（`webServer`、`speechToText` 等）和本机已装的模型；语音识别模型与 CosyVoice key 属于环境，不在本包内。

如果 `evolve.mjs` 要用拼音近似匹配，数据目录里需要有 `pinyin-pro`：

```bash
cd /sdcard/dsh/voice-notes && npm i pinyin-pro
```

缺了它会**降级运行**（只按字面匹配，不按拼音），并打印一行提示，不会崩。

## 三、个性化：哪些东西是「自己的」，怎么长出来

一共 6 处个人化，按需要做，不做的部分会自动跳过或降级。

### 1. 错字表 `corrections.json` —— 最适合自己长

本地 ASR 会把某些词听成同音字。表是普通 JSON 数组：

```json
[ { "from": "错误的词", "to": "正确的词" } ]
```

改完即生效（按文件 mtime 热更新，不用重启）。两种长法：

- **手动**：直接往 `corrections.json` 里加一条，最省事。
- **自动进化**：
  1. 设置 `DEEPSEEK_API_KEY`（或写进 `$HOME/.dsh/.env-launch` 的 `DEEPSEEK_API_KEY=...`）；
  2. 跑 `node cloud-check.mjs [某段录音.wav]`（不传就用 `archive/index.jsonl` 最后一条）；
  3. 它会本地识别 + 云端识别对照，写进 `校验记录.jsonl` 并自动调 `evolve.mjs`；
  4. `evolve.mjs` 把同音差异攒成候选进 `错字库.json`，出现 ≥2 次且声纹确认是本人时自动转正进 `corrections.json`；也可以随时手动 `node evolve.mjs`。

> 想更宽松/严格地转正：改 `evolve.mjs` 里 `e.count >= 2 && ownerSeen` 那行。

### 2. 声纹 `voiceprint/owner.json` —— 判断是不是本人在说

准备一段自己清晰的 WAV（16k 单声道），运行：

```bash
node /sdcard/dsh/voice-notes/enroll-voiceprint.mjs 我的录音.wav
```

它会写入 `voiceprint/owner.json`。之后 `verifyOwner` / `ownerGate` 才能用；没登记时相关判断会自动放行（skipped），不会卡住说话。
阈值默认 0.45（`voiceprint-client.mjs` / `prosody` 调用处可调）。

### 3. CosyVoice 云端音色与 key —— `$HOME/keys/`（或 `$VOICE_KEYS`）

把 `keys.example/*.example` 里的内容复制成真实文件（去掉 `.example`）填自己的：

| 文件 | 含义 | 对应音色名 |
|---|---|---|
| `cosyvoice.txt` | DashScope Bearer key | — |
| `cosyvoice_host.txt` | WebSocket 主机名 | — |
| `voice_clone_yuan.txt` | 克隆出的 voice id | `d1` |
| `voice_design2.txt` | 设计音色 2 | `d2` |
| `voice_design1.txt` | 设计音色 1 | `c` |

不想用云端：不填即可，cosy 的合成会报「未配置」，其余本地功能照常。

### 4. 说话的语气与默认音色

- `plugins/dsh-voice-cosy/lib/index.js` 里的 `D1_RHYTHM` 是 `d1` 的默认说法规矩；`pickInstruction()` 是按关键词挑语气（晚安/想你/生气/谢谢/哈哈/疑问）。
- `VOICES` 的三个名字（`d1`/`d2`/`c`）就是音色别名，想改名/加音色改这里；`voice` 参数写 `d1|自定义指令` 可临时覆盖。
- `dsh-voice-call` 里默认走 cosy 的 `d1`，想换改 `cosySynth` 与客户端 `localCosyCfg`。

### 5. 云端复核 key（只 `cloud-check` 用）

`DEEPSEEK_API_KEY`，从环境变量或 `$HOME/.dsh/.env-launch` 读取。不设就用不了云端对照，本地识别与纠正表仍可用。

### 6. 目录与路径（环境变量，全部有默认值）

| 变量 | 默认 | 作用 |
|---|---|---|
| `VOICE_NOTES` | `/sdcard/dsh/voice-notes` | 错字表/声纹/归档/录音的数据目录 |
| `VOICE_KEYS` | `$HOME/keys` | CosyVoice key 与音色 id |
| `VOICE_CALL_DIR` | `/sdcard/dsh/call-voice` | 通话页面/缓存/应答音 |
| `VOICE_PLAY_DIR` | `/sdcard/dsh/.voice-play` | 语音条可发的目录 1 |
| `VOICE_OWN_DIR` | `/sdcard/dsh/嗓子（我的声音）` | 语音条可发的目录 2 |
| `VOICE_SENSEVOICE_DIR` | `$HOME/.dsh/speech-to-text/sensevoice/models/sensevoice-onnx` | 本地识别模型 |
| `VOICE_SPEAKER_MODEL` | `$HOME/.dsh/speech-to-text/speaker/3dspeaker_speech_campplus_sv_zh-cn_16k-common.onnx` | 声纹模型 |
| `DSH_NODE_MODULES` | 本机 rootfs 的 node_modules | 供脚本 `require('sherpa-onnx-node')` |

不设这些变量时，行为与打包前这台机器上的默认路径完全一致；改名/搬家时才需要设。

## 四、验证没破坏原配置

```bash
# 语法检查（不执行）
for f in /sdcard/dsh/voice-notes/*.mjs; do node --check "$f"; done
# 只生成缺的空表，不覆盖已有
VOICE_NOTES=/tmp/voice-test node init.mjs
```

已在当前机器验证：`correct.mjs` 仍从原 `corrections.json` 读，插件默认路径不变，原数据一字未动。

---

## 五、按住说话与语音通话：实装说明

voice-kit 里有两条独立的语音输入路径，由两个插件分别负责：

| 插件 | 按钮 | 做什么 |
|---|---|---|
| `dsh-asr-hold` | 输入框旁麦克风（按住说话） | 按住录 → 松手停 → 本地识别 → 文字塞进输入框 |
| `dsh-voice-call` | 输入框旁「📞 打电话」 | 连续听 → 本地识别 → 直接送进当前会话 → 用配置的音色念出来 |

两者都走本机回环路由，不经过外网：

- `POST /dsh-asr-hold`：16k 单声道 WAV → `{text}`；`POST /dsh-asr-warm` 提前唤醒识别进程。
- `POST /dsh-voice-call/asr`：16k 单声道 WAV → `{text, prosody}`（prosody 失败不影响识别）。
- `POST /dsh-voice-call/tts`、`/tts-stream`：文字 → WAV，按文本缓存。
- `GET /dsh-voice-call/ack?n=02`：预录短应答（嗯 / 我在 / 嗯，我在 / 我看一下）。
- `POST /dsh-voice-call/warm`：预热识别 + 懒加载 TTS 模型。

### 1. 按住说话（dsh-asr-hold）

- 输入框旁边出现麦克风按钮；**按住才录，松手就停**，认完立刻关麦克风。
- 识别结果会写进输入框，不会自动发送；你可以先改字再发。
- 识别失败 / 没听清会在按钮上提示，再按一次即可。
- 页面拿不到麦克风（浏览器权限 / 非 HTTPS 场景）时会报「麦克风打不开」。
- 插件有开关，关掉时是真的 `stop` 掉麦克风，不是只把按钮藏起来。

### 2. 语音通话（dsh-voice-call）

- 点「📞 打电话」开始，首声会先播一句预录的「我在」，再进入连续听。
- 状态提示：`在听…` / `在说…` / `📞 挂断`。
- 页面切走会自动挂断（避免后台占着麦克风）。
- 说完一句会识别、带进当前会话，回复再用 TTS 念出来；识别为空时提示「没听清」并继续听。
- 语音识别用 DSH 自带的 `speechToText`（本地 SenseVoice 模型）；TTS 默认找 rootfs 里的 `tts/melo/vits-melo-tts-zh_en`（Kokoro int8 之外的替代模型路径以 `index.js` 中 `MELO_DIR` 为准）。
- TTS 模型缺失时：识别与会话仍可用，只是回复没声音；`warm` 会提前把模型加载好，减少第一句等待。

### 3. 常见问题

| 现象 | 原因 / 处理 |
|---|---|
| 按下去没立刻录 | 首次打开麦克风要 200~500ms；插件会保持麦克风热着，后续更快 |
| 变成点按 + 麦克风一直开 | 旧版 pointer 事件丢失导致；新版已在页面失焦 / 挂断时强制 `stop` |
| 按钮显示「麦克风打不开」 | 检查浏览器麦克风权限、是否被其它页面占用 |
| 识别总是不准 | 本地 ASR 对同音字会认错，往 `corrections.json` 里加纠正（见第三节） |
| 通话没声音 | 检查 TTS 模型目录、`VOICE_KEYS` 是否配了云端音色（仅 cosy 需要） |
| 通话中切走就断线 | 设计如此：页面切走自动挂断，避免后台占麦克风 |
