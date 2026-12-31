/**
 * dsh-voice-bubble —— 浏览器侧
 * ════════════════════════════════════════════════════════════════════
 * 干什么：把消息里的 [[voice:文件名.wav|秒数]] 换成一条微信那样的语音条，
 * 点一下就播，播的时候喇叭会动。
 *
 * 为什么这么干：
 *   DSH 的 markdown 不渲染 <audio>（试过了，出来是一行字）；
 *   消息数据结构也没给插件留「音频块」的位置。
 *   但消息内容是普通 DOM —— 像 dsh-tts 一样盯着 DOM、把标记换成控件，
 *   是代价最小、也最不容易因为 DSH 改内部结构而整个失效的办法。
 *
 * 写法：[[voice:v0.wav|3.2]]  秒数可省，省了就加载元数据再补上。
 * 音频由 dsh-voice-bubble 的宿主侧从 /dsh-voice/<文件名> 发出来（同源）。
 *
 * 2026-11-30 渊。阿归要「像微信一样，点一下就能听」。
 */
window.__ModuleLoader__.load({
  id: "dsh-voice-bubble",
  factory: (require) => {
    var module = { exports: {} };
    var exports = module.exports;

    // 热重载（DSH 的 client-hmr 会按 clientPath 的 mtime 轮询并重建）时，
    // 先把上一版挂的定时器和观察器收掉，别让两份扫描叠着跑。
    // 老版本没留 __yuanVoiceBubbleStop，收不掉也无所谓 —— 扫描是幂等的。
    try {
      if (typeof window.__yuanVoiceBubbleStop === "function") window.__yuanVoiceBubbleStop();
    } catch (e) {}

    // 一个文件名，可选一个秒数。中文文件名也认。
    var RE = /\[\[voice:([A-Za-z0-9._\u4e00-\u9fa5-]+\.wav)(?:\|([0-9.]+))?\]\]/g;
    var FLAG = "data-yuan-voice";
    var STYLE_ID = "dsh-voice-bubble-style";
    var current = null; // 正在播的那个

    function injectStyle() {
      // 热重载要换样式：先摘掉旧的，不然颜色改了也不生效。
      var old = document.getElementById(STYLE_ID);
      if (old && old.parentNode) old.parentNode.removeChild(old);
      var st = document.createElement("style");
      st.id = STYLE_ID;
      st.textContent = [
        // 颜色按微信的规矩：他自己发的绿、靠右；我发的白、靠左。
        // 2026-12-01 改：上一版反了（他白我绿）。
        ".dv-bub{display:inline-flex;align-items:center;gap:7px;box-sizing:border-box;",
        "height:38px;padding:0 12px;margin:3px 2px;border-radius:6px;",
        "background:#ffffff;color:#111;border:1px solid rgba(0,0,0,.10);cursor:pointer;user-select:none;",
        "vertical-align:middle;font-size:15px;line-height:1;position:relative;",
        "box-shadow:0 1px 0 rgba(0,0,0,.04);transition:filter .15s}",
        ".dv-bub:active{filter:brightness(.94)}",
        ".dv-bub .dv-svg{display:block}",
        ".dv-bub .dv-txt{font-variant-numeric:tabular-nums;min-width:1.4em;text-align:right}",
        ".dv-bub.playing{background:#eef6ff}",
        ".dv-bub.playing .dv-wave{animation:dvwave 1s ease-in-out infinite}",
        "@keyframes dvwave{0%,100%{opacity:.25}50%{opacity:1}}",
        ".dv-bub.err{background:#f2b8b8;border-color:#e39b9b}",
        ".dv-bub.his{background:#95ec69;border-color:transparent;box-shadow:0 1px 0 rgba(0,0,0,.06)}",
        ".dv-bub.his.playing{background:#8cdc62}",
        // 旧版客户端（页面没重载时还活着的那份）挂的是 .theirs 白底，隐藏掉，
        // 免得同一句下面出现两个语音条。新版不再产生这个类。
        ".dv-bub.theirs{display:none!important}",
        // 深色主题：别人（我）的白底换成灰，他的绿保持（微信深色也是深绿）。
        "html[data-dv-dark] .dv-bub{background:#2f2f2f;color:#eee;border-color:#4a4a4a}",
        "html[data-dv-dark] .dv-bub.playing{background:#3a3f4a}",
        "html[data-dv-dark] .dv-bub.his{background:#2f6b28;color:#f2fff0;border-color:transparent}",
        "html[data-dv-dark] .dv-bub.his.playing{background:#3a7d31}",
      ].join("");
      document.head.appendChild(st);
    }

    // App 是深色还是浅色 —— 看它自己画出来的底色，不信 prefers-color-scheme
    // （实测系统深色 + App 浅色主题时会报 dark，气泡就被染黑了）。
    function appIsDark() {
      var els = [
        document.body,
        document.documentElement,
        document.querySelector('[data-slot="conversation"]'),
        document.querySelector("#root") || document.querySelector("#app"),
      ];
      for (var i = 0; i < els.length; i++) {
        if (!els[i]) continue;
        var bg = "";
        try { bg = getComputedStyle(els[i]).backgroundColor || ""; } catch (e) {}
        var m = bg.match(/rgba?\(([^)]+)\)/);
        if (!m) continue;
        var p = m[1].split(",").map(Number);
        if (p.length > 3 && p[3] === 0) continue; // 全透明，往上找
        if (p[0] > 200 && p[1] > 200 && p[2] > 200) return false;
        if (p[0] < 70 && p[1] < 70 && p[2] < 70) return true;
      }
      return false;
    }

    function applyTheme() {
      var h = document.documentElement;
      if (appIsDark()) h.setAttribute("data-dv-dark", "");
      else h.removeAttribute("data-dv-dark");
    }

    function speakerSvg(animate) {
      var NS = "http://www.w3.org/2000/svg";
      var svg = document.createElementNS(NS, "svg");
      svg.setAttribute("class", "dv-svg");
      svg.setAttribute("viewBox", "0 0 24 24");
      svg.setAttribute("width", "19");
      svg.setAttribute("height", "19");
      var body = document.createElementNS(NS, "path");
      body.setAttribute("d", "M4 9.2v5.6h3.3L12 19V5L7.3 9.2H4z");
      body.setAttribute("fill", "currentColor");
      svg.appendChild(body);
      for (var i = 0; i < (animate ? 2 : 1); i++) {
        var arc = document.createElementNS(NS, "path");
        arc.setAttribute("d", i === 0 ? "M14.6 8.6a4.6 4.6 0 010 6.8" : "M17.3 6.4a8 8 0 010 11.2");
        arc.setAttribute("fill", "none");
        arc.setAttribute("stroke", "currentColor");
        arc.setAttribute("stroke-width", "1.9");
        arc.setAttribute("stroke-linecap", "round");
        if (animate) arc.setAttribute("class", "dv-wave");
        svg.appendChild(arc);
      }
      return svg;
    }

    function fmtDur(sec) {
      if (!sec || !isFinite(sec) || sec <= 0) return "...";
      return Math.max(1, Math.round(sec)) + "″";
    }

    function bubbleWidth(sec) {
      // 微信那套：1 秒很短，60 秒最长。这里是线性夹在 62~230px。
      var s = sec && isFinite(sec) ? sec : 3;
      return Math.max(62, Math.min(230, 62 + s * 4.2));
    }

    // his = 他自己发的（绿、靠右）；不给就是我的（白、靠左）。
    function makeBubble(name, sec, his) {
      var el = document.createElement("span");
      el.className = "dv-bub" + (his ? " his" : "");
      el.setAttribute(FLAG, name);
      el.style.width = bubbleWidth(sec) + "px";
      var txt = document.createElement("span");
      txt.className = "dv-txt";
      txt.textContent = fmtDur(sec);
      el.appendChild(speakerSvg(false));
      el.appendChild(txt);

      var src = "/dsh-voice/" + encodeURIComponent(name);

      // 秒数没给就自己问一下这个文件多长（他的录音一开始没带时长）。
      if (!(sec > 0)) {
        try {
          var probe = new Audio(src);
          probe.preload = "metadata";
          probe.addEventListener("loadedmetadata", function () {
            if (isFinite(probe.duration) && probe.duration > 0) {
              txt.textContent = fmtDur(probe.duration);
              el.style.width = bubbleWidth(probe.duration) + "px";
            }
          });
          probe.load();
        } catch (e) {}
      }

      el.addEventListener("click", function (ev) {
        ev.preventDefault();
        ev.stopPropagation();
        if (current === el && currentAudio && !currentAudio.paused) {
          currentAudio.pause();
          return;
        }
        stopCurrent();
        current = el;
        el.classList.add("playing");
        el.classList.remove("err");
        // 2026-12-01 改了取文件的方式：先 fetch 成字节，再用 blob 播。
        // 好处是拿不到的时候能在气泡上直接看见状态码，而不是只有一个叉。
        fetch(src, { credentials: "same-origin" })
          .then(function (r) {
            if (!r.ok) throw new Error("HTTP " + r.status);
            return r.arrayBuffer();
          })
          .then(function (buf) {
            var url = URL.createObjectURL(new Blob([buf], { type: "audio/wav" }));
            var a = new Audio(url);
            currentAudio = a;
            a.addEventListener("ended", function () { stopCurrent(); URL.revokeObjectURL(url); });
            a.addEventListener("error", function () {
              el.classList.remove("playing");
              el.classList.add("err");
              txt.textContent = "✕";
              current = null;
              currentAudio = null;
            });
            if (sec > 0) txt.textContent = fmtDur(sec);
            var pr = a.play();
            if (pr && pr.catch) pr.catch(function () {
              el.classList.remove("playing");
              el.classList.add("err");
              txt.textContent = "✕";
            });
          })
          .catch(function (e) {
            el.classList.remove("playing");
            el.classList.add("err");
            txt.textContent = String((e && e.message) || e).slice(0, 10);
            current = null;
            currentAudio = null;
          });
      });
      return el;
    }

    var currentAudio = null;
    function stopCurrent() {
      if (currentAudio) {
        try { currentAudio.pause(); } catch (e) {}
        currentAudio = null;
      }
      if (current) current.classList.remove("playing");
      current = null;
    }

    function replaceInTextNode(node) {
      var t = node.nodeValue;
      if (!t || t.indexOf("[[voice:") === -1) return;
      RE.lastIndex = 0;
      var m, last = 0, frag = null;
      while ((m = RE.exec(t))) {
        if (!frag) frag = document.createDocumentFragment();
        if (m.index > last) frag.appendChild(document.createTextNode(t.slice(last, m.index)));
        frag.appendChild(makeBubble(m[1], m[2] ? parseFloat(m[2]) : 0));
        last = RE.lastIndex;
      }
      if (!frag) return;
      if (last < t.length) frag.appendChild(document.createTextNode(t.slice(last)));
      if (node.parentNode) node.parentNode.replaceChild(frag, node);
    }

    function scan(root) {
      root = root || document.body;
      if (!root) return;
      var walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, {
        acceptNode: function (n) {
          var p = n.parentElement;
          if (p && (p.closest("[data-yuan-voice]") || p.closest("pre, code"))) return NodeFilter.FILTER_REJECT;
          return n.nodeValue && n.nodeValue.indexOf("[[voice:") !== -1
            ? NodeFilter.FILTER_ACCEPT
            : NodeFilter.FILTER_REJECT;
        },
      });
      var list = [];
      while (walker.nextNode()) list.push(walker.currentNode);
      for (var i = 0; i < list.length; i++) replaceInTextNode(list[i]);
    }

    var timer = null;
    function schedule() {
      if (timer !== null) return;
      timer = setTimeout(function () {
        timer = null;
        scan(document.body);
      }, 100);
    }

    // 2026-12-01：他那边的语音条。
    // 按住说话录完，宿主把最后一条写进 voice-notes/last.{wav,json}。
    // 这里每 2.5 秒看一眼：最后那几条他发的消息里，有没有一条该带语音条却没带 ——
    // 没有就补上。是"补"不是"只挂一次"，因为 React 重渲染会把我加的节点抹掉
    // （前两版就是挂上又消失，他连着说了两次"又没了"）。
    var selfNode = "data-yuan-voice-self";
    function scanUserBubbles() {
      fetch("/dsh-voice/last.json", { credentials: "same-origin" })
        .then(function (r) { return r.ok ? r.json() : null })
        .then(function (m) {
          if (!m || !m.at) return;
          var t = Date.parse(m.at);
          if (!t || Date.now() - t > 60 * 60 * 1000) return; // 一小时前的就不挂了
          // last.wav 永远指向最新那条录音，所以旧的语音条要拆掉，
          // 不然点旧气泡播的是新录的那句。
          var olds = document.querySelectorAll("[" + selfNode + "]");
          for (var j = 0; j < olds.length; j++) {
            if (olds[j].getAttribute(selfNode) !== m.at && olds[j].parentNode) {
              olds[j].parentNode.removeChild(olds[j]);
            }
          }
          var rows = document.querySelectorAll('[data-chat-flow-kind="user"]');
          if (!rows.length) return;
          var txt = (m.text || "").trim();
          var head = txt.slice(0, 6);
          // 从最后一条往前看 3 条：刚录完那条一般在末尾，偶尔后面已经跟上了我的回复。
          var from = Math.max(0, rows.length - 3);
          for (var k = rows.length - 1; k >= from; k--) {
            var row = rows[k];
            if (row.querySelector("[" + selfNode + "]")) return; // 已经挂好了
            if (head && (row.textContent || "").indexOf(head) === -1) continue;
            var holder = document.createElement("div");
            holder.setAttribute(selfNode, m.at);
            holder.style.cssText =
              "display:flex;justify-content:flex-end;width:100%;margin-top:6px";
            holder.appendChild(makeBubble("last.wav", 0, true));
            row.appendChild(holder);
            return;
          }
        })
        .catch(function () {});
    }

    function apply() {
      // 打个暗号：服务端 /tmp/vb.log 会记下这条 404，我就知道这一版客户端真的跑起来了。
      try { fetch("/dsh-voice/__boot_106__", { credentials: "same-origin" }).catch(function () {}); } catch (e) {}
      injectStyle();
      scan(document.body);
      var timers = [];
      var observer = null;
      try {
        observer = new MutationObserver(schedule);
        observer.observe(document.body, {
          childList: true,
          subtree: true,
          characterData: true,
        });
      } catch (e) {}
      // 兜底：有些消息是分块长出来的，观察器偶尔漏
      // 页面被切到后台 / 锁屏时这两条空转（整页 text node 遍历 + 每 2.5 秒一次 fetch），
      // 跳过；切回前台下一拍就会补上（MutationObserver 本来也是前台才跑）。
      timers.push(setInterval(function () { if (!document.hidden) schedule(); }, 2000));
      timers.push(setInterval(function () { if (!document.hidden) scanUserBubbles(); }, 2500));
      scanUserBubbles();
      window.__yuanVoiceBubble = {
        scan: function () { scan(document.body); },
        stop: stopCurrent,
        make: function (name, sec) { return makeBubble(name, sec); },
      };
      window.__yuanVoiceBubbleStop = function () {
        for (var i = 0; i < timers.length; i++) clearInterval(timers[i]);
        timers.length = 0;
        if (observer) { try { observer.disconnect(); } catch (e) {} }
        stopCurrent();
      };
    }

    if (document.body) apply();
    else document.addEventListener("DOMContentLoaded", apply, { once: true });

    exports.apply = apply;
    exports.inject = [];
    return module.exports;
  },
});
