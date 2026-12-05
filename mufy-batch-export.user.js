// ==UserScript==
// @name         Mufy 批量导出聊天记录
// @namespace    https://github.com/willwefind/mufy-batch-export
// @version      1.54.0
// @description  一键把某个角色（或多个角色）的所有存档对话批量导出：打包成 ZIP、合并成一份 Markdown，或直接做成 EPUB 电子书；也能把整个「人设面具」库、和你自己创建的角色卡导出来；还能给全部角色做一次「体检」，一次性查出哪些卡没了、哪些记录空了
// @author       Ciel
// @license      AGPL-3.0-only
// @homepageURL  https://github.com/willwefind/mufy-batch-export
// @supportURL   https://github.com/willwefind/mufy-batch-export/issues
// @downloadURL  https://raw.githubusercontent.com/willwefind/mufy-batch-export/main/mufy-batch-export.user.js
// @updateURL    https://raw.githubusercontent.com/willwefind/mufy-batch-export/main/mufy-batch-export.user.js
// @match        https://chat.mufy.ai/*
// @grant        none
// @run-at       document-idle
// ==/UserScript==

/*
 * 两种用法：
 *   1) 装了 Tampermonkey：把本文件拖进去 / 新建脚本粘贴保存，刷新 mufy 的聊天页面，
 *      左下角会出现「⬇ 批量导出」按钮。
 *   2) 不想装插件：在 mufy 的聊天页面按 F12 打开控制台，把本文件整段粘进去回车，
 *      同样会出现那个按钮（关掉标签页就没了，下次再粘一遍）。
 *
 * 只碰你自己的账号数据，不发任何东西到第三方；导出文件直接走浏览器下载。
 * ⚠️ 唯一会「写」你 mufy 账号的是 v1.53 的「自动载入」（面板上可以取消勾选）：
 *    存档只剩摘要时替你点「载入」，导完再把当前聊天切回去（会多一条备注写明可删的存档）。
 *
 * 🔞 面向成年用户。请勿向未成年人传播本工具或站点地址。
 */

(function () {
  'use strict';

  if (window.__mufyExporter) { window.__mufyExporter.open(); return; }

  // 面板标题上显示的版本号。
  // 🔴 2026-08-10 栽过一次：只改了上面的 @version，**面板里那个数字是手写的、没跟着改** ——
  //    用户装好了新版，面板却还写着旧版号，于是所有人（包括我）都以为"更新没生效"，
  //    去查缓存、查装了两份、查扩展缓存，全查错了方向。**用户看到的版本号才是他的事实。**
  //    现在只留这一处，并且 make-public.py 会校验它和 @version 一致，不一致直接构建失败。
  const VERSION = '1.54.0';

  // ---------- 基础工具 ----------
  const ORIGIN = location.origin;
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const token = () => localStorage.getItem('mufy-token') || '';
  const short = (p) => p.split('?')[0];

  // ---------- 登录态 ----------
  // ⚠️ mufy 的 token 只活 15 分钟。一次完整导出可能跑好几分钟，
  //    所以每次请求前都确认一遍，快到期就提前换新的。

  function jwtExpMs(t) {
    try {
      const p = JSON.parse(atob(t.split('.')[1].replace(/-/g, '+').replace(/_/g, '/')));
      return (p.exp || 0) * 1000;
    } catch (e) {
      return 0;
    }
  }

  async function refreshToken() {
    const res = await fetch(ORIGIN + '/api/users/refresh', {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + token(), 'Content-Type': 'application/json' },
      credentials: 'include',
    });
    const fail = '续不上登录态了，请刷新一下 mufy 页面（必要时重新登录）再试。';
    if (!res.ok) throw new Error(fail + '（HTTP ' + res.status + '）');
    const j = await res.json();
    const t = j && j.data && j.data.token;
    if (!t) throw new Error(fail);
    localStorage.setItem('mufy-token', t); // 写回去，页面本身也跟着用新的
    return t;
  }

  // 剩余不足 2 分钟就提前换
  async function ensureToken() {
    const t = token();
    const exp = jwtExpMs(t);
    if (!t || !exp || exp - Date.now() < 120000) return await refreshToken();
    return t;
  }

  // 401 → 换 token 重来；5xx / 429 / 断网 → 退避重试（真遇到过 503）
  // 传了 body 就走 POST（面具接口只认 POST，聊天那几个接口都是 GET）
  // tries：调用方可以压低重试次数。默认 4 次是给「导出」那条路的——它宁可多等也别少拿。
  // 但**探测**类的请求不一样：被删掉的卡是每次都 500（那是接口的答复，不是抖动），
  // 默认那套退避会为每一个被删的角色白等 7 秒，几百个角色的体检里这笔账很可观。
  // method：有 body 时默认 POST；改存档备注那一个接口要 PUT（跟 mufy 前端一致）。
  async function api(path, body, tries, method) {
    const MAX = tries || 4;
    let last = '';
    for (let i = 0; i < MAX; i++) {
      const t = await ensureToken();
      let res;
      try {
        const init = { headers: { Authorization: 'Bearer ' + t }, credentials: 'include' };
        if (body !== undefined) {
          init.method = method || 'POST';
          init.headers['Content-Type'] = 'application/json';
          init.body = JSON.stringify(body);
        }
        res = await fetch(ORIGIN + path, init);
      } catch (e) {
        last = '网络错误 ' + e.message;
        await sleep(900 * (i + 1));
        continue;
      }

      if (res.status === 401) {
        last = 'HTTP 401';
        await refreshToken(); // 换不到就直接抛，让她去刷新页面
        await sleep(300);
        continue;
      }
      if (res.status === 429 || res.status >= 500) {
        last = 'HTTP ' + res.status;
        await sleep(1200 * (i + 1));
        continue;
      }
      if (res.status === 403) {
        // 403 不是「没登录」（那是 401），是「认得你但这次不让过」。
        // 实际见过的两类：①站点前面的防护（Cloudflare 之类）把请求当成机器人——
        // 连太快、开了加速器/代理、网络环境异常都可能触发；②这个资源你的账号确实没权限。
        throw new Error(
          short(path) + ' → HTTP 403（被拒绝）。常见原因：① 站点的防护把请求当成了机器人' +
          '（关掉加速器/VPN、换个网络、等几分钟再试）；② 这个角色或资源你的账号没有权限看。'
        );
      }
      if (!res.ok) throw new Error(short(path) + ' → HTTP ' + res.status);

      const json = await res.json();
      if (json.code && json.code !== 200) throw new Error(short(path) + ' → ' + (json.reason || json.code));
      return json.data;
    }
    throw new Error(short(path) + ' → 重试 ' + MAX + ' 次仍失败（' + last + '）');
  }

  const qs = (k) => new URLSearchParams(location.search).get(k);

  // 截断但别把 emoji 从中间劈开。JS 的字符串是 UTF-16，emoji 占两个码元（代理对），
  // slice 正好切在中间会留下半个字符，后面 encodeURI 直接抛 "URI malformed"。
  // （实测被这个咬过：207 个角色里有 2 个因此整个导出失败。）
  function cut(s, n) {
    let out = String(s).slice(0, n);
    if (out.length && /[\uD800-\uDBFF]/.test(out[out.length - 1])) out = out.slice(0, -1);
    return out;
  }

  // 目录页里的链接。万一还是撞上落单代理，别让一个文件名毁掉整个角色的导出。
  function linkTarget(name) {
    try {
      return encodeURI(name);
    } catch (e) {
      return encodeURI(String(name).replace(/[\uD800-\uDFFF]/g, ''));
    }
  }

  // Windows 文件名安全化
  // 🔴🔴 「文件名是 A 角色、内容却是 B 角色」这个 bug v1.20 修过一次，但只修了**一次运行之内**：
  //    usedStems 是 per-run 的，一关面板就没了；而 EPUB 的文件名为了书架好看
  //    **连时间戳都不带**（ZIP 带）。于是两个「洗完之后同名」的角色**分两次单独导**时，
  //    第二本会被浏览器存成「xxx (1).epub」——谁拿到正名取决于下载先后，名实又对不上了。
  //    （用户在 v1.38 上仍然报到这个症状。）
  //    所以把「这个文件名归哪个 characterId」记在 localStorage 里，跨次也认得出来。
  const NAME_OWNER_KEY = 'mufyx-name-owner';
  const NAME_OWNER_MAX = 2000;            // 别让它无限长
  function nameOwners() {
    try { return JSON.parse(localStorage.getItem(NAME_OWNER_KEY) || '{}') || {}; } catch (e) { return {}; }
  }
  function rememberName(safe, id) {
    if (!safe || !id) return;
    try {
      const m = nameOwners();
      if (m[safe] === id) return;
      m[safe] = id;
      const keys = Object.keys(m);
      if (keys.length > NAME_OWNER_MAX) for (const k of keys.slice(0, keys.length - NAME_OWNER_MAX)) delete m[k];
      localStorage.setItem(NAME_OWNER_KEY, JSON.stringify(m));
    } catch (e) {}
  }

  function safeName(s) {
    return cut(String(s || '未命名').replace(/[\\/:*?"<>|\r\n\t]/g, '_').replace(/\s+/g, ' ').trim(), 60);
  }

  function stamp(d) {
    const t = d instanceof Date && !isNaN(d) ? d : new Date();
    const p = (n) => String(n).padStart(2, '0');
    return `${t.getFullYear()}${p(t.getMonth() + 1)}${p(t.getDate())}-${p(t.getHours())}${p(t.getMinutes())}`;
  }

  const mb = (n) => (n / 1048576).toFixed(2) + ' MB';

  // 面板日志的出口。downloadBlob 在很深的地方被调用，拿不到 run() 里的 report，
  // 所以留一个模块级的出口，run() 开跑时把它接上。
  let logSink = null;
  const say = (m) => { if (logSink) logSink(m); };

  // ⚠️ 这里原来是「下载完 8 秒就 URL.revokeObjectURL()」。8 秒定得偏激进——
  //    FileSaver.js 这类库普遍留 40 秒以上，理由是浏览器把 blob 写进磁盘要时间，
  //    URL 提前注销有可能让还没写完的下载失败。
  //    ⚠️ **这是隐患，不是已证实的病因**：有用户反馈「脚本说完成了、下载列表里却没有文件」，
  //    这条是嫌疑之一（另两个嫌疑：浏览器的自动下载策略静默拦截、下载目录失效），
  //    截至改动时还没拿到能定案的现场信息。别把它当成已经查实的根因去引用。
  //
  // 现在不再定时注销：生成过的文件留在面板上可以手动再存一次。
  // 手动点是**用户手势**，浏览器基本不拦；自动触发的下载才会被
  // 「是否允许下载多个文件」那条策略掐掉，而且掐得没有任何提示。
  const RECENT_MAX = 8;
  const RECENT_MAX_BYTES = 64 * 1024 * 1024; // 兜底也不能把她的内存吃光
  const recentFiles = [];

  // ⚠️ 连 blob 本身一起留着不额外占内存：createObjectURL 本来就把它钉住了，
  //    revoke 之前都不会被回收。留个引用才能走「📤 分享」那条路（Web Share 要 File，不认 URL）。
  function rememberFile(name, url, size, blob) {
    recentFiles.push({ name, url, size, blob });
    let total = recentFiles.reduce((n, f) => n + f.size, 0);
    // 至少留一个，其余按「条数」和「总字节」两个上限一起淘汰
    while (recentFiles.length > 1 && (recentFiles.length > RECENT_MAX || total > RECENT_MAX_BYTES)) {
      const old = recentFiles.shift();
      URL.revokeObjectURL(old.url);
      total -= old.size;
    }
    renderRecent();
  }

  // 这个文件能不能走系统分享面板。
  // 🔴 必须**逐个文件**探，不能只探一次浏览器：Chrome 对可分享的文件类型有白名单，
  //    同一台机器上 .md 能分享、.zip 未必能。探不过就不画那个按钮 —— 宁可没有，
  //    也别摆一个点了没反应的按钮（这一整批修的就是"点了没反应"）。
  function shareableFile(f) {
    if (!f.blob || !navigator.share || !navigator.canShare) return null;
    try {
      const file = new File([f.blob], f.name, { type: f.blob.type || 'application/octet-stream' });
      return navigator.canShare({ files: [file] }) ? file : null;
    } catch (e) {
      return null;
    }
  }

  // 🔴 2026-08-12 用户报：自动下载没出现，**点「⬇ 手动保存」也一点反应都没有**。
  //    README 里原本写着「手动点属于用户操作，浏览器基本不会拦」—— 这位用户就是反例，
  //    那句话已经收回。已知能让 `<a download>` 整个哑掉的情况：
  //      · 微信 / QQ / 小红书这类 App 内置浏览器（WebView）根本不给下载；
  //      · 迅雷 / IDM 之类下载器扩展把点击抢走，而它们接不住 blob: 链接；
  //      · 这个站的下载权限被设成了「阻止」。
  //    所以同一份文件给三条出路，被拦的是哪个动作就换一个：
  //      ⬇ 存   —— 老路（`<a download>`）
  //      📤 分享 —— 系统分享面板（手机上最管用：能直接存进「文件」或发给自己）
  //      ↗ 打开 —— 新标签页，不带 download 属性，绕开"下载"这个动作本身
  function renderRecent() {
    const box = panel && panel.querySelector('#mufyx-recent');
    if (!box) return;
    box.textContent = '';
    if (!recentFiles.length) return;
    const tip = document.createElement('div');
    tip.className = 'rt';
    tip.textContent = `下载列表里没有？点下面这些手动保存（留最近 ${recentFiles.length} 个）：`;
    box.appendChild(tip);

    // 分享失败时的说明落在这里，别只写进日志（日志可能已经滚很远了）
    const note = document.createElement('div');
    note.className = 'ns';

    for (const f of [...recentFiles].reverse()) {
      const row = document.createElement('div');
      row.className = 'fr';

      const a = document.createElement('a');
      a.className = 'dl';
      a.href = f.url;
      a.download = f.name;
      a.textContent = `⬇ ${f.name}　${mb(f.size)}`;
      row.appendChild(a);

      const file = shareableFile(f);
      if (file) {
        const b = document.createElement('button');
        b.className = 'alt';
        b.textContent = '📤 分享';
        b.onclick = () => {
          note.textContent = '';
          // 点击本身就是用户手势，同步调用才算数
          navigator.share({ files: [file] }).catch((e) => {
            if (e && e.name === 'AbortError') return;   // 自己点了取消，不是错
            note.textContent = `分享没成功：${(e && e.message) || e}。试试左边的 ⬇ 或右边的 ↗。`;
          });
        };
        row.appendChild(b);
      }

      const o = document.createElement('a');
      o.className = 'alt';
      o.href = f.url;
      o.target = '_blank';
      o.rel = 'noopener';
      o.textContent = '↗ 打开';
      row.appendChild(o);

      box.appendChild(row);
    }

    const hint = document.createElement('div');
    hint.className = 'rt hint';
    hint.textContent =
      '「↗ 打开」是最后的退路：它在新标签页里打开这个文件，存下来的文件名可能变成一串乱码，自己改回来就行。'
      + '　上面这些都点了没反应＝这个浏览器不给下载（在微信/QQ 里打开的网页最常见，'
      + '或者装了迅雷/IDM 这类下载器扩展）——换成手机自带的浏览器、或者用电脑重导一次最稳。';
    box.appendChild(hint);
    box.appendChild(note);
  }

  // ---------- 别让屏幕熄 ----------
  // 手机上导一批角色要跑很久，中途息屏 / 切后台，系统就会把这个标签页回收掉，
  // 导出当场断（有安卓用户反馈「息屏几次之后直接被踢出去，下载好的也没了」）。
  // Wake Lock 能挡住「屏幕自动熄灭」，但**挡不住用户手动锁屏或切走**——
  // 那两种情况下锁会被系统自动释放，所以回到前台时要重新申请。
  let wakeLock = null;

  async function acquireWakeLock(report) {
    if (!navigator.wakeLock) {
      if (report) report('  （这个浏览器不支持「保持屏幕常亮」，导出期间请别让屏幕熄。）');
      return;
    }
    try {
      wakeLock = await navigator.wakeLock.request('screen');
      wakeLock.addEventListener('release', () => { wakeLock = null; });
      if (report) report('  已请求保持屏幕常亮，导出期间别切到别的 App。');
    } catch (e) {
      // 页面不可见时申请会抛，不是致命问题，别打断导出
      if (report) report(`  （没能保持屏幕常亮：${e.message}。请别让屏幕熄。）`);
    }
  }

  function releaseWakeLock() {
    try { if (wakeLock) wakeLock.release(); } catch (e) {}
    wakeLock = null;
  }

  // 回到前台就补回来（息屏/切走的时候系统已经把它释放了）
  const onVisibleReacquire = () => {
    if (document.visibilityState === 'visible' && !wakeLock) acquireWakeLock(null);
  };

  let downloadCount = 0; // 这一轮到底真的产出了几个文件
  // 这一轮有没有撞上「卡取不到」的角色 —— 结尾那句话要跟着改，
  // 否则会把人往「是不是会员过期了」那个错误方向带（真发生过）。
  let sawCardMissing = false;

  function downloadBlob(filename, blob) {
    downloadCount += 1;
    const url = URL.createObjectURL(blob);
    // 先把文件名和大小记进日志再点 —— 以后有人反馈「说完成了却没文件」，
    // 一看日志就知道是「压根没生成」还是「生成了但浏览器没收下」。
    say(`  ⬇ ${filename}　${mb(blob.size)}`);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    rememberFile(filename, url, blob.size, blob);
    // 🔴 2026-08-12 安卓用户报：「前几个角色都弹了下载，后面这几个就不弹了，
    //    下载列表里只有最早那两个。」—— 这是浏览器的「自动下载多个文件」策略，
    //    第一个是用户点「开始导出」带出来的、算手势，从第二个起就归它管了，
    //    **而且拦得没有任何提示**。所以话要在这个当口说（事后说没用）。
    if (downloadCount === 2) {
      say('  ⚠️ 从第二个文件起，浏览器可能会问「是否允许下载多个文件」——**一定要点允许**。');
      say('     如果它没问、而下载列表停在前一两个：就是被静默拦了（安卓上最常见）。');
      say('     去浏览器的「网站设置 → 自动下载」把这个站设成允许，再导一次；');
      say('     或者用面板底下那排「⬇ 手动保存」把已经做好的补存下来。');
    }
  }

  // 安卓（和 Windows 上一些老编辑器）看 .md 时会**自己猜编码**，猜成 GBK 中文就全是乱码。
  // 猜得准不准跟文件内容有关，所以会出现「同一批导出，有的正常有的乱码」。
  // 加个 UTF-8 BOM 就是明着告诉它别猜。
  // ⚠️ **只给 .md 和 .txt 加**：JSON 带 BOM 会让 `JSON.parse` / Python 的 `json.loads` 直接报错
  //    （`make-epub.py` 和网页阅读器读的就是 `_原始数据.json`），EPUB 里的 XHTML 也不要。
  //    体检报告是 .txt，Windows 记事本和安卓的文本查看器同样会自己猜编码，所以一并加上。
  const BOM = '\uFEFF'; // 写成转义：源码里别放不可见字符，会被编辑器/脚本悄悄吃掉 // 写成转义，别在源码里放不可见字符——会被编辑器/脚本悄悄吃掉
  const wantsBom = (name) => /\.(md|txt)$/i.test(name || '');
  const withBom = (name, text) =>
    wantsBom(name) && !String(text).startsWith(BOM) ? BOM + text : text;

  const download = (filename, text) =>
    downloadBlob(filename, new Blob([withBom(filename, text)], { type: 'text/plain;charset=utf-8' }));

  // ---------- ZIP（不依赖任何外部库） ----------
  // 压缩用浏览器原生 CompressionStream('deflate-raw')；没有就退回不压缩存储。

  const CRC_TABLE = (() => {
    const t = new Uint32Array(256);
    for (let i = 0; i < 256; i++) {
      let c = i;
      for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
      t[i] = c >>> 0;
    }
    return t;
  })();

  function crc32(buf) {
    let c = 0xffffffff;
    for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  }

  async function deflateRaw(bytes) {
    if (typeof CompressionStream === 'undefined') return null;
    try {
      const stream = new Blob([bytes]).stream().pipeThrough(new CompressionStream('deflate-raw'));
      return new Uint8Array(await new Response(stream).arrayBuffer());
    } catch (e) {
      return null;
    }
  }

  // DOS 时间戳，好让资源管理器里按日期排得出来
  function dosDT(d) {
    const t = d instanceof Date && !isNaN(d) && d.getFullYear() >= 1980 ? d : new Date(1980, 0, 1);
    return {
      date: ((t.getFullYear() - 1980) << 9) | ((t.getMonth() + 1) << 5) | t.getDate(),
      time: (t.getHours() << 11) | (t.getMinutes() << 5) | Math.floor(t.getSeconds() / 2),
    };
  }

  // files: [{ name, text | bytes, date, store }]
  //   bytes = 已经是 Uint8Array 的二进制（封面 PNG 走这条）
  //   store = 强制不压缩。EPUB 的 mimetype 必须是第一个条目且不压缩，否则很多阅读器不认。
  //  ⚠️ 这里的建议以前是写死的三句，结果对两种人是错的（2026-08-10 用户报上来的）：
  //     · 导 **EPUB** 的人——EPUB 本身就是个 zip，走的也是这个函数，
  //       可它**根本不产出 JSON**，"取消勾选附带 JSON"对他毫无作用；
  //     · **已经填过分批**的人——还劝他"填成 20"是让他往回走。
  //     所以现在传 opts 进来，看人下菜。
  async function makeZip(files, onProgress, mime, opts) {
    // 体量太大就先打个招呼。有用户在 Safari 上导一个 352 段存档的角色时遇到：
    // 日志显示导出完毕，**页面却自己刷新了一下**，然后什么文件都没有。
    // 那不是刷新，是标签页被系统回收后重载了——页面一没，blob 跟着没，
    // 连「⬇ 手动保存」都救不回来。所以这话必须在开跑前说，事后说没用。
    const bulk = files.reduce((n, f) => n + (f.text ? f.text.length : 0), 0);
    if (bulk > 8e6) {
      const o = opts || {};
      say(`  ⚠️ 这一包很大（约 ${(bulk / 1e6).toFixed(1)}M 字）。手机浏览器可能扛不住。`);
      say('     症状是「显示导出完毕、页面自己刷新了一下、然后没有文件」＝标签页被系统回收了。');
      // 分批切的是**段数**，切不开"单段特别长"。段数已经到底时再劝人调小是耍人。
      if (o.chunk) {
        say(`     你已经填了「每包最多 ${o.chunk} 段」。还能再调小就调（比如 ${Math.max(1, Math.floor(o.chunk / 2))}）；`);
        say('     ⚠️ 但如果这个角色本来就只有一两段，那就已经到底了 ——');
        say('     **分批切的是「段数」，切不开「一整段特别长」这种**，再填小也没用。');
      } else {
        say('     建议：先把面板上的「每包最多多少段对话」填成 20 再导一次（这是最有效的一招）。');
      }
      if (o.json && o.shape !== 'epub') {
        say('     还可以取消勾选「附带 JSON 完整备份」（那份通常占一半以上）。');
      } else if (o.shape === 'epub') {
        // 别让人去关一个在这条路上根本不存在的开关
        say('     （你导的是电子书，本来就不带 JSON，去关那个勾选没有用。）');
      }
      say('     以上都到头了就**用电脑导这个角色** —— 桌面浏览器的内存额度宽得多，这是最稳的。');
    }

    const enc = new TextEncoder();
    const parts = [];
    const central = [];
    let offset = 0;

    for (let i = 0; i < files.length; i++) {
      const f = files[i];
      const nameBytes = enc.encode(f.name);
      // withBom 只对 .md / .txt 生效；.json、.jsonl 和 EPUB 内部的 xhtml/opf/ncx 一律不加
      // （包里目前没有 .txt —— 体检报告是直接下载的，不进包）
      const raw = f.bytes ? f.bytes : enc.encode(withBom(f.name, f.text));
      // 🔴 编码完立刻把源数据放掉。几百段对话的 Markdown 加上那份完整 JSON 会一直
      //    压在堆里，和压缩产物同时存在 —— 峰值能把标签页顶崩。
      //    有用户在 Safari 上导一个 352 段存档的角色时遇到过：日志显示导出完毕，
      //    **页面却自己刷新了一下**，然后什么文件都没有。那不是刷新，
      //    是系统把这个标签页杀掉后重载了；页面一重载，blob 跟着没，
      //    连 v1.14 那个「手动保存」兜底都救不回来。
      //    调用方在 makeZip 之后不再读 text/bytes（emit / emitMasks / emitCards 都是先建后打包）。
      f.text = null;
      f.bytes = null;
      const crc = crc32(raw);
      const { date, time } = dosDT(f.date);

      let method = 0;
      let body = raw;
      if (!f.store) {
        const packed = await deflateRaw(raw);
        if (packed && packed.length < raw.length) { method = 8; body = packed; }
      }

      const lh = new Uint8Array(30 + nameBytes.length);
      const dv = new DataView(lh.buffer);
      dv.setUint32(0, 0x04034b50, true);
      dv.setUint16(4, 20, true);
      dv.setUint16(6, 0x0800, true); // 文件名按 UTF-8 解，中文名才不会乱码
      dv.setUint16(8, method, true);
      dv.setUint16(10, time, true);
      dv.setUint16(12, date, true);
      dv.setUint32(14, crc, true);
      dv.setUint32(18, body.length, true);
      dv.setUint32(22, raw.length, true);
      dv.setUint16(26, nameBytes.length, true);
      dv.setUint16(28, 0, true);
      lh.set(nameBytes, 30);

      parts.push(lh, body);
      central.push({ nameBytes, crc, csize: body.length, usize: raw.length, method, date, time, offset });
      offset += lh.length + body.length;

      if (onProgress && i % 5 === 0) onProgress(i + 1, files.length);
    }

    let cdSize = 0;
    const cd = [];
    for (const c of central) {
      const h = new Uint8Array(46 + c.nameBytes.length);
      const dv = new DataView(h.buffer);
      dv.setUint32(0, 0x02014b50, true);
      dv.setUint16(4, 20, true);
      dv.setUint16(6, 20, true);
      dv.setUint16(8, 0x0800, true);
      dv.setUint16(10, c.method, true);
      dv.setUint16(12, c.time, true);
      dv.setUint16(14, c.date, true);
      dv.setUint32(16, c.crc, true);
      dv.setUint32(20, c.csize, true);
      dv.setUint32(24, c.usize, true);
      dv.setUint16(28, c.nameBytes.length, true);
      dv.setUint32(42, c.offset, true);
      h.set(c.nameBytes, 46);
      cd.push(h);
      cdSize += h.length;
    }

    const eocd = new Uint8Array(22);
    const dv = new DataView(eocd.buffer);
    dv.setUint32(0, 0x06054b50, true);
    dv.setUint16(8, central.length, true);
    dv.setUint16(10, central.length, true);
    dv.setUint32(12, cdSize, true);
    dv.setUint32(16, offset, true);

    return new Blob([...parts, ...cd, eocd], { type: mime || 'application/zip' });
  }

  // ---------- 内容处理 ----------
  // content 是 [{type:'text', text:'...'}] 这样的数组
  function contentToText(content) {
    if (typeof content === 'string') return content;
    if (!Array.isArray(content)) return content == null ? '' : JSON.stringify(content);
    return content
      .map((part) => {
        if (part == null) return '';
        if (typeof part === 'string') return part;
        if (part.type === 'text' || typeof part.text === 'string') return part.text || '';
        if (part.url) return `![${part.type || 'image'}](${part.url})`;
        return JSON.stringify(part);
      })
      .join('\n');
  }

  // 可选清洗：去掉 <think> 与状态栏 HTML，只留正文
  function tidy(text) {
    return String(text)
      .replace(/<think>[\s\S]*?<\/think>/g, '')
      .replace(/<!--[\s\S]*?-->/g, '')
      .replace(/<style[\s\S]*?<\/style>/gi, '')
      .replace(/<script[\s\S]*?<\/script>/gi, '')
      .replace(/<\/?(div|span|p|br|hr|table|thead|tbody|tr|td|th|ul|ol|li|section|header|footer|img|svg|path|b|i|strong|em|font)\b[^>]*>/gi, '')
      .replace(/\n{3,}/g, '\n\n')
      .trim();
  }

  // ---------- 取数 ----------
  // ⚠️ 开场白在角色卡的 greeting 字段上，**不是 dialogs 里的一行**——
  //    只导 dialogs 会把每个角色的第一幕整段漏掉（实测一个角色的 greeting 有 1400+ 字）。
  //    注意这里拿到的是"当前"的开场白；卡主改过的话，旧 session 当年那版接口不提供。
  async function getCharacter(characterId) {
    try {
      const d = await api('/api/characters/get?id=' + encodeURIComponent(characterId));
      // lastSessionId 也一并带回来：「手动填角色 ID」和「当前角色」这两条路
      // 拿不到角色列表，没有它就会漏掉「聊过但没存档」的那一段。
      return {
        name: (d && d.name) || characterId.slice(0, 8),
        greeting: (d && d.greeting) || '',
        lastSessionId: (d && d.lastSessionId) || '',
      };
    } catch (e) {
      // 🔴 这条退路以前是**完全沉默**的，而它其实是一个很重要的信号。
      //    2026-08-14 实测：作者把卡设为私密之后，这个接口返回
      //    **HTTP 500「Character not found」**，于是三件事一起发生：
      //      ① 名字退化成 characterId 前八位（日志里那串 hex 就是这么来的）；
      //      ② 🔴 `lastSessionId` 和卡在同一个返回里，**跟着一起没了** ——
      //         而「聊过但从没存过档」的那一段，唯一的线索就是它；
      //      ③ mufy 还会把这个角色从「聊过的角色」列表里摘掉（连网页上都打不开了）。
      //    ⇒ 一个「没有存档、只有未存档段」的角色会变成「0 条存档 → 0 个待抓」，
      //      而**正文其实一条没少**（拿旧的 sessionId 直接问 dialogs/query 照样全给）。
      //    所以这里必须把 missing 标出来，让日志和产物照实说是「卡没了」，
      //    而不是笼统的「没有可导出的对话」——后者会把人往会员/过期那个方向带。
      return { name: characterId.slice(0, 8), greeting: '', lastSessionId: '', missing: true };
    }
  }

  // ---------- 救援：直接按 sessionId 抓 ----------
  // 卡被作者设为私密（或删除）之后，能拿到 sessionId 的三条路会一起断掉：
  // 角色列表里没有它、`characters/get` 500、没存过档的段也就无从列举。
  // **但只要手里有 sessionId，`dialogs/query` 照样把正文全给你**（实测 7 段逐段条数不差）。
  //
  // sessionId 从哪来：mufy 的聊天页地址就是 `…?roleId=<角色ID>&sessionId=<对话ID>`，
  // 所以**浏览器历史记录里那条地址**就是钥匙；以前导出过的人，
  // 旧包的 `_原始数据.json` 里每段也都写着。
  //
  // ⚠️ 顺带把 `query_archives` 也问一遍：卡没了不代表存档也没了
  // （实测 5 个消失的角色里有 2 个还剩 1 条存档），能多救一段是一段。
  async function collectBySessions(characterId, wantSids, opts, report) {
    const info = await getCharacter(characterId);
    const name = info.name;
    // 口径跟 collectCharacter 那边保持一致：删卡和私密在这个接口上分不出来，别硬说是哪一种
    if (info.missing) {
      report(`【${name}】卡取不到了（作者删了卡、或者把卡设为私密），所以名字只能用 ID 前八位、也没有开场白。`);
    }

    const bySession = new Map();
    for (const sid of wantSids) {
      if (sid && !bySession.has(sid)) bySession.set(sid, { sessionId: sid, archives: [], current: true });
    }

    // 存档那条路还通的话，顺手把它给的段也捞进来
    let archives = [];
    try {
      archives = await getArchives(characterId);
    } catch (e) {
      report(`  （存档列表也读不到了：${e.message}）`);
    }
    let extra = 0;
    for (const a of archives) {
      const sid = a.sourceSessionId;
      if (!sid) continue;
      // 🔴 新建那一支起初写的是 `archives: []`，把这条存档本身丢了 ——
      //    存档带着备注和日期，章节标题优先用备注、文件名用日期，丢了就退化成
      //    「第 N 段」和抓取当天。离线看不出来，是在她账号上真跑一遍才露出来的。
      if (!bySession.has(sid)) { bySession.set(sid, { sessionId: sid, archives: [a] }); extra += 1; }
      else bySession.get(sid).archives = (bySession.get(sid).archives || []).concat([a]);
    }
    if (extra) report(`  存档列表里还找到 ${extra} 段你没填的，一起导了。`);

    const list = [...bySession.values()];
    report(`【${name}】救援模式：${list.length} 段待抓（你给了 ${wantSids.length} 个对话 ID）。`);

    const sessions = [];
    let i = 0;
    for (const item of list) {
      i += 1;
      report(`【${name}】(${i}/${list.length}) 抓取 ${item.sessionId.slice(0, 8)}…` +
        (item.current ? '（你当前正在聊的对话，还没存档）' : '') +
        (item.viaLoad ? '（同一段的另一条存档）' : ''));
      let r = item.viaLoad
        ? { dialogs: [], expected: null, beyond: 0, earliest: '', incomplete: false, reason: '' }
        : await getDialogs(item.sessionId, characterId);
      // 🔴 v1.53 之前这里是**静默丢段**：存档列表捞进来的段，原会话早被 mufy 清空了（0 条），
      //    然后被下面「一条消息都没有的段不出文件」过滤掉 —— 连摘要都不留、也不报。
      //    现在跟主路径一样：先自动载入；载入不成再退回存档里那一问一答，并且说出来。
      let loaded = false;
      if (!r.dialogs.length) {
        const r2 = await loadIntoItem(characterId, item, list, i, opts, report, name, info.lastSessionId);
        if (r2) { r = r2; loaded = r2.dialogs.length > 0; }
      }
      let dialogs = r.dialogs;
      let fromArchiveOnly = false;
      if (!dialogs.length && (item.archives || []).length) {
        const a = item.archives[0];
        dialogs = [
          { role: 'user', content: a.user_content, createdTime: a.createdAt, __fromArchive: true },
          { role: 'assistant', content: a.assistant_content, createdTime: a.createdAt, __fromArchive: true },
        ];
        fromArchiveOnly = true;
        opts.stubCount = (opts.stubCount || 0) + 1;
        (opts.stubList = opts.stubList || []).push({
          name, when: String(a.createdAt || '').slice(0, 10),
          remark: item.archives.map((x) => x.remark).filter(Boolean).join(' / '),
        });
        report('  🔴 只留下了存档摘要（一问一答）' + (opts.autoLoad ? '——自动载入也没救回来' : ''));
      } else if (!dialogs.length) {
        report('  ⚠️ 这一段一条正文都没取到——对话 ID 填错了，或者这一段在 mufy 那边真的没了。');
      }
      if (r.incomplete) report(`  ⚠️ 不完整：${r.reason}`);
      sessions.push({
        sessionId: item.sessionId,
        isCurrent: !!item.current,
        fromArchiveOnly,
        loadedFromArchive: loaded,
        archives: (item.archives || []).map((a) => ({
          archiveId: a.archiveId, remark: a.remark || '', createdAt: a.createdAt,
        })),
        error: r.incomplete ? r.reason : null,
        incomplete: !!r.incomplete,
        expectedCount: r.expected,
        messageCount: dialogs.length,
        earliest: r.earliest,
        dialogs,
      });
      await sleep(150);
    }

    const kept = sessions.filter((s) => s.messageCount > 0);
    kept.sort((a, b) => (opts.oldestFirst ? orderTime(a) - orderTime(b) : orderTime(b) - orderTime(a)));

    return {
      characterId, name, greeting: '', archiveCount: archives.length, sessions: kept,
      totalSessions: kept.length, batchFrom: 0,
      noContent: kept.length === 0 && sessions.length > 0,
      cardMissing: !!info.missing, rescued: true,
      lastInteracted: null,
      exportedAt: new Date().toISOString(),
    };
  }

  // 把用户粘进来的东西解析成 [{ characterId, sessionIds }]。
  // 🔴 只认地址里的 `roleId=` / `sessionId=`（或者手写成这个样子）——
  //    光给两串裸 UUID 是**分不出谁是谁**的，而猜错了会去抓一个不存在的东西
  //    然后报「一条都没取到」，把人引向错误的方向。宁可让它明确报错。
  function parseRescueInput(text) {
    const groups = new Map();
    const lines = String(text || '').split(/[\n\r]+/).map((s) => s.trim()).filter(Boolean);
    const bad = [];
    for (const line of lines) {
      const rid = (line.match(/roleId[=:]\s*([0-9a-fA-F-]{36})/) || [])[1];
      const sid = (line.match(/sessionId[=:]\s*([0-9a-fA-F-]{36})/) || [])[1];
      if (!rid) { bad.push(line.slice(0, 40)); continue; }
      if (!groups.has(rid)) groups.set(rid, new Set());
      if (sid) groups.get(rid).add(sid);
    }
    return {
      groups: [...groups].map(([characterId, s]) => ({ characterId, sessionIds: [...s] })),
      bad,
    };
  }

  async function getArchives(characterId) {
    const d = await api('/api/sessions/query_archives?characterId=' + encodeURIComponent(characterId));
    return Array.isArray(d) ? d : (d && d.data) || [];
  }

  // ---------- 自动「载入」存档 ----------
  // 🔴 2026-09-24 查实：mufy 现在**存档之后，原来那段会话的正文就被清空了**，
  //    正文只留在存档里。于是拿存档的 sourceSessionId 去问 dialogs/query 一律 0 条，
  //    导出来只剩存档附带的那一问一答（她一个角色 16 段里 14 段都是这样）。
  //    实测连前一天刚存的档都是 0 条 —— 不是「老了才清」，是存档这个动作本身。
  //
  //    mufy 自己的「载入」按钮走的是 POST /sessions/load {characterId, archiveId}：
  //    服务器把这条存档**还原成一个新会话**、返回新的 sessionId。拿这个新 id 去问
  //    dialogs/query 就是全文（实测：0 条 → 6 条、每条上万字）。存档本身不动、不删。
  //
  //    ⚠️ 代价：载入会把这个角色的「当前聊天」换成刚载入的那段（mufy 手动点载入也一样，
  //    而且它不会替你保存当前那段）。所以每个角色导完要调 restoreCurrent 切回去。
  async function loadArchive(characterId, archiveId) {
    const sid = await api('/api/sessions/load', { characterId, archiveId });
    if (typeof sid !== 'string' || !sid) throw new Error('载入存档没有返回新会话');
    return sid;
  }

  // 第一次替某个角色载入之前，记下「导出前的当前聊天」—— 这个角色导完要切回去（restoreCurrent）
  function noteMoved(opts, characterId, orig, name) {
    opts._moved = opts._moved || new Map();
    if (!opts._moved.has(characterId)) opts._moved.set(characterId, { orig: orig || null, name });
  }

  // 同一段存过好几次档：每条存档是存档那一刻的**独立快照**，内容可能不同，
  // 所以逐条载入、各出一段（一字不差的会被指纹去重合并掉）。
  // 做法：把第 2 条起拆成 viaLoad 项，插在 list 里当前项的后面（i = 当前项的 1 基序号）。
  function splitSnapshots(item, list, i, report) {
    if (item.viaLoad || !item.archives || item.archives.length < 2) return;
    report(`  这一段存过 ${item.archives.length} 次档，每条都是独立快照，逐条载入。`);
    list.splice(i, 0, ...item.archives.slice(1)
      .map((a) => ({ sessionId: item.sessionId, archives: [a], viaLoad: true })));
    item.archives = item.archives.slice(0, 1);
  }

  // 主路径（collectCharacter）和救援（collectBySessions）共用：
  // 原会话一条都不给、手里有存档 → 载入 item.archives[0] → 抓全文。
  // 返回 getDialogs 的结果；没勾自动载入 / 没有存档 / 载入失败 → null（调用方照旧退回摘要）。
  // ⚠️ 拆开导不走这里：那条路要的是「边翻边出文件」，不能整段 getDialogs 进内存。
  async function loadIntoItem(characterId, item, list, i, opts, report, name, orig) {
    if (!opts.autoLoad || !item.archives || !item.archives.length) return null;
    splitSnapshots(item, list, i, report);
    try {
      noteMoved(opts, characterId, orig, name);
      const sid = await loadArchive(characterId, item.archives[0].archiveId);
      const r = await getDialogs(sid, characterId);
      if (r.dialogs.length) {
        opts.loadedCount = (opts.loadedCount || 0) + 1;
        report(`  🔓 原会话已经被 mufy 清空了，已自动「载入」这条存档还原全文：${r.dialogs.length} 条`);
      } else {
        report('  ⚠️ 自动载入了这条存档，但还原出来的会话也是空的');
      }
      return r;
    } catch (e) {
      report(`  ⚠️ 自动载入这条存档失败：${e.message}`);
      return null;
    }
  }

  // 把自动载入挪走的「当前聊天」切回原来那段。
  // mufy 没有「把某段设为当前」的接口（打开带 sessionId 的聊天页也不改，实测过），
  // 能改「当前」的只有载入 / 新建 / 发消息。所以办法是：
  //   把原来那段**存成一条存档**（备注写明是导出工具存的）→ 再把它载入回来。
  // 这样当前聊天的内容和导出前一模一样，而且顺手多了一份存档，不会丢东西。
  // 实测（2026-09-24，找了个当前聊天只有开场两条的角色）：原来 2 条 → 切回来还是 2 条，当前聊天指针也回来了。
  const RESTORE_REMARK = '导出工具·还原当前聊天时自动保存（可删）';
  async function restoreCurrent(characterId, opts, report) {
    const m = opts._moved && opts._moved.get(characterId);
    if (!m) return;
    opts._moved.delete(characterId);
    const who = `【${m.name || characterId.slice(0, 8)}】`;
    if (!m.orig) {
      report(`  ↩ ${who}导出前没有「当前聊天」，现在 mufy 里停在最后载入的那条存档上。`);
      return;
    }
    let n = 0;
    try {
      const d = await api(`/api/dialogs/query?sessionId=${encodeURIComponent(m.orig)}` +
        `&characterId=${encodeURIComponent(characterId)}&pageNum=1&pageSize=1`);
      n = (d && typeof d.total === 'number') ? d.total : ((d && d.data) || []).length;
    } catch (e) { /* 读不到就当有内容，照样存一份，宁可多存 */ n = -1; }
    if (n === 0) {
      report(`  ↩ ${who}导出前的「当前聊天」是空的，就不切回了（mufy 里现在停在最后载入的那条存档上）。`);
      return;
    }
    try {
      // tries=1：存档不是幂等的，重试可能多存出一条一模一样的
      const a = await api('/api/sessions/archive', { characterId, sessionId: m.orig }, 1);
      const archiveId = typeof a === 'number' ? a : a && a.archiveId;
      if (!archiveId) throw new Error('保存当前聊天没有返回存档编号');
      try { await api('/api/sessions/archive', { archiveId, remark: RESTORE_REMARK }, 1, 'PUT'); } catch (e) { /* 备注写不上不要紧 */ }
      const sid = await loadArchive(characterId, archiveId);
      let back = null;
      try {
        const d = await api(`/api/dialogs/query?sessionId=${encodeURIComponent(sid)}` +
          `&characterId=${encodeURIComponent(characterId)}&pageNum=1&pageSize=1`);
        back = d && typeof d.total === 'number' ? d.total : null;
      } catch (e) { /* 只是核对 */ }
      report(`  ↩ ${who}已把 mufy 里的「当前聊天」切回导出前那段` +
        (n > 0 && back !== null ? `（${n} 条 → ${back} 条${back === n ? '，一条不少' : ' ⚠️ 条数对不上，去 mufy 看一眼'}）` : '') +
        `。存档列表里会多一条「${RESTORE_REMARK}」，想删随时删。`);
    } catch (e) {
      report(`  ⚠️ ${who}没能把「当前聊天」切回去：${e.message}`);
      report(`     原来那段一个字都没丢，只是 mufy 里现在停在别的存档上。打开这个地址就能回到它、接着聊：`);
      report(`     ${ORIGIN}/chat?roleId=${characterId}&sessionId=${m.orig}`);
    }
  }

  // 拉一个 session 的全部消息（自动翻页）
  // 🔴 这里以前是「任一页失败就整个抛出」，调用方接住之后会退回用存档里那一问一答——
  //    于是一段 600 条的长对话，翻到第 5 页时网络抖一下，导出来就只剩 2 条，
  //    而且只在角落留一个 ⚠️。长对话才需要翻页，所以这个坑专挑长记录下手。
  //    现在：抓到多少留多少，并且明确记下「接口说有多少 / 实际拿到多少」。
  async function getDialogs(sessionId, characterId) {
    // 按给定页大小把一段对话整个翻完。返回「抓到多少 / 接口说多少 / 为什么停」。
    // 🔴🔴🔴 v1.35 换掉了停止判据，这是这个函数最要紧的一行，别改回去。
    //
    //  以前是「拿到的条数 >= 接口说的 total 就停」。这条判据错在**它信 total**，
    //  而 total 会撒谎，于是同一个病换着长相咬了我们三次：
    //    · 接口说 1000、实际远不止 → 停在 1000，**一声不吭**（v1.33 才发现）
    //    · 只在「正好是 500 的整数倍」时才补探 → 1026 条那段直接漏掉（v1.34 之后才发现）
    //    · 每修一次就再漏一种数字 —— 因为补丁打在症状上，不在判据上
    //
    //  现在的判据不看 total，只看**这一页装满了没有**：
    //    满页（rows.length === size）→ 后面还可能有，继续要下一页
    //    不满 / 空 / 一条新 ID 都没有 / hasNext===false → 到头了，停
    //  这个接口只有 pageNum + pageSize 两个旋钮，「一直要到给不满为止」在逻辑上
    //  **就是穷尽**，没有第三种要法。total 从此只用来报数，不用来决定停不停。
    //
    //  代价几乎为零：25 条的普通段第一页就没装满 → 立刻停，**比以前还少发请求**；
    //  只有满页的长段才会多问一页，而那一问正是关键的一问。
    const fetchAll = async (size) => {
      const out = [];
      const seen = new Set();
      let page = 1, expected = null, stopped = '';
      for (;;) {
        let d;
        try {
          d = await api(
            `/api/dialogs/query?sessionId=${encodeURIComponent(sessionId)}&characterId=${encodeURIComponent(characterId)}` +
              `&pageNum=${page}&pageSize=${size}`
          );
        } catch (e) {
          stopped = `第 ${page} 页取失败：${e.message}`;
          break;                       // ← 别抛，保住已经抓到的
        }
        const rows = (d && d.data) || [];
        // 按 dialogsId 判新：服务端要是绕回第一页，这里立刻就看得出来（也就不会死循环）
        let fresh = 0;
        for (const m of rows) {
          if (seen.has(m.dialogsId)) continue;
          seen.add(m.dialogsId); out.push(m); fresh += 1;
        }
        if (expected === null && d && typeof d.total === 'number') expected = d.total;
        if (!fresh || rows.length < size || (d && d.hasNext === false)) break;
        page += 1;
        if (page > 500) { stopped = '页数超过上限 500'; break; }
        await sleep(120);
      }
      return { out, expected, stopped };
    };

    // 先用大页（500）翻：一万轮对话从 200 次请求降到 40 次，少 5 倍的网络抖动机会。
    let r = await fetchAll(500);

    // 🔴 少拿到了不要一次就认。有用户反馈「接口说共 1458 条、实际拿到 1000 条」，
    //    1000 正好是 2×500 —— 如果服务端是按「页大小 500 只给两页」那样卡的，
    //    换小页再翻一遍就能多捞回来；如果卡的是偏移量本身，那两次结果一样，
    //    我们就照实报，不假装尽力了。合并按 dialogsId 去重，两次都不亏。
    if (r.expected !== null && r.out.length < r.expected) {
      const r2 = await fetchAll(100);
      const seen = new Set(r.out.map((m) => m.dialogsId));
      let added = 0;
      for (const m of r2.out) if (!seen.has(m.dialogsId)) { seen.add(m.dialogsId); r.out.push(m); added += 1; }
      if (added) r.stopped = '';
      if (r2.stopped && !r.stopped && r.out.length < r.expected) r.stopped = r2.stopped;
    }

    // v1.35 之后，上面的 fetchAll 已经是「翻到给不满为止」，
    // 所以 v1.33 那轮「拿满了再多问几页」已经被它吸收掉了，不再单独跑一遍。
    // beyond ＝ 比接口自报的 total 多拿到多少条（>0 就说明 total 撒了谎，要说出来）。
    let beyond = r.expected !== null && r.out.length > r.expected ? r.out.length - r.expected : 0;
    if (beyond) r.expected = r.out.length;   // total 是假的，以实际拿到的为准

    // 从 startPage 开始按 size 一页页往下要，只要还有没见过的就继续。返回多捞到几条。
    const sweep = async (size, startPage) => {
      const seen = new Set(r.out.map((m) => m.dialogsId));
      let page = startPage, added = 0;
      for (;;) {
        let d;
        try {
          d = await api(
            `/api/dialogs/query?sessionId=${encodeURIComponent(sessionId)}&characterId=${encodeURIComponent(characterId)}` +
              `&pageNum=${page}&pageSize=${size}`
          );
        } catch (e) {
          break;                       // 探测失败不算错：这本来就是额外多问的一句
        }
        const rows = (d && d.data) || [];
        const fresh = rows.filter((m) => !seen.has(m.dialogsId));
        for (const m of fresh) { seen.add(m.dialogsId); r.out.push(m); }
        added += fresh.length;
        // 一条新的都没有（含服务端绕回第一页）→ 立刻停，别死循环
        if (!fresh.length || (d && d.hasNext === false)) break;
        page += 1;
        if (page > 500) break;
        await sleep(120);
      }
      return added;
    };

    // 🎯 v1.34 留下的最后一发：一次就要 2000 条。
    //    ⚠️ **在唯一的真实样本上没捞到任何东西，别把它当成有效。**
    //    2026-08-10，一位用户那段对话（官方引继码导出 2971 条、接口只给 1000）上，
    //    试过的三种都停在 1000：`500×2 页` / `从第 3 页往后要` / `一次要 2000`。
    //    （「换小页 100 也停在 1000」是**另一位**用户的数据，别把两个人的证据拼成一条。）
    //    留着它是因为便宜：只有**长段、而且正好拿满 total** 时才多问一次。
    if (beyond === 0 && r.expected !== null && r.expected >= 1000 && r.out.length === r.expected) {
      beyond += await sweep(2000, 1);
      if (beyond) r.expected = r.out.length;
    }

    const out = r.out, expected = r.expected, stopped = r.stopped;
    out.sort((a, b) => new Date(a.createdTime || 0) - new Date(b.createdTime || 0));

    // 拿到的比接口说的少 —— 这就是「被吞了」，必须说出来，不能静默
    const short = expected !== null && out.length < expected;
    return {
      dialogs: out,
      expected,
      beyond,                          // 比接口自报的 total 多拿到多少条（>0 ＝ total 撒了谎）
      earliest: out.length ? String(out[0].createdTime || '').slice(0, 10) : '',
      incomplete: !!(stopped || short),
      reason: stopped
        || (short
          ? `接口说共 ${expected} 条，只取到 ${out.length} 条（换小页重试过，还是这么多）` +
            `——已有两位用户各自查实过，是 mufy 那边真的丢了：它迁移过服务器并公告说` +
            `会丢一部分记录，而返回的总数还是丢失之前的数字。也就是说少掉的那些在 mufy 上` +
            `也已经翻不出来了，不是这个脚本没抓到。想自己确认就在 mufy 里把这段往上翻到底数一数。`
          : ''),
    };
  }

  // 角色列表。followedOnly=true → 你关注的（含从没聊过的）；
  //                 false → 有会话记录的，也就是你真聊过的。
  // ⚠️ 这两个集合并不互相包含：实测有 99 个关注了但从没聊过，
  //    也有 20 个聊过却没关注——所以「全部关注」并不等于「全部聊过」。
  // 角色列表分页。
  // 🔴 `pageSize` 上限是 **200**（2026-08-14 实测：填 500 直接 400，
  //    接口原话 `Validation error: field 'PageSize' must be at most 200 characters`）。
  //    以前写死 50，于是「60 页」这个防失控上限换算下来只有 **3000 个角色**——
  //    有用户问到过这个数。提到 200 之后同样 60 页 = **12000**，
  //    而且请求数直接降到四分之一（她 292 个关注：6 页 → 2 页）。
  //    ⚠️ 换页大小会不会漏人是验过的：50 与 200 两遍拿到的角色数相同、
  //    也与接口自报的 total 一致。
  // 🔴 而且这个上限以前是**静默**的 —— 到顶就 break，一个字都不说。
  //    面具那条路撞到同一个上限时会明确喊出来，这里却不会，**同一个仓里两套做法**。
  //    静默截断是这个项目反复修的那类病，不能留。
  const LIST_PAGE_SIZE = 200;
  const LIST_MAX_PAGES = 60;          // 200 × 60 = 12000 个角色
  let listTruncated = false;          // 撞到上限了没有，给调用方报出来

  // ⚠️ 别往这儿加 folderId —— 2026-08-25 实测 query_session **根本不认**
  //    folderId / favoriteId（加不加都是同样的 302 个）。按收藏夹筛只能走
  //    getFolderCharacters 那个接口，给这里加参数只是自欺欺人。
  async function getCharacterList(followedOnly) {
    const out = [];
    const seen = new Set();
    let page = 1;
    listTruncated = false;
    for (;;) {
      const d = await api(
        `/api/characters/query_session?pageNum=${page}&pageSize=${LIST_PAGE_SIZE}`
        + (followedOnly ? '&isFollowed=true' : '')
      );
      const rows = (d && d.data) || [];
      for (const c of rows) {
        if (c.characterId && !seen.has(c.characterId)) { seen.add(c.characterId); out.push(c); }
      }
      if (!rows.length || d.hasNext === false) break;
      page += 1;
      if (page > LIST_MAX_PAGES) { listTruncated = true; break; }
      await sleep(120);
    }
    return out;
  }

  // 从没聊过的角色不可能有存档，跳掉能省一半时间。
  // 判据：没有 lastSessionId（这类的 lastInteracted 是 0001-01-01 的零值）
  function hasChatted(c) {
    return !!c.lastSessionId;
  }

  // ---------- 收藏夹 ----------
  // 🔴 2026-08-25 在真账号上把这两个接口验出来了。**原型里那个 `/api/folders/query`
  //    是 AI 编的，真发过去是 404** —— 差一点就照着一个不存在的接口发版。
  //    真的是这两个：
  //      · GET /api/favorites/list?pageNum=&pageSize=  收藏夹清单。
  //        外壳和 query_session 一样：{ page, pageSize, total, hasNext, data:[…] }；
  //        夹的字段是 **id（数字，不是 UUID）/ name / characterCnt**。
  //      · GET /api/favorites/?id=<夹的 id>            夹里的角色。
  //        挂在 **characters** 上（不是 data），字段名也和 query_session 两套：
  //        **characterName**（不是 name），而且**没有 lastInteracted**。
  //    ⚠️ 最要紧的一条：**query_session 根本不认 folderId / favoriteId**
  //       （实测加不加都是同样的 302 个）。所以按收藏夹筛只能走第二个接口。
  const FOLDER_MAX_PAGES = 20;

  async function getFolders() {
    try {
      const out = [];
      let page = 1, truncated = false;
      for (;;) {
        const d = await api(`/api/favorites/list?pageNum=${page}&pageSize=100`);
        const rows = (d && d.data) || [];
        for (const f of rows) {
          if (!f || (!f.id && f.id !== 0)) continue;
          out.push({ folderId: String(f.id), name: f.name || '未命名收藏夹', count: f.characterCnt || 0 });
        }
        if (!rows.length || !d || d.hasNext === false) break;
        page += 1;
        if (page > FOLDER_MAX_PAGES) { truncated = true; break; }
        await sleep(120);
      }
      return { list: out, error: '', truncated };
    } catch (e) {
      // 读不到就当没有，但**原因要带出去**：静默退成「全部收藏夹」会让人以为
      // 自己没有收藏夹、或者以为筛选生效了，两种误会都比多一行红字糟。
      return { list: [], error: (e && e.message) || String(e), truncated: false };
    }
  }

  // 夹里的角色。
  // 🔴 这个接口**不分页**（实测 pageSize=2 照样把 9 个全给），所以别指望翻页；
  //    但它自己报了 characterCnt，**「说有几个」和「实际给回几个」必须对一遍**。
  //    2026-08-25 实测：一个装着已下架角色的夹，**说有 6 个、characters 是空数组**。
  //    差额就是「这个夹里已经没了的角色」，mufy 连名字都不给。
  //    ⚠️ 这个数字是别处拿不到的 —— 那些角色早就从「已关注」「聊过的」两份列表里
  //       被摘掉了，只有收藏夹的计数还记着它们存在过。所以这个差额必须喊出来。
  async function getFolderCharacters(folderId) {
    const d = await api('/api/favorites/?id=' + encodeURIComponent(folderId));
    const list = [];
    for (const c of (d && d.characters) || []) {
      if (!c || !c.characterId) continue;
      // 字段名统一成 query_session 那一套再往下传，否则名字会整片变成 undefined
      list.push({
        characterId: c.characterId,
        name: c.characterName || c.name || '',
        lastSessionId: c.lastSessionId || '',
        lastInteracted: '',              // 这个接口不给，别假装有
      });
    }
    const said = typeof (d && d.characterCnt) === 'number' ? d.characterCnt : null;
    return {
      list,
      said,
      name: (d && d.name) || '',
      missing: said === null ? 0 : Math.max(0, said - list.length),
    };
  }

  // 少给了就得喊，而且这句话要能进报告 —— 只写日志会被后面几百行冲走
  function folderShortfallNote(folderName, said, got) {
    return `收藏夹「${folderName}」说有 ${said} 个角色，mufy 实际只给回 ${got} 个，少了 ${said - got} 个。`
      + `少的那几个**连名字都拿不到**：常见是角色已下架、或者作者把卡设为私密。`
      + `它们同时也被从「已关注」和「聊过的」两份列表里摘掉了，所以不会出现在下面的名单里。`
      + `想把和它们的聊天记录救回来，只能走范围里的「救回卡已消失的角色」`
      + `（Ctrl+H 翻浏览器历史找 roleId）。`;
  }

  // ---------- 体检：只看状态，不导内容 ----------
  // 需求来自小红书用户 clover：收藏了几百个角色，想知道哪些卡还在、哪些记录空了 ——
  // 而 mufy 网页上只能一个一个点进去数（连右键在新标签页打开都不行）。
  // 她照本脚本的思路让 AI 生成了一份原型，并同意我们改好之后合并发布，这一节由此而来。
  //
  // 🔴 原型里有一条判据是错的，必须在这儿改掉：它只问了 lastSessionId 那一段，
  //    那一段空就报「记录已清空」。可**存档是另一套东西**（collectCharacter 上面那整段
  //    讲的就是这件事）：一个角色完全可能存档满满、而「最后聊的那段」是空的。
  //    照原型那个判法，这种角色会被告知「记录已清空」——是假的，而且吓人。
  //    这里的判据：**存档和活段都空，才叫空。**
  //
  // 🔴 两件必须写进报告、不能只活在代码里的事：
  //    ① **被作者设为私密的角色根本不会出现在体检结果里** —— mufy 把它从两份列表里
  //       一起摘掉了，而体检能枚举的只有列表。不明说的话，用户看到「一个私密的都没有」
  //       会以为自己运气好。
  //    ② **「一条记录都不剩」不等于真的没了** —— 没有会员时，过期的历史存档在 mufy 那边
  //       就看不到、接口也不返回。那种角色在这里同样显示成空的，而它其实还在服务器上。
  const CHECK_BUCKETS = [
    ['gone',   '🔒', '卡已下架 / 被作者删了'],
    ['locked', '🚫', '卡现在打不开（接口一直 503）'],
    ['empty',  '💬', '卡还在，但一条记录都不剩了'],
    ['never',  '📭', '从没聊过'],
    ['error',  '❓', '这次没查出来'],
    ['ok',     '✅', '正常'],
  ];
  // 卡没了是「卡」的事，记录空了是「记录」的事，两者互不蕴含 ——
  // 所以行里两个字段分开存，只有分组时才合成一个桶（卡没了优先，因为救法完全不同）。
  // 优先级：真的什么都没查出来 > 卡明确没了 > 卡打不开 > 记录状态。
  // 🔴 「卡打不开」和「作者删了卡」必须分开：2026-08-25 实测它们的状态码、
  //    是否聊过、名字长相三项全都不同（见本节开头）。合成一栏就等于把两件事说成一件。
  const bucketOf = (r) => (r.status === 'error' ? 'error'
    : r.cardGone ? 'gone'
    : r.cardUnread ? 'locked'
    : r.status);
  const bucketIcon = (k) => (CHECK_BUCKETS.find((x) => x[0] === k) || [0, '·'])[1];

  const CHECK_ADVICE = {
    gone: [
      '接口明确答复「没有这张卡」（HTTP 500/404，连问三次都一样，不是网络问题）。开场白拿不到了。',
      '⚠️ **名字显示成「已下架角色」是 mufy 那边给的**，不是脚本坏了 ——',
      '   卡一下架，它连角色列表里的名字都一并换掉了，真名再也读不到。',
      '**但你的聊天记录多半还在**，照常导得出来：范围选「全部聊过的角色」，',
      '或者「手动填角色 ID」把下面这些 ID 一个个补导。',
      '（实测这一批**全都是你聊过的**角色 —— 聊过才会留在列表里被你看见。）',
      '⚠️ 下面标了「连记录也不剩了」的那几个除外 —— 那种卡和记录一起没，导也导不出内容。',
    ],
    // 🔑 这一栏就是 clover 要的那份名单，她原话：「目前收藏里已经打不开的卡」
    locked: [
      '这些角色的卡**现在打不开**：接口一直回 HTTP 503，**连问三次都一样，不是网络抖动**。',
      '实测（2026-08-25，一个 302 个收藏的账号，抽 120 个）：503 的这一批',
      '**全都是「收藏了但从没聊过」的**；而「已下架」的那种给的是 500、名字会变成「已下架角色」。',
      '两者不是一回事，所以分成了两栏。',
      '⚠️ **卡打不开 ≠ 你的记录没了。** 下面每一行都写着它自己的记录状态，有记录的照常导得出来。',
      '想确认它到底还在不在：用下面「上面那些角色ID怎么用」那一节，拿 ID 直接去开它的页面看看。',
    ],
    empty: [
      '这些是**卡还在、但 mufy 那边一段存档都没有、最后聊的那段也一条不剩**。',
      '🔑 **卡还在，就还有得救的部分**：现在去收藏它、或者随手聊一条，入口就保住了。',
      '⚠️ 先别急着当成丢了：没有会员时，过期的历史存档在 mufy 那边就看不到、接口也不返回，',
      '   在这儿同样会显示成空的。续上会员再体检一次，数字可能就变回来了。',
      '如果本来就没有会员这回事，那多半是真的空了 —— 服务器上没有的东西，脚本也变不出来。',
    ],
    never: [
      '关注了但从没聊过，所以没有任何对话记录 —— **这批是正常的，不是出了问题**。',
      '卡是公开卡的话，从你的收藏里照样点得进去，什么时候想聊都行。',
      '**开场白还挂在卡上**（常有一两千字）。想留下来：范围选「全部已关注角色」，',
      '勾上「连没聊过的也导」。⏳ 卡还在才拿得到 —— 作者一旦删卡或设为私密，开场白也跟着没。',
    ],
    // 🔴 这一栏原来写的是「多半是网络抖动，不代表角色有问题」——**那句话是错的**。
    //    2026-08-25 clover 实测：她这一栏里 23 个全是 HTTP 503，而**那些卡在 mufy 网页上
    //    同样打不开**（她原话："目前收藏里已经打不开的卡"）。
    //    所以 503 不能一律说成"你网络抖了"。但也不能反过来直接判成「卡没了」——
    //    503 本来就是服务端临时故障的标准码，硬判会冤枉真抖动的那些。
    //    ⇒ 照实说两种可能，并给一个**用户自己能分辨**的判据：重跑一次。
    error: [
      '这一栏是「**连记录状态都没查出来**」—— 存档或最后那段的接口这次失败了。',
      '（卡读不到已经不算在这里了：卡和记录是两套接口，卡打不开时记录照样查得动，',
      '  那种会按记录状态归到别的栏，并在行里标一句「卡打不开」。）',
      '救法：把「从第几个角色开始」填上它的序号再体检一次，前面的不用重跑。',
    ],
    ok: [],
  };

  // 一段对话里到底还有没有内容 —— 只问一条就够，不用翻页。
  // ⚠️ 故意不看接口自报的 total：本仓已经查实它会撒谎（见 getDialogs 上面那段），
  //    这里只看「这一条给没给」，那是不会骗人的。
  async function sessionHasMessages(sessionId, characterId) {
    const d = await api(
      `/api/dialogs/query?sessionId=${encodeURIComponent(sessionId)}` +
      `&characterId=${encodeURIComponent(characterId)}&pageNum=1&pageSize=1`
    );
    return (((d && d.data) || []).length) > 0;
  }

  // 体检一个角色。每个角色 1～3 个请求，全程只读，不改动任何数据。
  async function checkOne(c) {
    const id = c.characterId;
    const row = {
      name: c.name || id.slice(0, 8),
      characterId: id,
      followed: !!c.followed,
      chatted: !!c.chatted,
      lastSessionId: c.lastSessionId || '',
      lastInteracted: c.lastInteracted || '',
      cardGone: false,
      cardUnread: false,     // 卡这次读不到（503 之类），但记录照样查得动
      cardErr: '',
      httpStatus: 0,
      archives: 0,
      liveHasMessages: null,     // null ＝ 没必要问（有存档就已经定性了）
      status: 'error',
      detail: '',
    };

    // 1) 卡还在不在。
    // 🔴 这里**不能用 getCharacter**：它把所有失败都归成同一个 missing，
    //    而「接口明确说没有这张卡」和「这次网络没通」在体检里是两个完全不同的结论 ——
    //    前者写进报告是「作者删了卡」（不可逆），后者只是「这次没查出来」（重跑就好）。
    //    用 getCharacter 会让一次断网把一整批角色写成「卡都没了」，那是最坏的谎报。
    //    ⚠️ 设为私密的那种会被 mufy 从列表里摘掉，压根走不到这一步（见本节开头）。
    //    ⚠️ 卡没了的时候返回里的 lastSessionId 也跟着没了，但**列表里那份还在**，
    //       所以全程用 row.lastSessionId（来自列表）。
    let card = null;
    try {
      card = await api('/api/characters/get?id=' + encodeURIComponent(id), undefined, 2);
    } catch (e) {
      if (/续不上登录态/.test(e.message)) throw e;
      const msg = e.message || String(e);
      const code = /HTTP (\d{3})/.exec(msg);
      row.httpStatus = code ? Number(code[1]) : 0;
      row.cardErr = msg;
      if (/HTTP (404|500)|not found/i.test(msg)) {
        // 实测：卡下架/被删之后这个接口就是 500，而且**连问三次都一样**。
        // 它还在你的列表里 ⇒ 是下架/删卡，不是设私密（设私密会被整个摘出列表）。
        row.cardGone = true;
      } else {
        // 503 / 403 / 网络错误 —— 只能说「这张卡这次读不到」，不能说卡没了
        row.cardUnread = true;
      }
      // 🔴🔴 这里**绝对不能 return**。
      //    2026-08-25 实测：卡读不到的时候，query_archives 和 dialogs/query 照样 200 能用 ——
      //    「卡」和「记录」是两套接口，卡打不开不代表记录查不出来。
      //    v1.51 及以前一读卡失败就 return，于是 503 的那一批（实测全是「收藏了但从没聊过」的）
      //    统统被丢进「❓ 这次没查出来」，而它们真正的状态是「📭 从没聊过」——
      //    clover 一眼就看出不对：「其实可能不是网络波动，而是收藏了但是没有聊天」。
      //    她说对了，而错的是**判定顺序**，不是判据本身。
    }
    if (card) {
      if (card.name) row.name = card.name;
      if (!row.lastSessionId && card.lastSessionId) row.lastSessionId = card.lastSessionId;
    }
    // 卡读不到时，名字就用列表里那个（row.name 初始化时already 是它）——
    // ⚠️ 下架的卡，mufy 连列表里的名字都换成了「已下架角色」，那是它给的，不是这里退化的。

    // 2) 存档。有存档就已经能定性「记录还在」，不用再问活段 —— 省掉一半请求。
    try {
      row.archives = (await getArchives(id)).length;
    } catch (e) {
      if (/续不上登录态/.test(e.message)) throw e;   // 掉登录是整批的事，不是这个角色的事
      row.detail = '存档列表读不到：' + e.message;
      return row;                                    // status 留在 error
    }
    // 卡的状态单独成一句，和记录状态拼在一起 —— 两件事都要说
    const 卡注 = row.cardGone ? '卡已下架/被删；'
      : row.cardUnread ? `卡这次打不开（${row.httpStatus ? 'HTTP ' + row.httpStatus : row.cardErr}）；` : '';

    if (row.archives > 0) {
      row.status = 'ok';
      row.detail = 卡注 + `${row.archives} 段存档`;
      return row;
    }

    // 3) 没有存档，那就看「最后聊的那一段」还在不在
    if (!row.lastSessionId) {
      if (row.chatted) {
        // 它出现在「聊过的角色」列表里，却连活段的线索都没有 ——
        // 这是记录不剩了，不是没聊过。两者的说法不能混，救法也不同。
        row.status = 'empty';
        row.detail = 卡注 + '在「聊过的角色」列表里，却没有存档、也没有「最后聊的那一段」。';
      } else {
        row.status = 'never';
        row.detail = 卡注 + '没有存档，也没有「最后聊的那一段」——从没聊过。';
      }
      return row;
    }
    try {
      row.liveHasMessages = await sessionHasMessages(row.lastSessionId, id);
    } catch (e) {
      if (/续不上登录态/.test(e.message)) throw e;
      row.detail = '「最后聊的那一段」读不到：' + e.message;
      return row;                                    // status 留在 error
    }
    if (row.liveHasMessages) {
      row.status = 'ok';
      row.detail = 卡注 + '没有存档，但「最后聊的那一段」还在（这种段只有本脚本导得出来）。';
    } else {
      row.status = 'empty';
      row.detail = 卡注 + '存档 0 段，「最后聊的那一段」也一条不剩。';
    }
    return row;
  }

  // 体检一整批。startAt 和导出那条路共用同一套编号，中断了能接着跑。
  // 🔴 结果写进调用方给的 rows，**不是自己 return 一个新数组** ——
  //    中途掉登录会往上抛，那时候已经查到的几百个必须还在调用方手里，
  //    照样能出报告。（本仓 getDialogs「别抛，保住已经抓到的」是同一条教训。）
  async function checkAll(chars, report, startAt, rows) {
    const total = chars.length;
    let seq = Math.max(1, startAt || 1) - 1;
    for (const c of chars.slice(seq)) {
      seq += 1;
      const row = await checkOne(c);               // 掉登录会往上抛，让整批停下来
      rows.push(row);
      report(`${bucketIcon(bucketOf(row))} [${seq}/${total}] ${row.followed ? '⭐' : '○'} 【${row.name}】${row.detail}`);
      await sleep(150);
    }
    return { rows, stoppedAt: seq };
  }

  // 报告正文。纯函数（rows 进、文本出），挂在 __mufyExporter 上可以拿假数据直接验。
  function buildCheckReport(rows, meta) {
    const L = [];
    L.push(`Mufy 角色体检报告　v${VERSION}`);
    L.push(`生成时间：${new Date().toLocaleString('zh-CN')}`);
    L.push(`体检范围：${meta.scopeLabel}`);
    if (meta.folderLabel) L.push(`收藏夹：${meta.folderLabel}`);
    L.push(`这份报告里有 ${rows.length} 个角色`);
    L.push('');

    L.push('── 摘要 ──');
    for (const [key, icon, label] of CHECK_BUCKETS) {
      L.push(`${icon} ${label}：${rows.filter((r) => bucketOf(r) === key).length}`);
    }
    L.push('');

    // 🔴 这一段必须排在名单**前面**。放结尾没人看得见，而它决定了整份名单该怎么读。
    L.push('── 先读这段：这份报告查不到什么 ──');
    for (const t of (meta.notes || [])) {
      for (const line of String(t).split('\n')) L.push('· ' + line);
    }
    L.push('');

    for (const [key, icon, label] of CHECK_BUCKETS) {
      const list = rows.filter((r) => bucketOf(r) === key);
      if (!list.length) continue;
      L.push(`── ${icon} ${label}（${list.length} 个）──`);
      for (const a of (CHECK_ADVICE[key] || [])) L.push('  ' + a);
      // 「卡打不开」这一栏里，每一行的**记录状态**才是用户真正要的信息，
      // 所以这里按记录状态再点一次数 —— 不然一栏几十个，看不出哪些其实还有东西。
      if (key === 'locked') {
        const cnt = {};
        for (const r of list) cnt[r.status] = (cnt[r.status] || 0) + 1;
        const 说 = { ok: '记录还在', empty: '一条记录都不剩', never: '从没聊过', error: '记录也没查出来' };
        const 摘要 = Object.keys(说).filter((k) => cnt[k]).map((k) => `${说[k]} ${cnt[k]} 个`).join('，');
        if (摘要) { L.push(''); L.push(`  这一栏按记录状态分：${摘要}。`); }
      }
      if ((CHECK_ADVICE[key] || []).length) L.push('');
      for (const r of list) {
        L.push(`  ${r.followed ? '⭐已收藏' : '○未收藏'}　${r.name}`);
        L.push(`      角色ID：${r.characterId}`);
        if (r.detail) L.push(`      ${r.detail}`);
        // 卡没了 / 打不开的两栏里都要再分一次：记录也空的那几个，「记录还在」对它们是错的
        if ((key === 'gone' || key === 'locked') && r.status === 'empty') {
          L.push('      ⚠️ 连记录也不剩了。');
        }
        if (key === 'locked' && r.status === 'never') L.push('      （你从没聊过它，所以本来也没有记录。）');
        if (key === 'locked' && r.status === 'ok') L.push('      🔑 卡虽然打不开，但记录还在，照常导得出来。');
        // 0001-01-01 是「从没互动过」的零值，原样印出来只会让人以为记录坏了
        if (r.lastInteracted && !/^0001-/.test(r.lastInteracted)) {
          L.push(`      最后互动：${r.lastInteracted}`);
        }
      }
      L.push('');
    }

    // clover 最初要的就是这一栏：聊过、记录没了、还没收藏 —— 最容易被自己忘掉的一批
    // 🔑 clover 最初问的是**两件事**：
    //   ① 我聊过的角色，有没有被我收藏
    //   ② 我收藏的角色，有没有失效
    // ② 被上面那几个桶覆盖了（🔒 卡没了 / 💬 记录不剩），甚至比她问的更细。
    // 但 ① 一度只剩「每一行标个 ⭐/○」—— 几百行里自己去挑，等于没做。
    // 所以下面这一栏必须**单列出来**，它才是她原话的前半句。
    //
    // 🔴 这两栏都靠 r.followed，而「只查聊过的」那个范围**根本不会去读「已关注」列表**，
    //    那时候所有人的 followed 都是 false —— 不守住的话，两栏会把**全部角色**
    //    当成"你没收藏过"列出来。那是实打实的谎报，比不报更糟。
    if (meta.followKnown === false) {
      L.push('── 关于「哪些还没收藏」──');
      L.push('  这次没读「已关注」列表，所以判断不了哪些收藏过、哪些没有 —— 就不猜了。');
      L.push('  想要那份名单：把面板上的「体检哪些角色」换成「收藏的 ＋ 聊过的」再跑一次。');
      L.push('');
    } else {
      // 还来得及的那一批：卡在、记录在，只差你去收藏
      const 还来得及 = rows.filter((r) => bucketOf(r) === 'ok' && !r.followed);
      if (还来得及.length) {
        L.push(`── 💛 聊过了，但还没收藏（${还来得及.length} 个）──`);
        L.push('  卡还在、记录也还在，只是你没收藏过它 —— 现在去收藏还来得及。');
        L.push('  ⚠️ 收藏不会让记录不丢。但它是**唯一**能替你记住"这里原来有东西"的地方：');
        L.push('     角色一旦下架、或者被作者设为私密，它会从「已关注」和「聊过的」两份列表里');
        L.push('     一起消失，什么痕迹都不剩 —— **只有收藏夹的计数还记着它存在过**。');
        L.push('     （本工具就是靠这个差额，才数得出一个夹里已经没了几个角色。）');
        L.push('');
        for (const r of 还来得及) L.push(`  ○ ${r.name}　${r.characterId}`);
        L.push('');
      }
      // 已经晚了的那一批
      const target = rows.filter((r) => bucketOf(r) === 'empty' && !r.followed);
      if (target.length) {
        L.push(`── 🎯 未收藏 ＋ 一条记录都不剩（${target.length} 个）──`);
        L.push('  你聊过它、没收藏，现在记录也不剩了 —— **记录是救不回来了**。');
        L.push('  🔑 **但卡还在。** 现在去收藏它、或者随手聊一条，入口就保住了；');
        L.push('     不然哪天它下架或被作者设为私密，你连"我聊过这个人"这件事都再也查不到。');
        L.push('     （上面那栏 💛 是记录也还在的，那批更值得先去收藏。）');
        L.push('');
        for (const r of target) L.push(`  ○ ${r.name}　${r.characterId}`);
        L.push('');
      }
    }

    // 🔑 clover 提的：报告里每一行都印了角色ID，可那串东西怎么用、能干什么，
    //    报告自己一个字都没说 —— 等于把最有用的东西白给了又收回去。
    //    平时 roleId 极难拿到（页面标题全是站名，网址里也只有 ID），
    //    而这份报告一次给你几百个。
    L.push('── 🔑 上面那些「角色ID」怎么用 ──');
    L.push('  每一行后面印的角色ID（roleId），就是这个角色在 mufy 上的门牌号。');
    L.push('  平时它很难拿到，而这份报告一次给了你全部 —— 有了它，不用求人也能把角色打开：');
    L.push('');
    L.push('    1. 在 mufy 里随便打开一个你还进得去的角色的聊天页；');
    L.push('    2. 看地址栏，里面有一段 roleId=xxxxxxxx-xxxx-xxxx-…；');
    L.push('    3. 把 roleId= 后面那一整串，换成你想找的那个角色的 ID，回车。');
    L.push('');
    L.push('  ✅ 只要那张卡还在（公开卡、或者你聊过它），基本都打得开 ——');
    L.push('     哪怕它已经从你的收藏、最近聊天列表里都翻不到了。');
    L.push('     几个月前聊过、现在怎么翻都翻不着的角色，用这一招最省事。');
    L.push('  ❌ 打不开的两种：作者把卡设为私密了；或者那是「仅链接可见」而你从没聊过的卡。');
    L.push('');
    L.push('  ⚠️ 地址里 sessionId= 后面那串是**你和它那一段对话**的编号，属于你个人。');
    L.push('     要把地址发给别人之前，先把 sessionId 那一段删掉');
    L.push('     （roleId 是全站共用的，公开无妨；sessionId 不是）。');
    L.push('');

    L.push('── 这份报告是怎么判的 ──');
    L.push('  🔑 先分清两件事：**卡**（角色本身还在不在）和**记录**（你和它聊的内容还在不在）。');
    L.push('     它们走的是两套接口，**卡打不开不代表记录查不出来** —— 所以下面每一行');
    L.push('     都会同时告诉你这两件事。');
    L.push('');
    L.push('  ✅ 正常　　＝ 卡在，且（有存档 或 「最后聊的那一段」里还有内容）');
    L.push('  🔒 已下架　＝ 接口**明确答复「没有这张卡」**（HTTP 500/404，连问三次都一样）。');
    L.push('               名字会显示成「已下架角色」—— 那是 mufy 给的，卡一下架');
    L.push('               连列表里的名字都被换掉了。实测这批**全都是你聊过的**角色。');
    L.push('               ⚠️ 设为私密的不在这里 —— 那种会被整个摘出列表，压根不会出现在报告里。');
    L.push('  🚫 打不开　＝ 接口一直回 **HTTP 503**（连问三次都一样，**不是网络抖动**）。');
    L.push('               实测这批**全都是「收藏了但从没聊过」的**，和 🔒 那种不是一回事。');
    L.push('               卡打不开，但记录照样查得出来，所以行里会写它自己的记录状态。');
    L.push('  💬 一条不剩＝ 卡在，但存档 0 段、「最后聊的那一段」也 0 条。');
    L.push('               卡还在就还有得救：去收藏或随手聊一条，入口能保住。');
    L.push('  📭 从没聊过＝ 没有存档，也没有「最后聊的那一段」。**这批是正常的**，');
    L.push('               公开卡从收藏里照样点得进去，只是你还没开聊。');
    L.push('  ❓ 没查出来＝ **连记录状态都没查出来**（存档或最后那段的接口这次失败了）。');
    L.push('               卡读不到已经不算在这里 —— 那种归 🔒 或 🚫。');
    L.push('');
    L.push('  ⚠️ 只看「最后聊的那一段」是判不出空不空的 —— 存档是另一套东西，');
    L.push('     完全可能存档满满而最后那段是空的。所以这里两边都查，都空才算空。');
    return L.join('\n');
  }

  // ---------- 人设面具 ----------
  // 面具和聊天记录是两套东西：它不挂在任何角色底下，是账号级的一份清单，
  // 所以走自己的接口、自己的导出路径，和上面那套角色/存档/对话完全不相干。
  //
  // ⚠️ /api/masks/query 是 POST，而且字段名是 page（不是聊天那边的 pageNum）；
  //    pageSize 上限 100（填 300 直接 400）。这三点都是实测出来的，别照抄聊天接口的写法。
  const MASK_FIELDS = [
    ['remark', '备注'],
    ['maskName', '名称'],
    ['gender', '性别'],
    ['description', '我的描述'],
    ['favorite', '我的喜好'],
    ['command', '指令'],
  ];

  // 返回 { list, total, truncated }：
  // total 是接口自己报的总数。有用户反馈**未订阅的账号只能导出现有的几个面具，
  // 其余的拿不到**——那是 mufy 那边的可见性限制，不是这里少翻了页。
  // 但「接口说有 N 个、实际只拿到 M 个」这件事必须喊出来：
  // 闷声导出更少的东西，比导不出来更糟（v1.8 那个静默吞数据的坑就是这么来的）。
  async function getMasks(report) {
    const list = [];
    let total = null;
    let page = 1;
    let truncated = false;
    for (;;) {
      const d = await api('/api/masks/query', { page, pageSize: 100 });
      const rows = (d && d.data) || [];
      if (d && typeof d.total === 'number') total = d.total;
      list.push(...rows);
      if (report && total) report(`  已读 ${list.length}/${total}`);
      if (!rows.length || d.hasNext === false) break;
      page += 1;
      if (page > 60) { truncated = true; break; } // 兜底，别让分页出岔子时空转
      await sleep(120);
    }
    return { list, total, truncated };
  }

  // 少拿到了就说清楚，并且这句话要能进文件，不能只活在会滚走的日志里
  function maskShortfallNote(count, total, truncated) {
    if (truncated) return `翻页翻到上限还没结束，只取回 ${count} 个，可能不全。`;
    if (total && count < total) {
      return `接口说这个账号共有 ${total} 个面具，实际只取回 ${count} 个，少了 ${total - count} 个。` +
        `多半是 mufy 对未订阅账号限制了可见数量——导出只能拿到你现在看得见的那些，脚本没有办法绕过。`;
    }
    return '';
  }

  // 面具标题：备注是列表里显示的那一行，最认得出来；备注为空才退到名称
  function maskTitle(m) {
    return String(m.remark || m.maskName || ('面具 ' + m.maskId)).trim() || ('面具 ' + m.maskId);
  }

  // level=1：一个面具一份文件；level=2：合并成一份时整体降一级。
  // ⚠️ 降级只能在这儿按结构做，绝不能事后拿正则去改整篇 —— 面具正文里本来就可能有
  //    以 "## " 开头的行（描述那栏经常是一整篇 markdown），正则会连正文一起改掉。
  //    实测一个 252 个面具的库里有 57 个正文自带标题行 —— 不是理论风险。
  function maskToMarkdown(m, exportedAt, level) {
    const h1 = '#'.repeat(level || 1);
    const h2 = '#'.repeat((level || 1) + 1);
    const head =
      `${h1} ${maskTitle(m)}\n\n` +
      `- 面具 ID：${m.maskId}\n` +
      (m.createdAt ? `- 创建时间：${new Date(m.createdAt).toLocaleString('zh-CN')}\n` : '') +
      `- 导出时间：${new Date(exportedAt).toLocaleString('zh-CN')}\n\n---\n`;
    // 六个字段一律留着，哪怕是空的 —— 空着也是事实，删掉了以后就看不出原来有没有
    const body = MASK_FIELDS
      .map(([k, label]) => {
        const v = String(m[k] == null ? '' : m[k]).trim();
        return `\n${h2} ${label}\n\n${v || '（空）'}\n`;
      })
      .join('');
    return head + body;
  }

  async function emitMasks(masks, opts, ts, report) {
    const exportedAt = new Date().toISOString();
    const base = `mufy_人设面具_${masks.length}个_${ts}`;

    if (!opts.split) {
      const text =
        `# 人设面具 · 共 ${masks.length} 个\n\n` +
        `导出时间：${new Date(exportedAt).toLocaleString('zh-CN')}\n\n` +
        masks.map((m) => '\n---\n\n' + maskToMarkdown(m, exportedAt, 2)).join('');
      download(base + '.md', text);
      if (opts.json) download(base + '.json', JSON.stringify({ exportedAt, count: masks.length, masks }, null, 2));
      report(`✅ 已合并导出 ${masks.length} 个面具`);
      return;
    }

    const used = new Set();
    const files = masks.map((m, i) => {
      const idx = String(i + 1).padStart(3, '0');
      let nm = `${idx}_${safeName(cut(maskTitle(m), 40))}.md`;
      while (used.has(nm)) nm = nm.replace(/\.md$/, '_.md');
      used.add(nm);
      return { name: nm, text: maskToMarkdown(m, exportedAt), date: new Date(m.createdAt || exportedAt) };
    });

    // 目录要用上面刚定好的文件名，所以必须在 unshift 之前算完
    const toc =
      `# 人设面具 · 共 ${masks.length} 个\n\n` +
      `导出时间：${new Date(exportedAt).toLocaleString('zh-CN')}\n\n` +
      `顺序与 mufy 面具库里的一致。\n\n` +
      (opts.maskNote ? `> 🔴 **${opts.maskNote}**\n\n` : '') +
      masks
        .map((m, i) => {
          const nm = String(m.maskName || '').trim();
          const g = String(m.gender || '').trim();
          return `${i + 1}. [${files[i].name}](${linkTarget(files[i].name)})　${nm}${g ? ' · ' + g : ''}`;
        })
        .join('\n') + '\n';

    files.unshift({ name: '00_目录.md', text: toc, date: new Date(exportedAt) });

    if (opts.json) {
      files.push({
        name: '_原始数据.json',
        text: JSON.stringify({ exportedAt, count: masks.length, masks }, null, 2),
        date: new Date(exportedAt),
      });
    }

    report(`打包 ${files.length} 个文件…`);
    const zip = await makeZip(files, (a, b) => report(`  压缩 ${a}/${b}`), undefined, opts);
    downloadBlob(base + '.zip', zip);
    report(`✅ ${masks.length} 个面具已打包，ZIP 大小 ${(zip.size / 1048576).toFixed(2)} MB`);
  }

  // ---------- 角色卡（你自己创建的那些） ----------
  // 和面具一样是账号级的东西，但有三个坑，都是实测踩出来的：
  //
  //  1. **作者视角的完整卡片只在 POST /api/characters/metadata（body {id}）里。**
  //     GET /api/characters/get 是读者视角：人设、情节设定、输出设定、样例对话、正则
  //     一概没有，只有 45 个展示用字段。拿错接口会以为卡是空的。
  //  2. **「逆境处理」不在扁平字段里**，藏在 charaPromptJson.single.charaRole.adversityPrompt。
  //     多角色卡走 charaPromptJson.multi（数组）。
  //  3. **图片只有 URL**（cdn.mufy.ai），真要留底得自己去抓。实测那个 CDN 放行跨域。
  //
  // 为什么有这条路（官方明明有「导出引继码」）：那份 XML 把**小剧场**和**全局美化**
  // 整段 AES 加密了（base64 解开是 {salt,iv,ciphertext}），正文其余部分倒是明文、
  // 且与接口逐字一致（拿真实自制卡逐字段 SHA-256 比对过）。可那两块往往是整张卡里最长的部分，
  // 是卡主自己写的东西，在官方文件里自己读不了；图片也只有链接。
  // 我们不碰它的加密——**接口本来就给明文**，直接落地即可。

  const CARD_FIELDS = [
    ['description', '角色介绍'],
    ['charaPrompt', '人设'],
    ['__adversity', '逆境处理'],
    ['greeting', '开场设计'],
    ['codeRenderContent', '小剧场'],
    ['optimizationCode', '全局美化'],
    ['plotSetting', '情节设定'],
    ['outputSetting', '输出设定'],
    ['styleSamples', '样例对话与文风'],
    ['worldLore', '资料库'],
    ['items', '物品栏'],
    ['defaultMaskDescription', '默认认知'],
    ['__chef', '厨子の厨艺分享'],
  ];

  async function getMyCards(report) {
    const me = await api('/api/users/current');
    const uid = me && (me.userId || me.id);
    if (!uid) throw new Error('取不到你的用户 ID，请刷新 mufy 页面再试。');
    const rows = await api('/api/characters/list?creatorId=' + encodeURIComponent(uid));
    const list = Array.isArray(rows) ? rows : (rows && (rows.data || rows.list)) || [];
    if (report) report(`你创建了 ${list.length} 张角色卡。`);

    const out = [];
    for (const c of list) {
      if (!c.characterId) continue;
      report(`【${c.name}】读取完整卡片…`);
      out.push({ characterId: c.characterId, name: c.name, meta: await api('/api/characters/metadata', { id: c.characterId }) });
      await sleep(150);
    }
    return out;
  }

  // charaPromptJson 里的分角色信息。单角色卡在 single.charaRole，多角色卡在 multi[]。
  function cardRoles(meta) {
    const j = meta && meta.charaPromptJson;
    if (!j) return [];
    if (Array.isArray(j.multi) && j.multi.length) return j.multi;
    if (j.single && j.single.charaRole) return [j.single.charaRole];
    return [];
  }

  function cardAdversity(meta) {
    return cardRoles(meta)
      .map((r) => String((r && r.adversityPrompt) || '').trim())
      .filter(Boolean)
      .join('\n\n');
  }

  // 值可能是字符串，也可能是数组/对象（资料库、物品栏）。对象一律按 JSON 落，别拍扁。
  function cardValue(v) {
    if (v == null) return '';
    if (typeof v === 'string') return v.trim();
    if (Array.isArray(v) && !v.length) return '';
    if (typeof v === 'object') {
      const s = JSON.stringify(v, null, 2);
      return s === '{}' || s === '[]' || s === '{\n  "items": []\n}' ? '' : '```json\n' + s + '\n```';
    }
    return String(v);
  }

  function cardToMarkdown(card, exportedAt, level) {
    const m = card.meta || {};
    const h1 = '#'.repeat(level || 1);
    const h2 = '#'.repeat((level || 1) + 1);
    const h3 = '#'.repeat((level || 1) + 2);
    const yn = (b) => (b ? '是' : '否');

    let out =
      `${h1} ${card.name}\n\n` +
      `- 角色 ID：${card.characterId}\n` +
      `- 性别：${m.genderText || m.gender}　年龄：${m.age}\n` +
      `- NSFW：${yn(m.isNsfw)}　OC：${yn(m.isOc)}　AI 生成：${yn(m.isAi)}\n` +
      (m.tags && m.tags.length ? `- 标签：${m.tags.join('、')}\n` : '') +
      `- 导出时间：${new Date(exportedAt).toLocaleString('zh-CN')}\n`;

    // 图片：抓下来了就写文件名，没抓下来照实说，并留下原链接
    for (const im of card.images || []) {
      out += im.file
        ? `- ${im.label}：\`${im.file}\`（已随包保存）\n`
        : `- ${im.label}：**没抓下来**（${im.error}）　原链接：${im.url}\n`;
    }
    out += '\n---\n';

    for (const [k, label] of CARD_FIELDS) {
      const v =
        k === '__adversity' ? cardAdversity(m)
        : k === '__chef' ? [String(m.creatorDescriptionTitle || '').trim(), String(m.creatorDescription || '').trim()].filter(Boolean).join('\n')
        : cardValue(m[k]);
      out += `\n${h2} ${label}\n\n${v || '（空）'}\n`;
    }

    // 正则条目：一条一小节，别挤成一坨 JSON
    const rules = Array.isArray(m.regexRules) ? m.regexRules : [];
    out += `\n${h2} 正则条目（${rules.length} 条）\n`;
    if (!rules.length) out += '\n（空）\n';
    rules.forEach((r, i) => {
      out +=
        `\n${h3} ${i + 1}. ${r.ruleName || '(未命名)'}\n\n` +
        `- 启用：${yn(r.enabled)}　可见：${yn(r.visibility)}　模式：${r.mode}\n` +
        (r.targetSymbol ? `- 作用对象：${r.targetSymbol}\n` : '') +
        `\n**匹配**\n\n\`\`\`\n${r.regPattern || r.regexPattern || ''}\n\`\`\`\n` +
        `\n**替换为**\n\n\`\`\`\n${r.replaceString || ''}\n\`\`\`\n`;
    });

    return out;
  }

  // 图片走 cdn.mufy.ai。抓不到不算致命，记下来继续——但绝不静默跳过。
  async function fetchCardImages(card, report) {
    const m = card.meta || {};
    const want = [['头像', m.avatarUrl], ['封面', m.backgroundUrl]];
    const out = [];
    for (const [label, url] of want) {
      if (!url) continue;
      try {
        const res = await fetch(url);
        if (!res.ok) throw new Error('HTTP ' + res.status);
        const blob = await res.blob();
        const ext = (blob.type.split('/')[1] || 'jpg').replace('jpeg', 'jpg');
        out.push({ label, url, file: `${label}.${ext}`, bytes: new Uint8Array(await blob.arrayBuffer()) });
      } catch (e) {
        report(`  ⚠️ 【${card.name}】${label}没抓下来：${e.message}`);
        out.push({ label, url, error: e.message });
      }
    }
    return out;
  }

  async function emitCards(cards, opts, ts, report) {
    const exportedAt = new Date().toISOString();
    const base = `mufy_角色卡_${cards.length}张_${ts}`;

    if (!opts.split) {
      // 合并模式不带图片（图是二进制，塞不进一份 md）
      const text =
        `# 我创建的角色卡 · 共 ${cards.length} 张\n\n` +
        `导出时间：${new Date(exportedAt).toLocaleString('zh-CN')}\n\n` +
        `> 这份不含图片。要图请改用「每张卡一个文件夹（打包成 ZIP）」。\n` +
        cards.map((c) => '\n---\n\n' + cardToMarkdown(c, exportedAt, 2)).join('');
      download(base + '.md', text);
      if (opts.json) download(base + '.json', JSON.stringify({ exportedAt, count: cards.length, cards: cards.map((c) => ({ characterId: c.characterId, name: c.name, meta: c.meta })) }, null, 2));
      report(`✅ 已合并导出 ${cards.length} 张角色卡（不含图片）`);
      return;
    }

    const files = [];
    const usedDir = new Set();
    const dirs = [];
    for (let i = 0; i < cards.length; i++) {
      const c = cards[i];
      let dir = `${String(i + 1).padStart(2, '0')}_${safeName(cut(c.name, 40))}`;
      while (usedDir.has(dir)) dir += '_';
      usedDir.add(dir);
      dirs.push(dir);

      report(`【${c.name}】抓图片…`);
      c.images = await fetchCardImages(c, report);

      files.push({ name: `${dir}/卡片.md`, text: cardToMarkdown(c, exportedAt, 1), date: new Date(exportedAt) });
      if (opts.json) {
        files.push({ name: `${dir}/卡片.json`, text: JSON.stringify({ characterId: c.characterId, name: c.name, meta: c.meta }, null, 2), date: new Date(exportedAt) });
      }
      for (const im of c.images) {
        if (im.bytes) files.push({ name: `${dir}/${im.file}`, bytes: im.bytes, date: new Date(exportedAt), store: true });
      }
    }

    const missing = cards.reduce((n, c) => n + (c.images || []).filter((x) => !x.file).length, 0);
    files.unshift({
      name: '00_目录.md',
      text:
        `# 我创建的角色卡 · 共 ${cards.length} 张\n\n` +
        `导出时间：${new Date(exportedAt).toLocaleString('zh-CN')}\n\n` +
        cards.map((c, i) => `${i + 1}. [${dirs[i]}/卡片.md](${linkTarget(dirs[i])}/%E5%8D%A1%E7%89%87.md)　${c.name}`).join('\n') +
        '\n\n> 「小剧场」和「全局美化」在官方的引继码 XML 里是加密的，这里是明文。\n' +
        (missing ? `\n> ⚠️ 有 ${missing} 张图片没抓下来，见各自卡片开头的红字。\n` : ''),
      date: new Date(exportedAt),
    });

    report(`打包 ${files.length} 个文件…`);
    const zip = await makeZip(files, (a, b) => report(`  压缩 ${a}/${b}`), undefined, opts);
    downloadBlob(base + '.zip', zip);
    report(`✅ ${cards.length} 张角色卡已打包，ZIP 大小 ${(zip.size / 1048576).toFixed(2)} MB`);
    if (missing) report(`🔴 有 ${missing} 张图片没抓下来（卡片开头有记）。`);
  }

  // 一段对话的内容指纹。用来认出「同一份聊天记录被导了两遍」：
  // 在 mufy 里把某个存档**载入**之后，它同时又成了这个角色的「最后一次聊天」，
  // 于是存档那条路和 lastSessionId 那条路各给一个 sessionId，内容却一模一样
  // （用户报的症状：两段的条数和文件大小分毫不差）。
  // 🔴 不要为了比对去拼一个完整的大字符串 —— 一段一万轮的对话就是几 MB，
  //    几十段一起拼必然把内存顶爆（这脚本已经为 OOM 改过两版了）。
  //    这里逐字滚哈希，不留中间串；条数 + 总字数 + 两个独立哈希一起当键，
  //    要撞上得四项同时撞，实际就是同一份内容。
  function sessionFingerprint(s) {
    let h1 = 0x811c9dc5, h2 = 0x1505, n = 0;
    for (const m of s.dialogs || []) {
      const t = (m.role || '') + '\u0000' + contentToText(m.content);
      n += t.length;
      for (let i = 0; i < t.length; i++) {
        const c = t.charCodeAt(i);
        h1 = Math.imul(h1 ^ c, 16777619) >>> 0;
        h2 = (Math.imul(h2, 33) + c) >>> 0;
      }
    }
    return `${(s.dialogs || []).length}:${n}:${h1.toString(36)}:${h2.toString(36)}`;
  }

  // 同一份内容的两段里留哪一段：有存档的优先（标题能用存档备注，时间也是真的），
  // 都有或都没有就留先遇到的那个。
  function betterOfDup(a, b) {
    const ar = (a.archives || []).length ? 1 : 0;
    const br = (b.archives || []).length ? 1 : 0;
    return br > ar ? b : a;
  }

  // 一批里最多攥多少字。超过就主动停手，别等浏览器杀进程（见下面 collectCharacter 里的说明）。
  // 4000 万字 ≈ 内存里 80MB 的字符串，而渲染 Markdown 还要再复制一份、打包又要一份，
  // 所以真实占用是这个数的三倍上下——已经贴着桌面浏览器的天花板了。
  // 只在「一批」的范围内计数：填了分批就自然不会撞到，这道闸是给没分批的人兜底的。
  const TOO_BIG_CHARS = 40000000;


  // ---------- 抢救：一段太大，拆开导 ----------
  // 🔴 2026-08-25 一位用户卡住了：她某个角色的**一段**有 9726 条 / 5015 万字，
  //    「每包最多多少段对话」填到 1 都导不出来 —— 因为分包的最小单位就是 1 段，
  //    而撑爆的正是这 1 段（见 collectCharacter 里那条判据）。
  //
  // 🔴🔴 **不要在这条路上做「折叠重复」。**
  //    第一版设计过一套「把重复内容折叠起来、存重复单元+次数以便无损还原」的方案，
  //    前提是暴走 ＝ 同一段话循环。**这个前提是错的**：mufy 的模型暴走时吐的是
  //    **每次都不一样的新正文**，不是循环。内容不一样 ＝ 每个字都是真的，
  //    折叠就成了真删东西。所以这条路的原则很硬：**一个字都不动，只按字数切开**。
  //
  //    做法也和 collectCharacter 那条路完全不同：它是「整段进内存 → 再打包」，
  //    这里是**边翻页边出文件** —— 攒够一包就渲染、下载、扔掉，
  //    内存峰值只跟「一包多大」有关，**跟这一段有多大无关**。
  const PART_CHARS_DEFAULT_万 = 500;   // 每包 500 万字 ≈ 10MB 的 .md
  // ⚠️ 小数字别硬换算成「万」：4000 字写成「0 万字」，用户只会以为这一段是空的
  const 字数 = (n) => (n >= 10000 ? (n / 10000).toFixed(1) + ' 万字' : n + ' 字');
  const PART_PAGE_SIZE = 200;
  const PART_MAX_PAGES = 2000;         // 200 × 2000 ＝ 40 万条，防失控用

  // 疑似从哪一条开始暴走。
  // ⚠️ 这是**启发式**，所以话只能说「疑似」。它的用处不是给谁定罪，而是让你知道
  //    「前几包是我真正的聊天，后面几包是暴走出来的」—— 不然几十个文件你不知道从哪读。
  // 判据：拿前 20% 的中位数当基线，找第一条「超过基线 10 倍」、**而且后面也一直大**的。
  //       只偶尔长一条（写了段长回复）不算。
  function guessRunawayStart(lens) {
    if (lens.length < 40) return null;
    const headN = Math.max(20, Math.floor(lens.length * 0.2));
    const head = lens.slice(0, headN).slice().sort((a, b) => a - b);
    const base = head[Math.floor(head.length / 2)] || 0;
    if (base <= 0) return null;
    const 门槛 = Math.max(base * 10, 20000);
    for (let i = 0; i < lens.length; i++) {
      if (lens[i] < 门槛) continue;
      const rest = lens.length - i;
      let big = 0;
      for (let j = i; j < lens.length; j++) if (lens[j] >= 门槛) big++;
      if (big >= Math.max(3, rest * 0.3)) return { 第几条: i + 1, 基线: base, 门槛 };
    }
    return null;
  }

  // 边翻页边出包。onPart(msgs, partNo, from, to) 由调用方负责渲染＋下载＋释放。
  // 🔴 停止判据和 getDialogs 保持一致，别改回「信 total」那一套（那个坑咬过三次）：
  //    满页 → 后面还可能有，继续；不满 / 空 / 一条新 ID 都没有 / hasNext===false → 到头。
  // 🔴 某一页失败**不抛**：已经出的包是真的，不能因为最后一页抖了一下就全没。
  async function streamSessionParts(sessionId, characterId, partChars, onPart) {
    const seen = new Set();
    const lens = [];
    let buf = [], bufChars = 0, partNo = 0, got = 0;
    let expected = null, stopped = '';
    let asc = true, desc = true, prevT = null;
    let earliest = '', latest = '';
    let page = 1;
    for (;;) {
      let d;
      try {
        d = await api(`/api/dialogs/query?sessionId=${encodeURIComponent(sessionId)}` +
                      `&characterId=${encodeURIComponent(characterId)}&pageNum=${page}&pageSize=${PART_PAGE_SIZE}`);
      } catch (e) {
        if (/续不上登录态/.test(e.message)) throw e;   // 掉登录是整批的事
        stopped = `第 ${page} 页取失败：${e.message}`;
        break;
      }
      const rows = (d && d.data) || [];
      if (expected === null && d && typeof d.total === 'number') expected = d.total;
      let fresh = 0;
      for (const m of rows) {
        if (seen.has(m.dialogsId)) continue;
        seen.add(m.dialogsId); fresh++;
        // 接口给的顺序不保证是按时间的（getDialogs 结尾要 sort 就是因为这个）。
        // 这里没法全局排序（全局就意味着全进内存），所以**记下方向**，
        // 每包内部自己排好，方向再写进报告和文件抬头 —— 不能让人猜。
        const t = m.createdTime ? new Date(m.createdTime).getTime() : null;
        if (t !== null) {
          if (prevT !== null) { if (t < prevT) asc = false; if (t > prevT) desc = false; }
          prevT = t;
          const s = String(m.createdTime).slice(0, 16).replace('T', ' ');
          if (!earliest || s < earliest) earliest = s;
          if (!latest || s > latest) latest = s;
        }
        const n = typeof m.content === 'string' ? m.content.length
          : (m.content ? JSON.stringify(m.content).length : 0);
        lens.push(n);
        got += 1;
        buf.push(m); bufChars += n;
        if (bufChars >= partChars) {
          partNo += 1;
          // 方向按「到目前为止看到的」传出去：等整段跑完才算就晚了，
          // 那时候文件早出完了，抬头里那句提示永远是 false。
          await onPart(buf, partNo, got - buf.length + 1, got, bufChars, desc && !asc);
          buf = []; bufChars = 0;      // 🔑 出完就扔 —— 这一行就是这条路存在的理由
        }
      }
      if (!fresh || rows.length < PART_PAGE_SIZE || (d && d.hasNext === false)) break;
      page += 1;
      if (page > PART_MAX_PAGES) { stopped = `翻到第 ${PART_MAX_PAGES} 页上限还没结束，可能没取全`; break; }
      await sleep(120);
    }
    if (buf.length) { partNo += 1; await onPart(buf, partNo, got - buf.length + 1, got, bufChars, desc && !asc); }
    return { got, expected, parts: partNo, stopped, lens, asc, desc, earliest, latest };
  }

  // 一包 → 一份 .md。内容一个字不删，只是分开装。
  function partToMarkdown(info, msgs, opts) {
    const L = [];
    L.push(`# ${info.charName} · 第 ${info.segNo} 段 · 第 ${info.from}–${info.to} 条`);
    L.push('');
    L.push(`- 角色 ID：\`${info.characterId}\``);
    L.push(`- session：\`${info.sessionId}\``);
    L.push(`- 这一包：${msgs.length} 条，约 ${字数(info.chars)}`);
    L.push(`- 导出时间：${new Date().toLocaleString('zh-CN')}`);
    if (info.desc) L.push('- ⚠️ 接口是按**从新到旧**给的，所以第 1 包是最近的那部分，包号越大越早');
    if (opts.tidy) L.push('- 已清理 `<think>` 与状态栏 HTML（完整原文看同名 .json）');
    L.push('');
    L.push('> 🚑 这是「拆开导」出来的一包。这一段整段导会把浏览器撑爆，所以按字数切开了。');
    L.push('> **内容一个字都没删**，只是分成几个文件装。');
    L.push('', '---', '');
    // 包内自己排好序：接口顺序不保证，但一包是有界的，排得起
    const sorted = msgs.slice().sort((a, b) => new Date(a.createdTime || 0) - new Date(b.createdTime || 0));
    for (const m of sorted) {
      const who = m.role === 'user' ? '🩷 我' : m.role === 'assistant' ? `🖤 ${info.charName}` : m.role;
      const t = m.createdTime ? new Date(m.createdTime).toLocaleString('zh-CN') : '';
      let body = contentToText(m.content);
      if (opts.tidy) body = tidy(body);
      if (!body.trim()) continue;
      L.push(`**${who}**　<sub>${t}</sub>`, '', body, '');
    }
    return L.join('\n');
  }

  // ---------- 组装一个角色的导出内容 ----------
  // liveSessionId = 角色列表里的 lastSessionId，也就是这个角色"活着的"那段对话。
  // ⚠️ 只走存档列表会漏掉它：你聊过但从没按"保存"的对话，存档接口根本不列。
  //    实测在一个 200+ 角色的账号上，有 102 个角色属于这种情况，
//    合计 1356 条消息（最多的一个 112 条）曾被整段漏掉。
  // offset/limit 是「分批导」用的：**只抓这一批的对话**，打包完就放掉再抓下一批。
  // 光切 ZIP 不够——不切这里的话，一个角色的全部对话还是会先整个进内存
  // （有用户一万轮 / 178 段，光这一步就 out of memory）。
  // lastInteracted 只在角色列表那条记录上有（`characters/get` 的 45 个字段里没有），
  // 所以要从调用方一路带下来。它是「聊过但一条都取不到」这种情况下唯一的旁证：
  // 有互动时间 ＝ 你确实跟这个角色互动过，不是从没点开过。
  async function collectCharacter(characterId, opts, report, limit, liveSessionId, offset, lastInteracted, listName) {
    const got = await getCharacter(characterId);
    const { greeting, lastSessionId, missing } = got;
    // 🔑 卡取不到时，**角色列表里那个名字还是好的**（2026-08-14 实测：被删卡的角色
    //    `characters/get` 500，但它仍在 query_session 里、name 完好）。
    //    以前一律退成 characterId 前八位，于是文件名平白变成一串 hex ——
    //    有列表名就用列表名，没有才退 hex。
    //    ⚠️ 撞名预扫算的就是 safeName(列表名)，这样两边用的是同一个字符串，
    //    比以前更一致（v1.20 那个坑正是"判重比的不是最终生效的那个"）。
    const name = (missing && listName) ? listName : got.name;
    // 🔴 列表那条路会把 lastSessionId 传进来；「手动填 ID」和「当前角色」不会。
    //    不补上的话，一个只有「聊过没保存」内容的角色，用手动 ID 去导会导出 0 段——
    //    而同一个角色走「全部聊过的角色」却是有内容的。README 又恰好教人
    //    「失败了用手动填 ID 补一遍」，不补这里那句话就是错的。
    if (!liveSessionId && lastSessionId) liveSessionId = lastSessionId;
    // 🔴 自动载入会把 lastSessionId 挪到刚载入的那段上。分批导时同一个角色要进来好几次，
    //    第二批再读 lastSessionId 就会把「载入出来的副本」当成当前段多塞一段进列表，
    //    后面的批次整体错一位（漏掉一段）。所以第一次进来时把它钉住，之后一律用钉住的。
    opts._origLive = opts._origLive || new Map();
    if (opts._origLive.has(characterId)) liveSessionId = opts._origLive.get(characterId);
    else opts._origLive.set(characterId, liveSessionId || null);
    // 卡取不到这件事必须当场说 —— 它是「名字怎么变成一串 hex」和
    // 「为什么只导出了一部分」两个问题的共同答案，沉默着最坑人。
    // 卡取不到这件事必须当场说 —— 但要分清两种情况，它们的后果完全不同
    // （2026-08-14 实测）：
    //   · **作者删了卡**：角色**仍在**「聊过的角色」列表里，名字和 lastSessionId 都还在
    //     → 照常导得出来，连没存过档的段都在，只是没有开场白；
    //   · **作者把卡设为私密**：mufy 把这个角色**从列表里摘掉**，于是拿不到 lastSessionId
    //     → 没存过档的段够不着，得走救援那条路。
    // 两种在 `characters/get` 上长得一模一样（都是 500），所以别硬说是哪一种。
    if (missing) {
      sawCardMissing = true;
      report(`  ⚠️ 这个角色的卡在 mufy 那边取不到了（作者删了卡、或者把卡设为私密）。开场白拿不到了。`);
      if (listName) {
        report('     不过它还在你的「聊过的角色」列表里，名字和「最后一段」的线索都在，照常导。');
      } else if (!liveSessionId) {
        report('     🔴 顺带丢掉的还有「最后聊的那一段」的线索（它和卡在同一个返回里）——');
        report('     所以**没存过档的段这条路够不着**。救法：用「救回卡已消失的角色」那一项。');
      }
    }
    report(`【${name}】读取存档列表…`);
    const archives = await getArchives(characterId);

    // 按 sourceSessionId 去重；同一 session 多次存档只跑一次
    const bySession = new Map();
    for (const a of archives) {
      const sid = a.sourceSessionId;
      if (!sid) continue;
      if (!bySession.has(sid)) bySession.set(sid, { sessionId: sid, archives: [] });
      bySession.get(sid).archives.push(a);
    }

    // 把当前正在聊的 session 也算进去（它可能还没存档）
    const cur = qs('sessionId');
    if (cur && qs('roleId') === characterId && !bySession.has(cur)) {
      bySession.set(cur, { sessionId: cur, archives: [], current: true });
    }
    // 这个角色最后聊的那段——没存过档就只能从这儿捞
    if (liveSessionId && !bySession.has(liveSessionId)) {
      bySession.set(liveSessionId, { sessionId: liveSessionId, archives: [], current: true });
    }

    // 「只要正在聊的这一段」：用户提的——他只想留当下这一段，不想把几十个老存档也导一遍。
    // 认哪一段：优先用地址栏里的 sessionId（他此刻正开着的那个），否则退回 lastSessionId。
    if (opts.liveOnly) {
      const want = (qs('roleId') === characterId && qs('sessionId')) || liveSessionId;
      if (!want) {
        throw new Error('看不出你正在聊哪一段：请在那个角色的聊天页里用这一项，' +
                        '或者改用「当前角色（本页·全部存档）」。');
      }
      const one = bySession.get(want) || { sessionId: want, archives: [], current: true };
      bySession.clear();
      bySession.set(want, one);
      report(`【${name}】只导正在聊的这一段（${want.slice(0, 8)}…）`);
    }

    let list = [...bySession.values()];
    // 🔴 分批必须切在排序之后，否则「第 1–50 段」是按接口返回的顺序切的，
    //    对人没有意义、批次之间也不稳定。这里用存档时间预排一次（新的在前），
    //    正在聊的那段没有存档时间，当作最新。抓完之后的最终排序用的是同一把尺子，
    //    所以批内顺序与整体一致。
    const preTime = (it) =>
      it.archives && it.archives.length ? new Date(it.archives[0].createdAt).getTime() || 0 : Infinity;
    // 排序方向跟着 opts.oldestFirst 走：分批是在这一步之后切的，
    // 所以把方向定在这里，批次范围、书名里的「第几到第几段」、段号才会全都一致。
    list.sort((a, b) => (opts.oldestFirst ? preTime(a) - preTime(b) : preTime(b) - preTime(a)));
    const totalSessions = list.length;
    const from = offset || 0;
    if (limit) list = list.slice(from, from + limit);
    else if (from) list = list.slice(from);
    // 🔴 v1.54：「每包最多 20 段」常被读成「20 轮」。总段数装得进一个包时，
    //    别再写「本批抓第 1–1 段」—— 那句话让人以为后面还有第二批（2026-12-05 用户反馈）。
    if (limit && !from && totalSessions <= limit) {
      report(`【${name}】共 ${archives.length} 条存档 / ${totalSessions} 段 → 一个包就装得下，` +
             `这就是全部，不会有第二个包。`);
      report('  （「每包最多多少段」数的是「段」——一个存档或正在聊的那一场算一段，不是「轮」。' +
             '一段聊得再长也只算 1 段，想把一段切成几个文件请用范围里的「🚑 拆开导」。）');
    } else {
      report(
        limit || from
          ? `【${name}】共 ${archives.length} 条存档 / ${totalSessions} 段 → 本批抓第 ${from + 1}–${from + list.length} 段`
          : `【${name}】共 ${archives.length} 条存档 → ${list.length} 个对话待抓取`
      );
    }

    const sessions = [];
    let i = 0;
    let acc = 0;              // 这一批已经攥在手里的正文字数
    for (const item of list) {
      i += 1;
      report(`【${name}】(${i}/${list.length}) 抓取 ${item.sessionId.slice(0, 8)}…` +
        (item.current ? '（你当前正在聊的对话，还没存档）' : '') +
        (item.viaLoad ? '（同一段的另一条存档）' : ''));
      // viaLoad：同一段存过好几次档时拆出来的「另一条存档」，原会话已经问过是空的，直接走载入
      let r = item.viaLoad
        ? { dialogs: [], expected: null, beyond: 0, earliest: '', incomplete: false, reason: '' }
        : await getDialogs(item.sessionId, characterId);

      // 🔓 接口一条都不给、但手里有存档 → 替她点「载入」（见 loadArchive 上面那段）
      let loaded = false;
      if (!r.dialogs.length) {
        const r2 = await loadIntoItem(characterId, item, list, i, opts, report, name, liveSessionId);
        if (r2) { r = r2; loaded = r2.dialogs.length > 0; }
      }
      let dialogs = r.dialogs;
      let err = r.incomplete ? r.reason : null;
      // 接口报的总数是假的、我们又往后多翻出了东西 —— 这件事必须说一声，
      // 不然用户会以为「1000 条」就是全部（这正是 v1.33 要修的那个静默）。
      if (r.beyond) {
        report(`  📈 接口说只有 ${r.dialogs.length - r.beyond} 条，往后又翻出 ${r.beyond} 条，实际共 ${r.dialogs.length} 条。`);
      }
      // 🔎 长段体检（v1.35）：把「接口说多少 / 实际多少 / 最早一条是哪天」摊开。
      //    这一行是为了**结束来回**：用户自己就能判断「是不是缺了前面」，
      //    不用再导第二遍、也不用回来问我们。同样的话会写进 00_目录.md。
      if (r.dialogs.length >= 500) {
        // v1.54：对得上就明说「一条不少」—— 光摆两个数字，用户还是会怀疑前面缺了
        const whole = !r.incomplete && r.expected != null && r.dialogs.length >= r.expected;
        report(`  🔎 长段体检：接口说 ${r.expected == null ? '?' : r.expected} 条，实际取到 ` +
               `${r.dialogs.length} 条，最早一条 ${r.earliest || '未知'}。` +
               (whole ? '✅ 一条不少，从这一段的第一条开始都在。' : ''));
        if (whole) {
          report('     文件打开后只看到前面一截？多半是手机自带的查看器打不开这么大的文件，' +
                 '换 README 里的阅读器打开、翻到最后核对。');
        }
      }
      if (r.incomplete) {
        opts.incompleteCount = (opts.incompleteCount || 0) + 1;
        // 光报个数量没用 —— 用户拿到「有 2 段没导完整」之后只能一个个文件点开找。
        // 把是谁、哪一段、差多少记下来，结尾直接列出来。
        (opts.incompleteList = opts.incompleteList || []).push({
          name,
          when: item.archives && item.archives.length
            ? String(item.archives[0].createdAt || '').slice(0, 10)
            : (dialogs.length ? String(dialogs[dialogs.length - 1].createdTime || '').slice(0, 10) : ''),
          reason: r.reason,
        });
        report(`  ⚠️ 不完整：${r.reason}`);
      }

      // 只有一条都没抓到才退回存档里那一问一答。
      // 千万别在「抓到一部分」时也退回去 —— 那等于把几百条换成 2 条。
      //
      // 🔴 这条退路以前是**完全沉默**的：接口对某个 session 一条对话都不给，
      //    我们就默默写下存档里那一问一答，出来是个 1KB 的文件、里面只有几句话，
      //    而用户以为那就是当年聊的全部（真收到过截图：同一个角色，别的段 2.8MB，
      //    这两段 1KB）。很久以前的存档特别容易这样。
      //    ——「部分成功必须能被看见」，所以现在标出来，并且给出救法：
      //    用户实测在 mufy 里把这个存档「载入」成当前对话后重新导，就能拿到全文。
      let fromArchiveOnly = false;
      if (!dialogs.length && item.archives.length) {
        const a = item.archives[0];
        dialogs = [
          { role: 'user', content: a.user_content, createdTime: a.createdAt, __fromArchive: true },
          { role: 'assistant', content: a.assistant_content, createdTime: a.createdAt, __fromArchive: true },
        ];
        fromArchiveOnly = true;
        opts.stubCount = (opts.stubCount || 0) + 1;
        (opts.stubList = opts.stubList || []).push({
          name,
          when: String(item.archives[0].createdAt || '').slice(0, 10),
          remark: item.archives.map((x) => x.remark).filter(Boolean).join(' / '),
        });
        report(opts.autoLoad
          ? `  🔴 自动载入也没救回来，只留下了存档摘要（一问一答）`
          : `  🔴 只拿到存档摘要（接口一条对话都没给）——勾上「自动载入」再导一次就能拿到全文`);
      }

      sessions.push({
        sessionId: item.sessionId,
        isCurrent: !!item.current,
        fromArchiveOnly,
        loadedFromArchive: loaded,   // 原会话被清空、靠自动载入还原出来的
        archives: item.archives.map((a) => ({
          archiveId: a.archiveId,
          remark: a.remark || '',
          createdAt: a.createdAt,
        })),
        error: err,
        incomplete: !!r.incomplete,
        expectedCount: r.expected,
        messageCount: dialogs.length,
        earliest: r.earliest,
        dialogs,
      });

      // 🔴 在浏览器把整个标签页干掉之前先停手。
      //    有用户一万轮 / 178 段，而且每轮都手工粘了几万字的长期记忆——
      //    抓到第 40 段左右**渲染进程直接被杀**（浏览器自己弹「此页存在问题 / Out of Memory」）。
      //    进程一死，我们的 try/catch、日志、面板全都没了，
      //    「内存不够就填分批」这句话根本没机会说出口。所以必须**主动**停。
      //    判据用「攥在手里的字数」而不是「段数」：段多但每段很小是完全没问题的
      //    （实测 53 段一次导没事），真正撑爆浏览器的是内容体量。
      const thisChars = dialogs.reduce((n, d) => n + (typeof d.content === 'string'
        ? d.content.length
        : (d.content ? JSON.stringify(d.content).length : 0)), 0);
      acc += thisChars;
      // 🔴 判据必须是「**一段**就撑爆了没有」，不是「填没填分包」。
      //    以前这里只看 opts.chunk，于是 chunk 已经是 1 时算出
      //    Math.max(1, Math.floor(1/2)) === 1 —— 脚本在劝人「把 1 改小一点，比如 1」。
      //    用户照做只会再撞一次，还以为是自己填错了。
      //    2026-08-25 一位用户就卡在这儿：她那一段 **9726 条 / 5015 万字**，
      //    而「每包最多多少段」的最小单位就是 1 段 —— 撑爆的正是这 1 段，
      //    **这条路在原理上就走不通**，再怎么调都没有用。
      //    两种情况的救法完全不同，所以话也必须分开说。
      if (thisChars > TOO_BIG_CHARS) {
        const 这段万 = Math.round(thisChars / 10000);
        throw new Error(
          `**单独这一段**就太大了：第 ${from + i} 段有 ${dialogs.length} 条消息、约 ${这段万} 万字，` +
          `再往下会把整个标签页撑爆（浏览器直接崩，连日志都留不下）。` +
          `⚠️ 分包救不了这种 ——「每包最多多少段」的最小单位就是 1 段，而撑爆的正是这 1 段，` +
          `填多少都一样。` +
          `这种通常是聊天时模型暴走了（表情刷屏、或者同一段正文无限循环），当时不一定看得出来。` +
          `下一步：先跑一次「段太大体检」把它到底是什么样看清楚 —— 见 README「一段太大导不出来」那节。`
        );
      }
      if (acc > TOO_BIG_CHARS) {
        const 万 = Math.round(acc / 10000);
        throw new Error(
          `这个角色太大了：抓到第 ${i} 段时已经有约 ${万} 万字堆在内存里，` +
          `再往下多半会把整个标签页撑爆（浏览器直接崩，连日志都留不下）。` +
          `（单独每一段都还没到上限，是**攒起来**才超的 —— 这种分包就能解决。）` +
          (opts.chunk
            ? `你填的是「每包最多 ${opts.chunk} 段」，改成 ${Math.max(1, Math.floor(opts.chunk / 2))} 再导一次。`
            : `请在面板的「每包最多多少段对话」里填 5 再导一次——` +
              `它会改成一批批地抓、抓完打包就放掉，内存峰值只跟一批有关。`)
        );
      }
      await sleep(150);
    }

    // 一条消息都没有的段（比如从没说过话的角色）不值得单独出一个文件
    let kept = sessions.filter((s) => s.messageCount > 0);

    // 内容完全相同的两段只留一份（见 sessionFingerprint 上面那段说明）。
    // ⚠️ 只在「一字不差」时才合并 —— 载入存档之后又接着聊过的，条数就不一样了，
    //    那是两段真不同的记录，绝不能碰。
    // ⚠️ 分批导时，两段可能落在不同批里，所以指纹表挂在 opts 上跨批复用；
    //    角色一换就清空（同一个角色的几批是连着跑的）。跨批撞上的那段只能在
    //    日志和结尾清单里说，因为先出的那一批文件已经打包发出去了。
    if (opts._fpChar !== characterId) { opts._fpChar = characterId; opts._fpSeen = new Map(); }
    if (kept.length) {
      const groups = new Map();
      for (const s of kept) {
        const fp = sessionFingerprint(s);
        s.__fp = fp;
        if (!groups.has(fp)) groups.set(fp, []);
        groups.get(fp).push(s);
      }
      const survivors = [];
      for (const [fp, group] of groups) {
        const prev = opts._fpSeen.get(fp);
        const keep = group.reduce(betterOfDup);
        const dropped = group.filter((s) => s !== keep);
        if (prev) {
          // 前面的批次已经导过同样的内容了，这一整组都不用再出文件
          for (const s of group) {
            (opts.dupList = opts.dupList || []).push({ name, kept: prev.title, dropped: sessionTitle(s) });
          }
          report(`  🔁 有 ${group.length} 段和前面某一批里的「${prev.title}」内容完全相同，不再重复出文件`);
          continue;
        }
        for (const s of dropped) {
          keep.mergedFrom = keep.mergedFrom || [];
          keep.mergedFrom.push({ sessionId: s.sessionId, title: sessionTitle(s), isCurrent: !!s.isCurrent });
          (opts.dupList = opts.dupList || []).push({ name, kept: sessionTitle(keep), dropped: sessionTitle(s) });
        }
        if (dropped.length) {
          report(`  🔁 「${sessionTitle(keep)}」和另 ${dropped.length} 段内容完全相同，已合并成一份`);
        }
        opts._fpSeen.set(fp, { title: sessionTitle(keep) });
        survivors.push(keep);
      }
      kept = survivors;
    }

    // 默认新的排前面（备份场景：查最近的最方便）；电子书那条路反过来，按时间正序
    kept.sort((a, b) => (opts.oldestFirst ? orderTime(a) - orderTime(b) : orderTime(b) - orderTime(a)));

    // 🔴 「一段都没留下」有两种，性质完全不同，不许混为一谈：
    //    ① 从没点开过这个角色 —— 那连 session 都不会有，走不到这儿；
    //    ② **你确实互动过，但接口现在一条正文都给不出来**（total 直接是 0、也没有存档）。
    //    ②看起来跟①一模一样，而它其实是「那段记录在 mufy 那边没了」的信号 ——
    //    实测过一个账号上的两个角色：最后互动时间明明白白是四月，接口 total=0、存档 0 条。
    //    ——而这个账号的主人一口咬定「我跟它们聊过」。她是对的：
    //    「一条都取不到」和「从没聊过」在数据上长得一样，但对人来说是两件事。
    //    所以这里把事实记下来，让产物照实说，不替 mufy 打圆场也不冤枉用户的记性。
    const noContent = kept.length === 0 && sessions.length > 0;

    return {
      characterId, name, greeting, archiveCount: archives.length, sessions: kept,
      totalSessions, batchFrom: from, // 分批时给调用方判断还有没有下一批
      noContent, cardMissing: !!missing, lastInteracted: lastInteracted || null,
      exportedAt: new Date().toISOString(),
    };
  }

  // 一个「一段对话都没有」的角色，日志该怎么说。
  // 🔴 别写成「没聊过」——记得自己聊过的人会立刻知道你在瞎说（真被当场纠正过）。
  //    有互动时间就把它摆出来，让人自己判断是「我确实没聊」还是「记录没了」。
  function emptyWhy(pack) {
    const d = pack && pack.lastInteracted ? String(pack.lastInteracted).slice(0, 10) : '';
    if (pack && pack.noContent) {
      return `接口一条对话都取不到${d ? `（最后互动 ${d}）` : ''}，先把开场白留下了`;
    }
    return '只有开场白，没有对话记录 —— 也给你留了一份';
  }

  // 一段对话的代表时间：存档时间优先，否则用最后一条消息
  // 排序专用的时间键。⚠️ 故意和 sessionTime 分开：文件名里的日期戳要用真实时间，
  // 但**排序**必须把「当前正在聊的对话」当成最新的——
  //   · 直觉上它就是「现在」；
  //   · 🔴 真实用户撞过（2026-08-14）：最后一条消息停在 7/15，8/8 才补存了个档，
  //     按「消息时间」排的话「8.8 存档」就插到了「当前对话」前面，
  //     加上当前段标题又不明显，用户把它当成了一个**不存在的幽灵存档**；
  //   · 抓取前的预排序（preTime）本来就把无存档段当 Infinity 排最前，
  //     终排序不跟上，分批时「第 1-N 段」的边界和最终顺序就是两把尺子。
  // 不用 Infinity 用 MAX_DATE：两个当前段（地址栏那段 + lastSessionId）相减要得 0，
  // Infinity - Infinity 是 NaN，喂给 sort 行为未定义。
  const MAX_DATE = 8640000000000000;
  function orderTime(s) {
    return s.isCurrent ? MAX_DATE : sessionTime(s).getTime();
  }

  function sessionTime(s) {
    if (s.archives && s.archives.length) {
      const t = new Date(s.archives[0].createdAt);
      if (!isNaN(t)) return t;
    }
    if (s.dialogs && s.dialogs.length) {
      const t = new Date(s.dialogs[s.dialogs.length - 1].createdTime || 0);
      if (!isNaN(t)) return t;
    }
    return new Date(0);
  }

  // 一段对话的标题：存档备注优先，否则用时间
  function sessionTitle(s) {
    if (s.archives && s.archives.length) {
      const named = s.archives.map((a) => a.remark).filter(Boolean);
      if (named.length) return named.join(' / ');
    }
    if (s.isCurrent) return '未存档的最后一段';
    return new Date(sessionTime(s)).toLocaleString('zh-CN');
  }

  // 文件名里的那截线索。她大部分存档都没写备注，
  // 这时候再把日期写第二遍没意义（而且冒号会被替成下划线，很难看），
  // 改成截一小段开头正文，肉眼扫文件名就能认出是哪一段。
  function fileSlug(s) {
    if (s.archives && s.archives.length) {
      const named = s.archives.map((a) => a.remark).filter(Boolean);
      if (named.length) return cut(safeName(named.join('_')), 24);
    }
    // 助手的第一行通常是「时间 • 天气 • 地点」的场景抬头，比用户那句 $指令 好认太多。
    // 开头那截剧情内时间对找文件没用，而且斜杠会被替成下划线，砍掉只留景。
    const pick = (role) => {
      const m = (s.dialogs || []).find((d) => d.role === role && tidy(contentToText(d.content)).trim());
      if (!m) return '';
      return tidy(contentToText(m.content)).split('\n').map((x) => x.trim()).find(Boolean) || '';
    };

    let line = pick('assistant').replace(
      /^\s*\d{4}[/\-.]\d{1,2}[/\-.]\d{1,2}(?:[/\s]\d{1,2}[:：]\d{2})?\s*[•·・\-—|]*\s*/,
      ''
    );
    if (!line) line = pick('user');
    // 没存档的那段在文件名里标出来，免得和存档段混在一起分不清
    return (s.isCurrent ? '未存档_' : '') + cut(safeName(line.replace(/[•・]/g, '·')), 26);
  }

  // ---------- 渲染 Markdown ----------
  function renderMessages(pack, s, opts) {
    const L = [];
    if (!s.dialogs.length) L.push('_（这个对话取不到内容）_', '');
    for (const m of s.dialogs) {
      const who = m.role === 'user' ? '🩷 我' : m.role === 'assistant' ? `🖤 ${pack.name}` : m.role;
      const t = m.createdTime ? new Date(m.createdTime).toLocaleString('zh-CN') : '';
      let body = contentToText(m.content);
      if (opts.tidy) body = tidy(body);
      if (!body.trim()) continue;
      L.push(`**${who}**　<sub>${t}</sub>`, '', body, '');
    }
    return L;
  }

  // 单段对话 → 独立的一份 .md
  function toMarkdownOne(pack, s, idx, opts) {
    const L = [];
    L.push(`# ${pack.name} · ${sessionTitle(s)}`);
    L.push('');
    L.push(`- 第 ${idx} 段　消息 ${s.messageCount} 条`);
    L.push(`- session \`${s.sessionId}\``);
    if (s.archives.length) L.push(`- 存档时间：${new Date(s.archives[0].createdAt).toLocaleString('zh-CN')}`);
    else L.push('- ⚠️ 这段没有存档，是从「最后一次聊天」里直接捞出来的');
    if (s.loadedFromArchive) {
      L.push('- 🔓 mufy 存档之后会把原会话的正文清空，这一份是导出时**自动载入存档**还原出来的全文');
    }
    if (s.mergedFrom && s.mergedFrom.length) {
      L.push(`- 🔁 另有 ${s.mergedFrom.length} 段内容与这一份**一字不差**，已合并（不再单独出文件）：` +
             s.mergedFrom.map((d) => `「${d.title}」\`${d.sessionId}\``).join('、'));
      L.push('  多半是你在 mufy 里**载入过这个存档**，于是它同时又成了「最后一次聊天」，');
      L.push('  一份记录就走了两条路。合并只去掉重复的那份，内容一个字没少。');
    }
    if (s.fromArchiveOnly) {
      L.push('');
      L.push('> 🔴 **这一段只有存档摘要，不是完整对话。**');
      L.push('> 接口对这个 session 一条对话都没返回，下面这一问一答是从存档记录本身抄下来的——');
      L.push('> 存档只存这一对，所以这篇会比当年真聊的那些短得多（常见的只剩 1KB 上下）。');
      L.push('> 很久以前的存档特别容易这样。');
      L.push('>');
      L.push('> **有办法救**：去 mufy 里把这个存档**载入**（让它变成你当前正在聊的那段），');
      L.push('> 然后重新导出这个角色。载入之后接口就给得出全文了——这是用户实测有效的做法。');
      L.push('');
    }
    if (s.incomplete) {
      L.push('');
      L.push(`> 🔴 **这一段没导完整。** ${s.error || ''}`);
      // 「取失败」才是网络问题；「接口说共 N 条只取到 M 条」已经查实是 mufy 那边丢了，
      // 对这种情况说「重跑一次通常就好」是空头支票，重跑多少次都是这么多。
      if (/取失败|页数超过/.test(s.error || '')) {
        L.push('> 多半是抓取途中网络出了问题。重跑一次这个角色通常就好了。');
      }
      L.push('');
    } else if (s.error) {
      L.push(`- ⚠️ ${s.error}`);
    }
    if (opts.tidy) L.push('- 已清理 `<think>` 与状态栏 HTML');
    L.push('', '---', '');
    L.push(...renderMessages(pack, s, opts));
    return L.join('\n');
  }

  // 全部对话 → 合并成一份 .md
  function toMarkdown(pack, opts) {
    const L = [];
    const total = pack.sessions.reduce((n, s) => n + s.messageCount, 0);
    L.push(`# ${pack.name}`);
    L.push('');
    L.push(`- 角色 ID：\`${pack.characterId}\``);
    L.push(`- 存档数：${pack.archiveCount}　对话数：${pack.sessions.length}　消息数：${total}`);
    L.push(`- 导出时间：${new Date(pack.exportedAt).toLocaleString('zh-CN')}`);
    if (opts.tidy) L.push('- 已清理 `<think>` 与状态栏 HTML（完整原文请看 JSON）');
    L.push('', '---', '');
    if (pack.greeting) {
      const g = opts.tidy ? tidy(pack.greeting) : pack.greeting;
      if (g.trim()) L.push('## 开场白', '', '> 角色卡自带，不属于任何一段对话', '', g, '', '---', '');
    }

    pack.sessions.forEach((s, idx) => {
      L.push(`## ${String(idx + 1).padStart(2, '0')}. ${sessionTitle(s)}`);
      L.push('');
      L.push(`> session \`${s.sessionId}\`　消息 ${s.messageCount} 条${s.error ? '　⚠️ ' + s.error : ''}`);
      if (s.mergedFrom && s.mergedFrom.length) {
        L.push('>');
        L.push(`> 🔁 另有 ${s.mergedFrom.length} 段与这一份一字不差，已合并（你在 mufy 里载入过这个存档，` +
               '它同时又是「最后一次聊天」）。');
      }
      if (s.fromArchiveOnly) {
        L.push('>');
        L.push('> 🔴 **这一段只有存档摘要，不是完整对话**：接口一条对话都没返回，下面这一问一答是从' +
               '存档记录本身抄的，比当年真聊的那些短得多。救法——去 mufy 里把这个存档**载入**成' +
               '当前对话，再重新导出这个角色。');
      }
      L.push('');
      L.push(...renderMessages(pack, s, opts));
      L.push('---', '');
    });

    return L.join('\n');
  }

  // ---------- EPUB（电子书） ----------
  // 这一整段是 make-epub.py 的逐行移植：EPUB 说到底就是一个结构固定的 ZIP，
  // 上面已经有 ZIP 了，所以浏览器里能直接出书 —— 不用装 Python，手机上也能导。
  // ⚠️ 改这里的任何一条判据，请连 make-epub.py 一起改，否则两边出的书会不一样。

  // 和 Python 版同一套清洗：EPUB 是 XHTML，标签必须全部拆掉再转义，不能留半个。
  function stripTags(t) {
    return String(t)
      .replace(/<think>[\s\S]*?<\/think>/g, '')
      .replace(/<!--[\s\S]*?-->/g, '')
      .replace(/<style[\s\S]*?<\/style>/gi, '')
      .replace(/<script[\s\S]*?<\/script>/gi, '')
      .replace(/<[^>]+>/g, '')
      .replace(/[ \t]+$/gm, '')
      .replace(/^[ \t]+/gm, '')
      .replace(/\n{3,}/g, '\n\n')
      .trim();
  }

  // 卡里给模型看的脚手架，读小说时是纯噪音。只删明确是指令的行。
  function dropMachinery(t) {
    const keep = String(t).split('\n').filter(
      (l) => !/\[\s*(规则|AI\s*填充)\s*[:：]|待生成|【\s*规则\s*】/.test(l)
    );
    return keep.join('\n').replace(/\n{3,}/g, '\n\n').trim();
  }

  // 书里放不了远端图片（离线就是个叉），和 Python 版一样只留一个占位
  function contentToTextEpub(c) {
    if (typeof c === 'string') return c;
    if (!Array.isArray(c)) return c == null ? '' : JSON.stringify(c);
    const out = [];
    for (const p of c) {
      if (p == null) continue;
      if (typeof p === 'string') out.push(p);
      else if (p.type === 'text' || typeof p.text === 'string') out.push(p.text || '');
      else if (p.url) out.push('［图片］');
    }
    return out.join('\n');
  }

  // html.escape(quote=False) 的等价物。& 必须第一个换，否则会把后面换出来的 &lt; 再吃一遍。
  const escXml = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

  // 按「字符」截断，不是按码元。
  // ⚠️ 上面那个 cut() 是按 UTF-16 码元截的（为了不把 emoji 劈成两半），
  //    但 emoji / 花体字一个字符占两个码元，所以同样写 28，cut() 只截到 14 个字。
  //    真实存档里有 3 个角色的标题因此和 Python 版对不上（'𝑒𝓇 𝒹𝑒𝒶𝒹' 这种）。
  //    展开成数组再切是按码点走的，和 Python 的 s[:n] 同义，也照样不会劈开代理对。
  const cutChars = (s, n) => [...String(s)].slice(0, n).join('');

  // 章节标题：存档备注优先，否则拿助手第一句（砍掉剧情内时间抬头）
  function chapterTitleEpub(s, i) {
    const remark = (s.archives || []).map((a) => a.remark).filter(Boolean).join(' / ');
    if (remark) return remark;
    for (const m of (s.dialogs || [])) {
      if (m.role !== 'assistant') continue;
      const body = stripTags(contentToTextEpub(m.content));
      let line = body.split('\n').map((x) => x.trim()).find(Boolean) || '';
      if (!line) continue;
      line = line.replace(/^\s*\d{4}[/\-.]\d{1,2}[/\-.]\d{1,2}(?:[/\s]\d{1,2}[:：]\d{2})?\s*[•·・\-—|]*\s*/, '');
      if (line) return cutChars(line, 28);
    }
    return `第 ${i} 段`;
  }

  // 必须是合法 UUID 格式。早先 Python 版拿 sha1 十六进制串直接冒充，epubcheck 报 OPF-085。
  // uuid5 既确定（同一个角色永远同一个 id，重导不会变成"另一本书"），格式又合规。
  // 这里刻意和 Python 用同一个命名空间和同一句 'mufy:'+id —— 两边出的书 ID 必须一模一样。
  const UUID_NS_URL = [0x6b,0xa7,0xb8,0x11,0x9d,0xad,0x11,0xd1,0x80,0xb4,0x00,0xc0,0x4f,0xd4,0x30,0xc8];

  async function uuid5(name) {
    const nb = new TextEncoder().encode(name);
    const buf = new Uint8Array(UUID_NS_URL.length + nb.length);
    buf.set(UUID_NS_URL, 0);
    buf.set(nb, UUID_NS_URL.length);
    let h;
    try {
      h = new Uint8Array(await crypto.subtle.digest('SHA-1', buf));
    } catch (e) {
      // crypto.subtle 只在 https / localhost 下有。退到一个确定性的凑数散列：
      // 格式仍然合规、同一角色仍然稳定，只是和 Python 版对不上号。
      h = new Uint8Array(20);
      let a = 0x811c9dc5;
      for (let i = 0; i < buf.length; i++) { a = (a ^ buf[i]) >>> 0; a = Math.imul(a, 0x01000193) >>> 0; h[i % 20] ^= (a >>> ((i % 4) * 8)) & 0xff; }
    }
    h[6] = (h[6] & 0x0f) | 0x50;   // 版本 5
    h[8] = (h[8] & 0x3f) | 0x80;   // 变体
    const hex = [...h.slice(0, 16)].map((b) => b.toString(16).padStart(2, '0')).join('');
    return `${hex.slice(0,8)}-${hex.slice(8,12)}-${hex.slice(12,16)}-${hex.slice(16,20)}-${hex.slice(20,32)}`;
  }

  const EPUB_CSS = `@charset "utf-8";
body { font-family: serif; line-height: 1.85; margin: 0 6%; text-align: justify;
       -webkit-hyphens: none; hyphens: none; }
h1 { font-size: 1.35em; font-weight: normal; line-height: 1.5; margin: 2.2em 0 .3em;
     text-align: left; }
.meta { font-size: .78em; color: #777; margin: 0 0 2.4em; padding-bottom: .8em;
        border-bottom: 1px solid #ddd; }
.note { font-size: .82em; color: #777; margin: 0 0 2em; }
.who { font-size: .72em; color: #999; letter-spacing: .12em; margin: 1.8em 0 .35em; }
p { margin: 0 0 .85em; text-indent: 0; }
.me { color: #555; font-size: .93em; border-left: 3px solid #ddd;
      padding-left: .9em; margin-left: 0; }
.me .who { color: #a06a20; }
`;

  const EPUB_CONTAINER = `<?xml version="1.0" encoding="UTF-8"?>
<container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container">
  <rootfiles>
    <rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/>
  </rootfiles>
</container>
`;

  function paraHtml(text, cls) {
    return String(text).split('\n').filter((b) => b.trim())
      .map((b) => `<p${cls ? ` class="${cls}"` : ''}>${escXml(b)}</p>`).join('\n');
  }

  function chapterXhtml(title, meta, bodyHtml) {
    return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE html>
<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops" lang="zh-CN">
<head><meta charset="utf-8"/><title>${escXml(title)}</title>
<link rel="stylesheet" type="text/css" href="../style.css"/></head>
<body>
<h1>${escXml(title)}</h1>
${meta ? `<p class="meta">${escXml(meta)}</p>` : ''}
${bodyHtml}
</body></html>
`;
  }

  // 封面：竖排书名，和 Python 版同一套版式，只是画笔从 PIL 换成 canvas。
  // 字体用系统 serif（手机上就是自带的宋体/思源宋），所以不用带任何字体文件。
  function drawCover(name, subtitle) {
    return new Promise((resolve) => {
      try {
        const W = 1200, H = 1600;
        const cv = document.createElement('canvas');
        cv.width = W; cv.height = H;
        const g = cv.getContext('2d');
        if (!g) return resolve(null);
        g.fillStyle = '#f7f5f1'; g.fillRect(0, 0, W, H);
        g.textBaseline = 'top';   // PIL 的 text() 是左上角对齐，canvas 默认是基线

        g.fillStyle = '#111111';
        g.font = '116px serif';
        let x = W - 200, y = 210, col = 0;
        for (const ch of cutChars(name, 24)) {   // 同上：按字符不按码元
          g.fillText(ch, x - col * 140, y);
          y += 132;
          if (y > H - 520) { y = 210; col += 1; }
        }

        g.strokeStyle = '#111111'; g.lineWidth = 3;
        g.beginPath(); g.moveTo(150, H - 380); g.lineTo(270, H - 380); g.stroke();

        g.fillStyle = '#6c6862'; g.font = '38px serif';
        g.fillText(subtitle, 150, H - 340);
        g.fillStyle = '#96928c'; g.font = '30px serif';
        g.fillText('mufy 存档', 150, H - 250);

        cv.toBlob(async (b) => {
          if (!b) return resolve(null);
          try { resolve(new Uint8Array(await b.arrayBuffer())); } catch (e) { resolve(null); }
        }, 'image/png');
      } catch (e) {
        resolve(null);   // 封面画不出来不该拖垮整本书
      }
    });
  }

  // pack → EPUB Blob。没有一章能成书就返回 null。
  // coverFn(章数) → Promise<Uint8Array|null>：封面得等章数点清楚了才画（副标题上写着章数），
  // 所以这里收的是个回调而不是现成的图。传 null 就是不要封面。
  async function buildEpub(pack, coverFn, opts) {
    const name = pack.name || '未命名';
    const cid = pack.characterId || '';
    const uid = 'urn:uuid:' + (await uuid5('mufy:' + (cid || name)));
    const sessions = pack.sessions || [];

    const chapters = [];   // { file, title, xhtml }

    const g = dropMachinery(stripTags(pack.greeting || ''));
    if (g) {
      chapters.push({
        file: 'ch000.xhtml', title: '开场白',
        xhtml: chapterXhtml('开场白', '角色卡自带，不属于任何一段对话', paraHtml(g)),
      });
    }

    sessions.forEach((s, n) => {
      const i = n + 1;
      const title = chapterTitleEpub(s, i);
      const arch = s.archives || [];
      const when = arch.length ? String(arch[0].createdAt || '').slice(0, 10) : '未存档的最后一段';
      const parts = [];
      for (const m of (s.dialogs || [])) {
        const body = dropMachinery(stripTags(contentToTextEpub(m.content)));
        if (!body) continue;
        const me = m.role === 'user';
        parts.push(`<div class="${me ? 'me' : 'ta'}">`
          + `<p class="who">${escXml(me ? '我' : name)}</p>`
          + `${paraHtml(body)}</div>`);
      }
      if (!parts.length) return;
      const meta = `第 ${i} / ${sessions.length} 段　·　${s.messageCount || 0} 条　·　${when}`;
      chapters.push({
        file: `ch${String(i).padStart(3, '0')}.xhtml`, title,
        xhtml: chapterXhtml(title, meta, parts.join('\n')),
      });
    });

    if (!chapters.length) return null;

    const coverBytes = coverFn ? await coverFn(chapters.length) : null;

    const manifest = [], spine = [], navlis = [], ncxpts = [];
    if (coverBytes) {
      manifest.push('<item id="cover-img" href="images/cover.png" media-type="image/png" properties="cover-image"/>');
      manifest.push('<item id="cover" href="text/cover.xhtml" media-type="application/xhtml+xml"/>');
      // 别标 linear="no"：那样封面就成了"非线性内容"，规范要求必须有页面链接到它，
      // 否则 epubcheck 报 OPF-096。封面放进阅读顺序第一页最省事，阅读器也都这么认。
      spine.push('<itemref idref="cover"/>');
    }
    chapters.forEach((c, k) => {
      const n = k + 1;
      manifest.push(`<item id="c${n}" href="text/${c.file}" media-type="application/xhtml+xml"/>`);
      spine.push(`<itemref idref="c${n}"/>`);
      navlis.push(`<li><a href="text/${c.file}">${escXml(c.title)}</a></li>`);
      ncxpts.push(`<navPoint id="n${n}" playOrder="${n}"><navLabel><text>${escXml(c.title)}</text></navLabel>`
        + `<content src="text/${c.file}"/></navPoint>`);
    });

    const total = sessions.reduce((n, s) => n + (s.messageCount || 0), 0);
    const modified = String(pack.exportedAt || '2026-01-01T00:00:00Z').slice(0, 19) + 'Z';

    const opf = `<?xml version="1.0" encoding="UTF-8"?>
<package xmlns="http://www.idpf.org/2007/opf" version="3.0" unique-identifier="bookid" xml:lang="zh-CN">
  <metadata xmlns:dc="http://purl.org/dc/elements/1.1/">
    <dc:identifier id="bookid">${uid}</dc:identifier>
    <dc:title>${escXml(name)}</dc:title>
    <dc:creator>mufy 存档</dc:creator>
    <dc:language>zh-CN</dc:language>
    <dc:description>${escXml(`${chapters.length} 章，${total} 条消息。由 mufy-batch-export 导出。`)}</dc:description>
    <meta property="dcterms:modified">${modified}</meta>
    ${coverBytes ? '<meta name="cover" content="cover-img"/>' : ''}
  </metadata>
  <manifest>
    <item id="nav" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav"/>
    <item id="ncx" href="toc.ncx" media-type="application/x-dtbncx+xml"/>
    <item id="css" href="style.css" media-type="text/css"/>
${manifest.map((m) => '    ' + m).join('\n')}
  </manifest>
  <spine toc="ncx">
${spine.map((s) => '    ' + s).join('\n')}
  </spine>
</package>
`;

    const nav = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE html>
<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops" lang="zh-CN">
<head><meta charset="utf-8"/><title>目录</title></head>
<body><nav epub:type="toc" id="toc"><h1>目录</h1><ol>
${navlis.join('\n')}
</ol></nav></body></html>
`;

    const ncx = `<?xml version="1.0" encoding="UTF-8"?>
<ncx xmlns="http://www.daisy.org/z3986/2005/ncx/" version="2005-1" xml:lang="zh-CN">
  <head><meta name="dtb:uid" content="${uid}"/></head>
  <docTitle><text>${escXml(name)}</text></docTitle>
  <navMap>
${ncxpts.join('\n')}
  </navMap>
</ncx>
`;

    const when = new Date(pack.exportedAt || Date.now());
    const F = (n, text) => ({ name: n, text, date: when });
    const files = [
      // ⚠️ mimetype 必须是第一个条目、且不压缩
      { name: 'mimetype', text: 'application/epub+zip', date: when, store: true },
      F('META-INF/container.xml', EPUB_CONTAINER),
      F('OEBPS/content.opf', opf),
      F('OEBPS/nav.xhtml', nav),
      F('OEBPS/toc.ncx', ncx),
      F('OEBPS/style.css', EPUB_CSS),
    ];
    if (coverBytes) {
      files.push({ name: 'OEBPS/images/cover.png', bytes: coverBytes, date: when });
      files.push(F('OEBPS/text/cover.xhtml',
        '<?xml version="1.0" encoding="UTF-8"?>\n<!DOCTYPE html>\n'
        + '<html xmlns="http://www.w3.org/1999/xhtml" lang="zh-CN"><head>'
        + '<meta charset="utf-8"/><title>封面</title></head><body style="margin:0">'
        + '<img src="../images/cover.png" alt="封面" style="width:100%"/>'
        + '</body></html>'));
    }
    for (const c of chapters) files.push(F(`OEBPS/text/${c.file}`, c.xhtml));

    const blob = await makeZip(files, null, 'application/epub+zip', { ...(opts || {}), shape: 'epub' });
    return { blob, chapters: chapters.length, total };
  }

  // ---------- 落盘 ----------
  // ---------- 酒馆对话格式 ----------
  // 一段存档 = 一个 .jsonl 文件，和酒馆「一个角色下多个对话」的语义正好对上。
  // 格式是照真实的酒馆对话文件抄的（不是照文档猜的）：
  //   第 1 行  {"user_name":..., "character_name":..., "chat_metadata":{}}
  //   之后每行 {"name","is_user","is_system","send_date","mes","extra"}
  // 真文件里还有 swipe_id / swipes / swipe_info（swipe 过才有）以及扩展塞的字段，
  // 那些不是必需的，我们不编。
  //
  // ⚠️ **不放开场白**：酒馆的第一条消息来自角色卡的 first_mes，
  //    我们再塞一条进去就会出现两次。
  function sessionToTavern(pack, s, opts) {
    const userName = 'You';
    const head = JSON.stringify({
      user_name: userName,
      character_name: pack.name,
      chat_metadata: {},
    });
    const rows = (s.dialogs || []).map((d) => {
      const isUser = d.role === 'user';
      let text = contentToText(d.content);
      if (opts.tidy) text = tidy(text);
      return JSON.stringify({
        name: isUser ? userName : pack.name,
        is_user: isUser,
        is_system: false,
        send_date: d.createdTime || new Date(pack.exportedAt).toISOString(),
        mes: text,
        extra: {},
      });
    });
    return [head, ...rows].join('\n') + '\n';
  }

  // 🔴 `JSON.stringify(pack, null, 2)` 在超大角色上会抛 `Invalid string length` ——
  //    那不是内存耗尽，是**单个字符串超过了 JS 引擎的上限**（V8 约 5 亿字符），
  //    而缩进本身就能让体积接近翻倍。有用户导某个角色时整轮失败、面板里连下载链接都没有，
  //    报的就是这个。
  // 退让三级：带缩进 → 不带缩进 → 一段一个 JSON。全都失败才放弃，并且照实说。
  function packJsonFiles(pack, report, date) {
    try {
      return [{ name: '_原始数据.json', text: JSON.stringify(pack, null, 2), date }];
    } catch (e) {
      report('  ⚠️ 完整备份太大，去掉缩进再试…');
    }
    try {
      return [{ name: '_原始数据.json', text: JSON.stringify(pack), date }];
    } catch (e) {
      report('  ⚠️ 还是太大，改成一段一个 JSON 文件。');
    }
    const head = { ...pack, sessions: undefined };
    const out = [];
    try {
      out.push({ name: '_原始数据/00_角色.json', text: JSON.stringify(head, null, 2), date });
    } catch (e) { /* 连角色头都写不下就算了，下面每段照样各自尝试 */ }
    let failed = 0;
    pack.sessions.forEach((sess, i) => {
      const nm = `_原始数据/${String(i + 1).padStart(2, '0')}_${sess.sessionId.slice(0, 8)}.json`;
      try { out.push({ name: nm, text: JSON.stringify(sess), date }); }
      catch (e) { failed += 1; }
    });
    if (failed) report(`  🔴 有 ${failed} 段连单独的 JSON 都写不下，这几段只有 Markdown 版本。`);
    return out;
  }

  async function emit(pack, opts, ts, report) {
    // 重名角色真的存在（同一个名字下挂着两个不同的 characterId，实测遇到过好几对）。
    // 不加区分的话两个包会撞名，靠浏览器补 " (1)"，事后根本分不出谁是谁。
    // ⚠️ bt / tag 必须在最前面定义：下面判重和拼文件名都要用。
    //    放到后面会 TDZ —— 真踩过：每个角色都抛 "Cannot access 'bt' before initialization"，
    //    还被逐角色的 try/catch 接住，表面上只看到「这次没有产生任何文件」，很难联想到是这儿。
    const bt = pack.batch; // {from, to, total} —— 不分批时为 undefined
    const tag = bt ? `_第${bt.from}-${bt.to}段` : ''; // 分批时文件名带「第几到第几段」

    // 比对的是规整之后的名字（和上面数重名时用的是同一把尺子）
    const safe = safeName(pack.name);
    // 同一次运行里的重名（预扫算出来的）＋ 跨次运行的重名（localStorage 记着的），两种都要挡
    const owner = nameOwners()[safe];
    const crossDup = !!(owner && pack.characterId && owner !== pack.characterId);
    const dup = (opts.dupNames && opts.dupNames.has(safe)) || crossDup;
    if (crossDup) {
      report(`  ⚠️ 文件名「${safe}」以前被另一个角色用过，这次补上角色 ID 区分，免得两份撞在一起。`);
    }
    if (pack.characterId && !owner) rememberName(safe, pack.characterId);
    // ⚠️ 判重的键必须**带上批次标签**：同一个角色分成几批时，
    //    每批的文件名本来就靠这个标签区分，不带它会把自己的第 2、3 批当成撞名，
    //    白白补上 characterId 和下划线（真踩过，日志里出现过 `_b5241d__`）。
    let stem = `${safe}${dup ? '_' + pack.characterId.slice(0, 6) : ''}`;
    // 兜底：万一预扫没算到（比如列表里的名字和角色卡上的名字不一致），
    // 运行期再挡一道，绝不让两个角色写出同一个文件名。
    if (opts.usedStems) {
      if (opts.usedStems.has(stem + tag)) stem = `${safe}_${pack.characterId.slice(0, 6)}`;
      while (opts.usedStems.has(stem + tag)) stem += '_';
      opts.usedStems.add(stem + tag);
    }
    const base = `mufy_${stem}_${ts}${tag}`;

    if (opts.shape === 'epub') {
      // 书名就是文件名，不加 mufy_ 前缀也不加时间戳 —— 导进图书类 App 之后，
      // 书架上显示的就是这一行，让它干干净净的。
      report(`【${pack.name}】做成电子书…`);
      const r = await buildEpub(pack, (n) => drawCover(pack.name, `${n} 章`), opts);
      if (!r) { report(`【${pack.name}】没有可成书的内容，跳过。`); return false; }
      downloadBlob(`${stem}${tag}.epub`, r.blob);
      report(`  ${r.chapters} 章 / ${r.total} 条　${(r.blob.size / 1048576).toFixed(2)} MB`);
      return true;
    }

    if (opts.shape === 'tavern') {
      const used = new Set();
      const files = pack.sessions
        .filter((s) => (s.dialogs || []).length)
        .map((s, i) => {
          const slug = fileSlug(s);
          let nm = `${String(i + 1).padStart(2, '0')}_${stamp(sessionTime(s))}${slug ? '_' + slug : ''}.jsonl`;
          while (used.has(nm)) nm = nm.replace(/\.jsonl$/, '_.jsonl');
          used.add(nm);
          return { name: nm, text: sessionToTavern(pack, s, opts), date: sessionTime(s) };
        });
      // 酒馆这条路故意不放开场白（首条来自卡自己的 first_mes，塞进去会重复），
      // 所以「只有开场白」的角色在这里是真的没东西可导 —— 照实说，别谎报成功。
      if (!files.length) { report(`【${pack.name}】没有可导出的对话，跳过。`); return false; }

      files.unshift({
        name: '00_导入说明.md',
        text:
          `# ${pack.name} · 导入酒馆\n\n` +
          `这里是 ${files.length} 段对话，一段一个 \`.jsonl\`，都是酒馆的对话格式。\n\n` +
          `## 怎么导\n\n` +
          `1. 先在酒馆里**建好这个角色的卡**（名字建议和这里一致）。\n` +
          `2. 选中那个角色 → 对话列表 → **导入对话**，选一个 \`.jsonl\`。\n` +
          `3. 一段存档一个文件，想导几段就导几段；酒馆本来就支持一个角色挂多个对话。\n\n` +
          `## 三件要先知道的事\n\n` +
          `- **没有放开场白。** 酒馆的第一条消息来自角色卡自己的开场白，\n` +
          `  这里再塞一条就会重复。角色卡的开场白原文在同一次导出的 ZIP 里（\`00_开场白.md\`）。\n` +
          `- **模型只看得到最近的一段。** 导进去几千条，模型也只读得到能塞进上下文的那些，\n` +
          `  更早的对你是存档、对它不是记忆。要让它记住早期设定，用酒馆的总结／作者注释／世界书。\n` +
          `- **角色不会一模一样。** mufy 那边的语气是人设＋小剧场＋输出设定＋正则＋那边的模型\n` +
          `  一起长出来的；换了模型，就算人设一字不差贴过去口吻也会变。\n` +
          `  聊天记录本身是最有效的"定调"手段（模型会照着已有对话模仿），但它是像，不是同一个。\n\n` +
          `> 手机上的 Tavo 等酒馆类前端**角色卡**兼容酒馆的卡片规格；\n` +
          `> 对话能不能直接吃这个格式，请自己试一下，我们没有实测过。\n`,
        date: new Date(pack.exportedAt),
      });

      report(`【${pack.name}】打包 ${files.length} 个文件…`);
      const zip = await makeZip(files, (a, b) => report(`  压缩 ${a}/${b}`), undefined, opts);
      downloadBlob(base + '_酒馆.zip', zip);
      return true;
    }

    if (opts.split) {
      const used = new Set();
      // 章节：一段对话一篇。索引严格按 chapters 生成，别把开场白混进来数——
      // 混进来就会整体错位一位，最后一项还会撞上 undefined。
      const chapters = pack.sessions.map((s, i) => {
        // 分批时接着上一批往下编号（用已导出的段数，不用槽位），
        // 这样几批合到一个文件夹里序号是连续的，也和不分批时完全一致
        const seq = (bt ? bt.seqBase : 0) + i + 1;
        const idx = String(seq).padStart(2, '0');
        const slug = fileSlug(s);
        let nm = `${idx}_${stamp(sessionTime(s))}${slug ? '_' + slug : ''}.md`;
        while (used.has(nm)) nm = nm.replace(/\.md$/, '_.md');
        used.add(nm);
        return { name: nm, text: toMarkdownOne(pack, s, seq, opts), date: sessionTime(s) };
      });

      // 开场白单独成篇，排在最前面——它是角色卡自带的第一幕，不属于任何一段对话
      const files = [];
      // 开场白只放进第一批，后面几批不重复塞（它是角色卡自带的，不属于任何一段）
      const g = pack.greeting && (!bt || bt.from === 1) ? (opts.tidy ? tidy(pack.greeting) : pack.greeting) : '';
      if (g.trim()) {
        files.push({
          name: '00_开场白.md',
          text: `# ${pack.name} · 开场白\n\n` +
                `- 角色卡自带的开场白，不属于任何一段对话\n` +
                `- 抓的是导出当时的版本；卡主后来改过的话，早期对话当年看到的未必是这一版\n\n---\n\n${g}\n`,
          date: new Date(pack.exportedAt),
        });
      }
      files.push(...chapters);

      files.push({
        name: '00_目录.md',
        text:
          (bt
            ? `# ${pack.name} · 第 ${bt.from}–${bt.to} 段（全部共 ${bt.total} 段）\n\n` +
              `> 这个角色是分批导出的，这只是其中一包，其余的段在别的包里。\n` +
              `> **段是按时间从新到旧排的**，所以第 1 段是最近那次，最早的记录在最后一包。\n` +
              `> 一段＝一次对话，可能对应好几条存档；聊过但没保存的那段也算一段。\n` +
              `> 每一段的内容都是完整的 —— 分批只切「这一包放几段」，不切段本身。\n` +
              (bt.from === 1 ? '' : `> 开场白在第一包里。\n`) + '\n'
            : `# ${pack.name} · 共 ${pack.sessions.length} 段对话\n\n`) +
          `导出时间：${new Date(pack.exportedAt).toLocaleString('zh-CN')}\n\n` +
          (g.trim() ? `0. [00_开场白.md](00_%E5%BC%80%E5%9C%BA%E7%99%BD.md)　角色卡自带\n` : '') +
          chapters.map((f, i) => {
            const s = pack.sessions[i];
            // 一眼能看出「哪一段有问题」，不用一个个点开。这两条都是用户报过的症状：
            // 1KB 的存档摘要、以及同一份记录被导两遍。
            let mark = '';
            // 🔵 当前对话那一段必须点名（2026-08-14 用户把它当成了「多出来的幽灵存档」）：
            // 它不是存档，是「你正在聊、还没按保存」的那一段——按设计一并导出，免得漏掉结尾。
            if (s.isCurrent) mark += '　🔵 你当前正在聊的对话（不是存档，还没按过保存）';
            if (s.fromArchiveOnly) mark += '　🔴 只有存档摘要（文件里有救法）';
            if (s.mergedFrom && s.mergedFrom.length) mark += `　🔁 已合并 ${s.mergedFrom.length} 段重复的`;
            // 长段（v1.35）：把「接口说多少 / 最早一条是哪天」写在目录里。
            // 面板一关日志就没了，而这一行是用户判断「是不是缺了前面」的唯一凭据。
            if (s.messageCount >= 500) {
              mark += `　🔎 接口说 ${s.expectedCount == null ? '?' : s.expectedCount} 条` +
                      (s.earliest ? `，最早 ${s.earliest}` : '');
            }
            return `${(bt ? bt.seqBase : 0) + i + 1}. [${f.name}](${linkTarget(f.name)})　${s.messageCount} 条${mark}`;
          }).join('\n') +
          '\n' +
          // 一条对话都没取到时，包里必须写清楚是怎么回事 —— 否则拿到一个只有开场白的包，
          // 用户只会以为自己没聊过（而他可能记得很清楚：他聊过）。
          (pack.noContent
            ? '\n---\n\n' +
              '## ⚠️ 这个角色的对话，一条都没取到\n\n' +
              (pack.lastInteracted
                ? `mufy 记着你和它的**最后一次互动是 ${String(pack.lastInteracted).slice(0, 10)}**，`
                : 'mufy 里有这个角色的会话记录，') +
              '但现在接口一条正文都给不出来（也没有任何存档）。所以这个包里只有开场白。\n\n' +
              '**这多半意味着那段记录在 mufy 那边已经没有了**（他们迁移服务器时公告过会丢一部分）。' +
              '想确认的话，去 mufy 打开这个角色看一眼：\n\n' +
              '- **里面也是空的** → 那边确实没有了，脚本变不出来\n' +
              '- **里面还看得到聊天内容** → 那就是我们的问题，请把角色名告诉我们\n'
            : '') +
          // 卡取不到的角色，这句话必须进文件：文件名和标题都是一串 hex，
          // 光看包本身完全不知道发生了什么，而日志一关就没了。
          (pack.cardMissing
            ? '\n---\n\n' +
              '## ⚠️ 这个角色的卡在 mufy 那边取不到了\n\n' +
              '（作者删了卡，或者把卡设为私密——这两种在接口上长得一样，分不出来。）' +
              '所以**开场白拿不到了**；如果上面的名字是一串字母数字，也是因为这个。\n\n' +
              (pack.rescued
                ? '这个包是用「救回卡已消失的角色」导的 —— 内容按你给的对话 ID 抓，是全的。\n'
                : '🔴 **更要紧的是**：卡一没，「最后聊的那一段」的线索也跟着没了' +
                  '（它和卡在同一个返回里）。所以**没存过档的段，这条路够不着**——' +
                  '这个包里只有存档列得出来的那些段。\n\n' +
                  '**救法**：去浏览器的历史记录里翻出这个角色的聊天页地址' +
                  '（形如 `?roleId=…&sessionId=…`），整条粘进面板的' +
                  '「**救回卡已消失的角色**」那一项，就能把那些段整段导回来。\n')
            : '') +
          (pack.sessions.some((s) => s.fromArchiveOnly)
            ? '\n---\n\n' +
              '## 🔴 有几段只拿到了存档摘要\n\n' +
              '上面标了红点的那几段，接口一条对话都没给出来，文件里只有存档记下的那一问一答' +
              '（所以会比当年真聊的那些短得多，常见的只剩 1KB 上下）。很久以前的存档特别容易这样。\n\n' +
              '**救法**：去 mufy 里把那个存档**载入**，让它变成你当前正在聊的那段，' +
              '然后重新导出这个角色 —— 载入之后接口就给得出全文了。（用户实测有效。）\n'
            : ''),
        date: new Date(pack.exportedAt),
      });

      if (opts.json) {
        files.push(...packJsonFiles(pack, report, new Date(pack.exportedAt)));
      }

      report(`【${pack.name}】打包 ${files.length} 个文件…`);
      const zip = await makeZip(files, (a, b) => report(`  压缩 ${a}/${b}`), undefined, opts);
      downloadBlob(base + '.zip', zip);
      return true;
    } else {
      download(base + '.md', toMarkdown(pack, opts));
      if (opts.json) download(base + '.json', JSON.stringify(pack, null, 2));
      return true;
    }
  }

  // ---------- 界面 ----------
  const css = `
  /* ⚠️ 别钉在 bottom:16px —— 手机版 mufy 的底部导航就在那儿，会把「首页」键盖住。
     窄屏一律抬到导航条上方；另外按钮自带一个 ✕，随时能收起来。 */
  #mufyx-btn{position:fixed;left:16px;bottom:16px;z-index:2147483646;padding:8px 14px;border-radius:999px;
    background:rgba(30,26,45,.92);color:#e9e4f5;border:1px solid rgba(190,170,255,.35);font:13px/1.4 system-ui,sans-serif;
    cursor:pointer;backdrop-filter:blur(8px);box-shadow:0 4px 18px rgba(0,0,0,.4)}
  #mufyx-btn:hover{border-color:rgba(190,170,255,.8)}
  /* 🔴 高度上限以前**只写在窄屏那条媒体查询里**，桌面端完全没有 ——
     面板是钉在 bottom 上往上长的，内容一多顶部就整个顶出屏幕外，
     而 position:fixed 又没有滚动，于是**再也回不到上面**（v1.41 的救援说明一加就撞上了）。
     现在两边都给上限＋自己滚。overscroll-behavior 防止滚到头继续带动整页。 */
  #mufyx-panel{position:fixed;left:16px;bottom:60px;z-index:2147483647;width:340px;padding:16px;border-radius:14px;
    background:rgba(24,20,38,.97);color:#e9e4f5;border:1px solid rgba(190,170,255,.28);
    font:13px/1.6 system-ui,sans-serif;box-shadow:0 10px 40px rgba(0,0,0,.55);
    /* ⚠️ box-sizing 不能省：默认 content-box 下 max-height 不含 padding+border，
       32+2px 会从顶上顶出去（量出来 top:-18px），高度限了等于没限。 */
    box-sizing:border-box;max-height:calc(100vh - 76px);overflow-y:auto;overscroll-behavior:contain}
  #mufyx-panel h3{margin:0 0 10px;font-size:14px;font-weight:600;letter-spacing:.04em}
  #mufyx-panel label{display:block;margin:8px 0}
  #mufyx-panel select,#mufyx-panel input[type=text],#mufyx-panel textarea{width:100%;padding:6px 8px;border-radius:8px;margin-top:4px;
    background:rgba(255,255,255,.06);color:#e9e4f5;border:1px solid rgba(190,170,255,.25)}
  /* 救援那个框要粘长地址：等宽、可换行、能拉高，box-sizing 别让 padding 把它撑出panel */
  #mufyx-panel textarea{font:11.5px/1.5 ui-monospace,Consolas,monospace;resize:vertical;box-sizing:border-box}
  #mufyx-panel .row{display:flex;gap:8px;margin-top:12px}
  #mufyx-panel button{flex:1;padding:8px;border-radius:9px;cursor:pointer;font-size:13px;
    background:rgba(150,120,235,.28);color:#efeaff;border:1px solid rgba(190,170,255,.4)}
  #mufyx-panel button:hover{background:rgba(150,120,235,.45)}
  #mufyx-panel button:disabled{opacity:.45;cursor:default}
  #mufyx-recent{margin-top:10px;display:flex;flex-direction:column;gap:3px}
  #mufyx-recent .rt{font-size:11px;color:#9c93bd;margin-bottom:2px}
  #mufyx-recent .hint{margin-top:4px;margin-bottom:0;line-height:1.5}
  #mufyx-recent .ns{font-size:11px;color:#ffb3b3;line-height:1.5}
  #mufyx-recent a{font-size:11.5px;color:#cbbcff;text-decoration:none;
    overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
  #mufyx-recent a:hover{text-decoration:underline;color:#e6dcff}
  /* 一行＝一个文件的三条出路：⬇ 存 / 📤 分享 / ↗ 打开。
     文件名那条吃掉剩余宽度并省略号，后两条不许被挤扁（flex:none）。 */
  /* padding 是给手指的：不加的话这几个只有 16px 高，手机上按不准。
     align-items:baseline 下加纵向 padding 不会错行。 */
  #mufyx-recent .fr{display:flex;gap:9px;align-items:baseline}
  #mufyx-recent .fr .dl{flex:1;min-width:0;padding:4px 0}
  #mufyx-recent .fr .alt{flex:none;color:#a79ecb;padding:4px 0}
  #mufyx-recent .fr .alt:hover{color:#e6dcff}
  /* 面板里 button 默认是大按钮，这个得按链接来 —— 同 #mufyx-close 的写法 */
  #mufyx-recent button.alt{background:none;border:none;width:auto;
    font-size:11.5px;font-family:inherit;cursor:pointer}
  #mufyx-log{margin-top:12px;max-height:min(42vh,260px);overflow:auto;overscroll-behavior:contain;
    font-size:11.5px;line-height:1.5;
    color:#b8aed6;white-space:pre-wrap;border-top:1px solid rgba(190,170,255,.18);padding-top:8px}
  /* 面板会滚了，所以 ✕ 不能再用 absolute —— 那样一往下滚它就跟着内容跑没了。
     sticky 让它钉在可视区顶上；float 把它拉到右边不占一行。 */
  #mufyx-close{position:sticky;top:-8px;float:right;margin:-6px -4px 0 0;
    background:rgba(24,20,38,.92);border:none;color:#9c93bd;cursor:pointer;
    font-size:15px;padding:2px 4px;width:auto;flex:none;z-index:2}
  #mufyx-close:hover{color:#e9e4f5;background:rgba(24,20,38,.92)}
  /* 按钮右上角的收起小叉 */
  #mufyx-hide{position:fixed;z-index:2147483647;width:20px;height:20px;line-height:18px;text-align:center;
    border-radius:50%;background:rgba(20,17,30,.96);color:#c9c2e0;border:1px solid rgba(190,170,255,.45);
    font-size:12px;cursor:pointer;padding:0}
  #mufyx-hide:hover{color:#fff;border-color:rgba(190,170,255,.9)}
  /* 手机 / 窄屏：抬到底部导航上方，别压住 mufy 自己的按键 */
  @media (max-width: 820px){
    #mufyx-btn{bottom:84px;left:12px;padding:7px 12px;font-size:12px}
    #mufyx-panel{left:8px;right:8px;width:auto;bottom:128px;max-height:70vh;overflow-y:auto}
  }
  `;

  const style = document.createElement('style');
  style.textContent = css;
  document.head.appendChild(style);

  const btn = document.createElement('button');
  btn.id = 'mufyx-btn';
  btn.textContent = '⬇ 批量导出';
  document.body.appendChild(btn);

  // 收起按钮的 ✕。有人反馈这个悬浮框挡住了 mufy 手机版的首页键，
  // 而当时根本没给关的办法 —— 这是必须有的东西，不是锦上添花。
  const hideBtn = document.createElement('button');
  hideBtn.id = 'mufyx-hide';
  hideBtn.textContent = '✕';
  hideBtn.title = '收起这个按钮（刷新页面就回来；想彻底关掉请在 Tampermonkey 里停用本脚本）';
  document.body.appendChild(hideBtn);

  function placeHide() {
    const r = btn.getBoundingClientRect();
    hideBtn.style.left = (r.right - 8) + 'px';
    hideBtn.style.top = (r.top - 8) + 'px';
  }
  function setHidden(on) {
    btn.style.display = on ? 'none' : '';
    hideBtn.style.display = on ? 'none' : '';
    if (on && panel) { panel.remove(); panel = null; }
    if (!on) placeHide();
  }
  // 只收起当前这次浏览，刷新即恢复。
  // 故意不做「永久隐藏」：那样的人会以为脚本坏了，却找不回来。
  // 真想永久关掉，正解是在 Tampermonkey 里停用本脚本 —— 提示语里写明了。
  hideBtn.onclick = (e) => {
    e.stopPropagation();
    setHidden(true);
    const tip = document.createElement('div');
    tip.textContent = '已收起。刷新页面会回来；想永久关掉请在 Tampermonkey 里停用本脚本。';
    tip.style.cssText = 'position:fixed;left:50%;bottom:24px;transform:translateX(-50%);z-index:2147483647;'
      + 'background:rgba(20,17,30,.96);color:#e9e4f5;border:1px solid rgba(190,170,255,.4);border-radius:12px;'
      + 'padding:10px 16px;font:13px/1.5 system-ui,sans-serif;max-width:86vw;text-align:center';
    document.body.appendChild(tip);
    setTimeout(() => tip.remove(), 5200);
  };
  addEventListener('resize', placeHide);
  addEventListener('scroll', placeHide, true);
  setTimeout(placeHide, 0);

  let panel = null;

  function open() {
    if (panel) { panel.remove(); panel = null; return; }
    panel = document.createElement('div');
    panel.id = 'mufyx-panel';
    panel.innerHTML = `
      <button id="mufyx-close" title="关闭">✕</button>
      <h3>Mufy 批量导出 <span style="opacity:.5;font-weight:400">v${VERSION.replace(/\.0$/, '')}</span></h3>
      <label>范围
        <select id="mufyx-scope">
          <option value="current">当前角色（本页·全部存档）</option>
          <option value="live">当前角色 · 只要正在聊的这一段</option>
          <option value="chatted">全部聊过的角色（慢）</option>
          <option value="followed">全部已关注角色（慢，含没聊过的）</option>
          <option value="check">🩺 体检：哪些卡没了 / 哪些记录空了（不导内容）</option>
          <option value="manual">手动填角色 ID</option>
          <option value="rescue">救回卡已消失的角色（粘聊天页地址）</option>
          <option value="bigsplit">🚑 拆开导（某一段太大、导不出来时用）</option>
          <option value="masks">人设面具（全部，不是聊天记录）</option>
          <option value="cards">我创建的角色卡（全部）</option>
        </select>
      </label>
      <div id="mufyx-livetip" style="display:none;font-size:11.5px;color:#a79ecb;margin:2px 0 0">
        <b>只导你此刻正开着的这一段对话</b>，不碰这个角色的其它存档。
        想把这个角色的全部存档都导下来，选上面那个「当前角色（本页·全部存档）」。
      </div>
      <div id="mufyx-masktip" style="display:none;font-size:11.5px;color:#a79ecb;margin:2px 0 0">
        导的是「人设面具」库，和聊天记录无关。<br>
        每个面具一份，按 备注／名称／性别／我的描述／我的喜好／指令 分好节。
      </div>
      <div id="mufyx-cardtip" style="display:none;font-size:11.5px;color:#a79ecb;margin:2px 0 0">
        导的是你自己创建的角色卡，一张一个文件夹：人设／小剧场／全局美化／情节设定／
        输出设定／样例对话／正则条目等全字段明文，<b>头像和封面图真下下来</b>。<br>
        官方「引继码」XML 把小剧场和全局美化加密了，这里是明文。
      </div>
      <div id="mufyx-checktip" style="display:none;font-size:11.5px;color:#a79ecb;margin:2px 0 0">
        <b>只查状态、不导内容。</b>一次性告诉你两件事：<b>①「我聊过的角色，哪些还没收藏」</b>、
        <b>②「我收藏的角色，哪些已经失效了」</b>（卡被作者删了 / 记录一条不剩 / 关注了从没聊过）。
        跑完出一份 TXT 报告（勾了下面的 JSON 就再多一份机读的 .json）。<br>
        全程<b>只读</b>——不会改动、删除、取关任何东西。<br>
        ⚠️ <b>被作者设为私密的角色查不到</b>：mufy 把它从列表里整个摘掉了，脚本枚举不到。
        那种要用范围里的「救回卡已消失的角色」，报告开头也会再说一遍。
      </div>
      <label id="mufyx-checkscopewrap" style="display:none">体检哪些角色
        <select id="mufyx-checkscope">
          <option value="merged">收藏的 ＋ 聊过的（推荐，最全，也最慢）</option>
          <option value="followed">只查收藏的</option>
          <option value="chatted">只查聊过的</option>
        </select>
      </label>
      <label id="mufyx-folderwrap" style="display:none">收藏夹
        <select id="mufyx-folder"><option value="">全部收藏夹</option></select>
      </label>
      <div id="mufyx-foldertip" style="display:none;font-size:11.5px;color:#a79ecb;margin:2px 0 0"></div>
      <div id="mufyx-scopelock" style="display:none;font-size:11.5px;color:#ffd479;margin:2px 0 0"></div>
      <label id="mufyx-idwrap" style="display:none">角色 ID
        <input type="text" id="mufyx-id" placeholder="地址栏 roleId= 后面那串">
      </label>
      <label id="mufyx-sidwrap" style="display:none">把聊天页地址粘进来（一行一条，可以多条）
        <textarea id="mufyx-sid" rows="3" placeholder="…/?roleId=xxxxxxxx-…&sessionId=xxxxxxxx-…"></textarea>
      </label>
      <div id="mufyx-sidtip" style="display:none;font-size:11.5px;color:#a79ecb;margin:2px 0 0">
        <b>作者把卡设为私密之后</b>，这个角色会从列表里消失、mufy 网页上也打不开 ——
        但<b>记录还在</b>，只是找不到门。门＝<b>浏览器历史记录</b>里那条聊天页地址。<br>
        按 <b>Ctrl+H</b> 打开历史，<b>搜 <code>roleId</code></b>
        （⚠️ <b>搜角色名是找不到的</b>：那些页面的标题全是站名，网址里也只有 ID），
        然后<b>把地址整条复制粘进来，一行一条</b>。<br>
        🔑 <b>分不清哪条是哪个角色？不用分</b> —— <b>一股脑全粘进来</b>，
        脚本会先拉一遍角色列表，<b>还在的自动挑掉</b>，只救真正消失的。<br>
        ⏳ 历史一般只留 90 天。手机怎么翻见 README「作者把角色卡设为私密」那节。
      </div>
      <div id="mufyx-splittip" style="display:none;font-size:11.5px;color:#a79ecb;margin:2px 0 0">
        <b>某一段太大、整段导不出来时用这个。</b>它<b>边翻页边出文件</b>——攒够一包就存下来、
        立刻放掉，所以内存只跟「一包多大」有关，跟这一段有多大<b>没关系</b>。<br>
        🔑 <b>内容一个字都不删</b>，只是分成几个文件装。<br>
        ⚠️ 「每包最多多少段」对这种情况<b>没用</b>：它的最小单位就是 1 段，而撑爆的正是这 1 段。<br>
        角色 ID 留空＝导你当前正开着的这个角色。跑完还会出一份「拆包报告」，
        告诉你这一段是从第几条开始暴走的、哪几包才是你真正的聊天。
      </div>
      <label id="mufyx-partwrap" style="display:none">每包最多多少万字
        <input type="number" id="mufyx-partsize" min="10" step="10" value="500">
      </label>
      <div id="mufyx-parttip" style="display:none;font-size:11.5px;color:#a79ecb;margin:2px 0 0">
        默认 500 万字 ≈ 一个 10MB 的文件。手机内存小就填 <b>100</b>，文件多一点但更稳。<br>
        ⚠️ 从第二个文件起浏览器可能问「是否允许下载多个文件」，<b>一定要点允许</b>。
      </div>
      <label id="mufyx-chunkwrap">每包最多多少段对话（留空＝不分包）
        <input type="number" id="mufyx-chunk" min="1" step="1" placeholder="留空＝一个角色一个包">
      </label>
      <div id="mufyx-chunktip" style="display:none;font-size:11.5px;color:#a79ecb;margin:2px 0 0">
        对话特别多的角色（上百段）在手机上、甚至电脑上都可能因为内存不够而失败。
        🔑 数的是<b>「段」不是「轮」</b>：一个存档、或正在聊的那一场算 1 段，聊得再长也是 1 段。
        只有 1 段的角色填多少都只出一个包；想把<b>一段</b>切成几个文件，用范围里的「🚑 拆开导」。<br>
        填个 <b>20</b> 试试：脚本会**一批一批地抓、抓完就放掉**，内存峰值只跟一批有关。<br>
        代价是同一个角色会出好几个包（文件名带「第几到第几段」）。
      </div>
      <label id="mufyx-startwrap" style="display:none">从第几个角色开始（中断后接着跑用）
        <input type="number" id="mufyx-start" min="1" step="1" value="1">
      </label>
      <div id="mufyx-starttip" style="display:none;font-size:11.5px;color:#a79ecb;margin:2px 0 0">
        导到一半被打断（手机上常见）不用从头来：看日志里最后成功的是第几个，
        下次填它的下一个。<br>
        ⚠️ 顺序按「最近聊过」排，<b>中途别去聊天</b>，不然编号会变。
      </div>
      <label id="mufyx-shapewrap">输出方式
        <select id="mufyx-shape">
          <option value="split">每段对话一个文件（打包成 ZIP）</option>
          <option value="one">全部合并成一份 Markdown</option>
          <option value="epub">每个角色一本电子书（EPUB）</option>
          <option value="tavern">酒馆对话（.jsonl，一段存档一个文件）</option>
        </select>
      </label>
      <div id="mufyx-tidytip" style="display:none;font-size:11.5px;color:#a79ecb;margin:2px 0 0">
        这一条导的不是对话，「清理 think」对它没有作用。
      </div>
      <div id="mufyx-shapetip" style="font-size:11.5px;color:#a79ecb;margin:2px 0 0"></div>
      <label id="mufyx-nochatwrap" style="display:none"><input type="checkbox" id="mufyx-nochat"> 连没聊过的也导（只有开场白）</label>
      <div id="mufyx-nochattip" style="display:none;font-size:11.5px;color:#a79ecb;margin:2px 0 0">
        关注了但<b>从没聊过</b>的角色没有任何对话记录，但<b>开场白还在卡上</b>（常有一两千字）。
        勾上会给它们各出一个只装开场白的包。<br>
        ⏳ <b>卡还在才拿得到</b>——作者一旦删卡或设为私密，开场白也跟着没了。
      </div>
      <label id="mufyx-autoloadwrap"><input type="checkbox" id="mufyx-autoload" checked> 存档只剩摘要时，自动「载入」还原全文</label>
      <div id="mufyx-autoloadtip" style="font-size:11.5px;color:#a79ecb;margin:2px 0 0">
        mufy 现在<b>存档后会清空原会话</b>，不载入就只拿得到一问一答。勾上会替你逐条点「载入」。<br>
        载入会临时换掉这个角色的「当前聊天」，<b>每个角色导完会自动切回去</b>
        （原来那段会先存成一条备注为「导出工具…（可删）」的存档，再载入回来，一个字不丢）。
      </div>
      <label id="mufyx-tidywrap"><input type="checkbox" id="mufyx-tidy" checked> 清理 think / 状态栏 HTML</label>
      <label><input type="checkbox" id="mufyx-json" checked> <span id="mufyx-jsonlabel">附带 JSON 完整备份</span></label>
      <div class="row">
        <button id="mufyx-go">开始导出</button>
      </div>
      <div id="mufyx-recent"></div>
      <div id="mufyx-log">准备就绪。</div>
    `;
    document.body.appendChild(panel);
    renderRecent(); // 面板关掉再打开，之前生成的文件还留着，能继续手动保存

    const $ = (id) => panel.querySelector('#' + id);
    $('mufyx-close').onclick = () => { panel.remove(); panel = null; };

    // 收藏夹列表：用到才拉（不选收藏夹的人不该为它多发一个请求）。
    // 🔴 拉不到必须说出来 —— 静默留一个孤零零的「全部收藏夹」会让人以为
    //    「我没有收藏夹」或者「筛选生效了」，两种误会都比多一行红字糟得多。
    // ⚠️ 收藏夹名一律走 textContent：名字里带 < 也不会把面板顶坏。
    let folderLoaded = false;
    async function loadFolders() {
      if (folderLoaded) return;
      folderLoaded = true;
      const sel = $('mufyx-folder');
      const tip = $('mufyx-foldertip');
      tip.textContent = '正在读收藏夹…';
      const got = await getFolders();
      const keep = sel.value;
      sel.textContent = '';
      const all = document.createElement('option');
      all.value = ''; all.textContent = '全部收藏夹';
      sel.appendChild(all);
      for (const f of got.list) {
        const o = document.createElement('option');
        o.value = f.folderId;
        // 带上数量：夹里「说有几个」和体检最后查到几个对不上时，一眼能看出来
        o.textContent = f.name + '（' + f.count + '）';
        sel.appendChild(o);
      }
      if (keep) sel.value = keep;
      if (got.error) {
        folderLoaded = false;   // 这次没成，下次切回来还能再试
        tip.textContent = '🔴 收藏夹列表没读到：' + got.error
          + '。这次只能按「全部」跑 —— 不是你没有收藏夹，是这个接口这次没给。';
      } else if (!got.list.length) {
        tip.textContent = '这个账号下没有收藏夹（或者 mufy 这次没返回）。选「全部收藏夹」就行。';
      } else {
        tip.textContent = `读到 ${got.list.length} 个收藏夹（括号里是夹里的角色数）。`
          + '收藏夹只筛「已关注」那一半——「聊过的角色」不挂在收藏夹底下，不受它影响。'
          + '⚠️ 已下架 / 被设为私密的角色，mufy 连名字都不给，'
          + '夹里的计数却还记着它们——差了几个脚本会当场喊出来。'
          + (got.truncated ? ' 🔴 收藏夹多到翻页翻到上限了，可能没读全。' : '');
      }
    }
    // 面具那条路和聊天记录不共用参数：EPUB 无从谈起（没有对话可成章），
    // 「清理 think」也无从谈起（面具本来就是纯文本设定）。
    // 这两项不静默忽略，而是当场改掉界面说明白 —— 静默忽略等于骗人。
    const syncUI = () => {
      const scope = $('mufyx-scope').value;
      const isMask = scope === 'masks';
      const isCard = scope === 'cards';
      const isCheck = scope === 'check';
      const isSplit = scope === 'bigsplit';
      const other = isMask || isCard; // 这两条都不是聊天记录
      const shapeSel = $('mufyx-shape');
      const epubOpt = shapeSel.querySelector('option[value=epub]');

      // 拆开导也要填角色 ID（留空＝当前页那个角色）
      $('mufyx-idwrap').style.display = (scope === 'manual' || scope === 'bigsplit') ? 'block' : 'none';
      $('mufyx-splittip').style.display = scope === 'bigsplit' ? 'block' : 'none';
      $('mufyx-partwrap').style.display = scope === 'bigsplit' ? 'block' : 'none';
      $('mufyx-parttip').style.display = scope === 'bigsplit' ? 'block' : 'none';
      const rescue = scope === 'rescue';
      $('mufyx-sidwrap').style.display = rescue ? 'block' : 'none';
      $('mufyx-sidtip').style.display = rescue ? 'block' : 'none';
      // 只导一段时，「每包最多多少段」没有意义 —— 与其让它静静地不起作用，不如直接说
      // 救援也一样：抓的是你点名的那几段，分包无从谈起。
      const liveOnly = scope === 'live';
      $('mufyx-livetip').style.display = liveOnly ? 'block' : 'none';
      $('mufyx-chunk').disabled = liveOnly || rescue;
      $('mufyx-chunk').placeholder = liveOnly ? '只导一段，用不上分包'
        : rescue ? '救援模式抓的是你点名的段，用不上分包' : '留空＝一个角色一个包';
      // 「从第 N 个开始」只对成批跑的范围有意义（单个角色、面具、角色卡都不需要）。
      // 体检同样成批跑、同样会在手机上被打断，所以它也要能接着跑。
      const batch = scope === 'chatted' || scope === 'followed' || isCheck;
      $('mufyx-startwrap').style.display = batch ? 'block' : 'none';
      $('mufyx-starttip').style.display = batch ? 'block' : 'none';
      // 只有「全部已关注」里才可能混着从没聊过的（「全部聊过的角色」按定义都聊过）
      const followed = scope === 'followed';
      $('mufyx-nochatwrap').style.display = followed ? 'block' : 'none';
      $('mufyx-nochattip').style.display = followed ? 'block' : 'none';
      // 体检只查状态、不产出聊天内容，所以「输出方式」「分批」「清理 think」全都无从谈起。
      // 一律当场藏掉并改说法，不留在那儿假装能用（面具那条路就是这么处理的）。
      $('mufyx-checktip').style.display = isCheck ? 'block' : 'none';
      $('mufyx-checkscopewrap').style.display = isCheck ? 'block' : 'none';
      // 拆开导只出「按字数切的 .md（＋同名 .json）」，ZIP/EPUB/酒馆都无从谈起；
      // 分批也无从谈起（它切的就是段内）。一律藏掉，不留在那儿假装能用。
      $('mufyx-shapewrap').style.display = (isCheck || isSplit) ? 'none' : 'block';
      $('mufyx-tidywrap').style.display = isCheck ? 'none' : 'block';
      // 自动载入只对导聊天记录的那几条路有意义（体检不导内容；面具和角色卡不是聊天记录）
      const canLoad = ['current', 'live', 'chatted', 'followed', 'manual', 'rescue', 'bigsplit'].includes(scope);
      $('mufyx-autoloadwrap').style.display = canLoad ? 'block' : 'none';
      $('mufyx-autoloadtip').style.display = canLoad ? 'block' : 'none';
      // 「附带 JSON」在体检下换个说法：它决定的是要不要再下一份**机读的报告**
      $('mufyx-jsonlabel').textContent = isCheck ? '同时下一份 JSON 报告（机器可读）'
        : isSplit ? '每包另附一份 JSON 原文（一包一个）'
        : '附带 JSON 完整备份';
      // 收藏夹只对「已关注」那一半有效：「聊过的角色」不挂在收藏夹底下
      const wantFolder = scope === 'followed' || (isCheck && $('mufyx-checkscope').value !== 'chatted');
      $('mufyx-folderwrap').style.display = wantFolder ? 'block' : 'none';
      $('mufyx-foldertip').style.display = wantFolder ? 'block' : 'none';
      if (wantFolder) loadFolders();
      // 🔴 选了夹之后，「体检哪些角色」那两项的**含义变了**，所以把文案改掉。
      //    不锁死 —— 两种范围都有人要（只清点这个夹 / 顺带找出聊过但没收藏的），
      //    该做的是让人一眼看懂自己选的是哪种，而不是替他决定。
      const folderPicked = isCheck && wantFolder && !!$('mufyx-folder').value;
      const csSel = $('mufyx-checkscope');
      csSel.disabled = false;
      const optM = csSel.querySelector('option[value=merged]');
      const optF = csSel.querySelector('option[value=followed]');
      optM.textContent = folderPicked ? '这个收藏夹 ＋ 聊过的全部（能顺带找出「聊过了但还没收藏」）'
        : '收藏的 ＋ 聊过的（推荐，最全，也最慢）';
      optF.textContent = folderPicked ? '只查这个收藏夹里的（最快）' : '只查收藏的';
      const lock = $('mufyx-scopelock');
      lock.style.display = folderPicked ? 'block' : 'none';
      if (folderPicked) {
        lock.innerHTML = csSel.value === 'merged'
          ? '这一轮会查<b>这个夹 ＋ 你聊过的全部角色</b>（比只查夹慢很多）。'
            + '好处是能顺带找出「聊过了但还没收藏」的那批。<br>'
            + '只想清点这个夹，就把上面换成「<b>只查这个收藏夹里的</b>」。'
          : '这一轮<b>只查这个夹里的角色</b>，你其余的收藏和聊过的角色都不查。<br>'
            + '⚠️ 夹里的角色本来就都是收藏过的，所以这种范围下'
            + '<b>找不出「聊过了但还没收藏」</b>——要那个就换成上面那项。';
      }

      // 分批只对聊天记录有意义（面具/角色卡不是按段组织的；体检根本不产出内容）
      $('mufyx-chunkwrap').style.display = (other || isCheck || isSplit) ? 'none' : 'block';
      $('mufyx-chunktip').style.display = (other || isCheck || isSplit) ? 'none' : 'block';
      $('mufyx-masktip').style.display = isMask ? 'block' : 'none';
      $('mufyx-cardtip').style.display = isCard ? 'block' : 'none';
      $('mufyx-tidytip').style.display = other ? 'block' : 'none';

      const tavernOpt = shapeSel.querySelector('option[value=tavern]');
      tavernOpt.disabled = other;
      tavernOpt.textContent = other
        ? `酒馆对话（.jsonl · ${isMask ? '面具' : '角色卡'}不适用）`
        : '酒馆对话（.jsonl，一段存档一个文件）';
      if (other && shapeSel.value === 'tavern') shapeSel.value = 'split';

      epubOpt.disabled = other;
      epubOpt.textContent = other
        ? `每个角色一本电子书（EPUB · ${isMask ? '面具' : '角色卡'}不适用）`
        : '每个角色一本电子书（EPUB）';
      if (other && shapeSel.value === 'epub') shapeSel.value = 'split';

      shapeSel.querySelector('option[value=split]').textContent =
        isMask ? '每个面具一个文件（打包成 ZIP）'
        : isCard ? '每张卡一个文件夹（打包成 ZIP，含图片）'
        : '每段对话一个文件（打包成 ZIP）';
      shapeSel.querySelector('option[value=one]').textContent =
        isCard ? '全部合并成一份 Markdown（不含图片）' : '全部合并成一份 Markdown';

      // 四个输出方式各配一句人话。零基础的人是在**这里**做决定的，
      // 只在 README 里写清楚等于没写 —— 他不会先去读说明书。
      const SHAPE_TIP = {
        split: '<b>做备份就选它（默认）。</b>出来是一个压缩包：一段对话一个文件，' +
               '外加目录和 <code>_原始数据.json</code>（一字不改的原文）。' +
               '电脑上用网页阅读器能直接打开，不用解压。',
        one:   '<b>想一口气从头读到尾就选它。</b><b>一个角色出一份</b>（不是所有角色挤进一个文件），' +
               '开场白和每段依次排下来。比 ZIP 少一个目录索引；' +
               '勾了 JSON 的话会<b>另外单独下一个 .json</b>，别以为漏了。',
        epub:  '<b>当小说读就选它。</b>直接出电子书，导进微信读书 / 图书 / 静读天下就能翻。' +
               '书里一律是清理过的正文，<b>不含原始数据</b> —— 要备份请另导一次 ZIP。',
        tavern:'<b>只有要导进酒馆才选它。</b>一段存档一个 .jsonl，附导入说明。' +
               '<b>不放开场白</b>（酒馆会用角色卡自带的那条，塞进去会重复）。',
      };
      const MASK_TIP = '这一条导的不是聊天记录，所以「电子书」「酒馆」都用不上；' +
                       'ZIP 是一件一个文件＋目录＋原始 JSON，合并是全部接成一份。';
      $('mufyx-shapetip').innerHTML = other ? MASK_TIP : (SHAPE_TIP[shapeSel.value] || '');
      $('mufyx-shapetip').style.display = (isCheck || isSplit) ? 'none' : 'block';
    };
    $('mufyx-scope').onchange = syncUI;
    $('mufyx-shape').onchange = syncUI;
    $('mufyx-checkscope').onchange = syncUI;
    // 选中一个夹时，默认切到「只查这个收藏夹里的」——十有八九是这个意思（clover 就是）。
    // 但**不锁**：选项还能改，改了上面那段说明会跟着变。
    $('mufyx-folder').onchange = () => {
      if ($('mufyx-folder').value && $('mufyx-checkscope').value === 'merged') {
        $('mufyx-checkscope').value = 'followed';
      }
      syncUI();
    };
    $('mufyx-go').onclick = () => run(panel);
  }

  // 结尾必须按「这一轮到底产出了几个文件」说话。
  // 有用户反馈「面板说导出完成了，但下载列表里什么都没有」——
  // 其中一种情况就是这一轮**压根没产出文件**（比如那个角色的存档都看不到了），
  // 而旧文案不管三七二十一都说「文件在下载目录里」，等于在骗人。
  function reportFinish(report) {
    if (downloadCount === 0) {
      report('⚠️ 这次没有产生任何文件。');
      // 🔴 这句话以前不分情况都说「没有会员时过期存档看不到」——
      //    而 2026-08-14 那位用户碰到的其实是「作者把卡设为私密了」，
      //    于是这句话把她往会员/过期那个方向带了一圈。原因不同，说法就得不同。
      if (sawCardMissing) {
        report('   原因上面写了：**这个角色的卡在 mufy 那边取不到了**（作者设为私密或删除）。');
        report('   卡一没，「最后聊的那一段」的线索也跟着没了（两者在同一个返回里），');
        report('   而这个角色又没有存档可列 —— 于是一段都找不到。');
        report('   🔑 **但正文很可能还在**：只要拿得到那一段的「对话 ID」就能整段导回来。');
        report('   去浏览器的历史记录里翻出那个角色的聊天页地址（里面带 roleId 和 sessionId），');
        report('   整条粘进范围里的「救回卡已消失的角色」那一项。');
        return;
      }
      report('   上面的日志会说明原因：常见是「没有可导出的对话」——');
      report('   没有会员时，过期的历史存档在 mufy 那边就看不到了，接口也不会返回，脚本拿不到。');
      return;
    }
    report(`全部完成，本次产出 ${downloadCount} 个文件，在浏览器的下载目录里。`);
    report('   （下载列表里没有？面板底部有「⬇ 手动保存」可以补存。）');
  }

  async function run(panel) {
    const $ = (id) => panel.querySelector('#' + id);
    const log = $('mufyx-log');
    const goBtn = $('mufyx-go');
    const lines = [];
    // 🔴 2026-08-10 用户报：「导完之后没法往上划，看不到有几个档没导出来，
    //    被后面的消息顶上去了」。查下来是两件事叠在一起，都在这三行里：
    //      · `lines.slice(-40)` —— **不是滑不上去，是那些行真的被丢掉了**。
    //        导两百个角色轻松几百行，40 行连结尾汇总都装不下多少。
    //      · 每来一行就 `scrollTop = scrollHeight` —— 用户正往上翻的时候会被**拽回底部**，
    //        于是"看不到"变成了"看到了也留不住"。
    //    现在：全留（只留一个防失控的上限），而且**只有你本来就贴着底部时才自动跟随**。
    const LOG_MAX_LINES = 5000;
    const report = (m) => {
      lines.push(m);
      // 判「贴着底部」要留一点余量：行高不是整数，滚到底也常差一两像素。
      // ⚠️ 必须在改内容**之前**量，改完再量就永远是"不在底部"。
      const atBottom = log.scrollHeight - log.scrollTop - log.clientHeight < 24;
      if (lines.length > LOG_MAX_LINES) {
        lines.splice(0, lines.length - LOG_MAX_LINES);
        log.textContent = lines.join('\n');     // 只有超上限时才整体重建（几乎不会发生）
      } else {
        // 🔴 别每来一行就把整份 join 一遍 —— 那是平方级的：
        //    导两百个角色能有几千行，我自己测的时候把浏览器卡死了 30 秒。
        //    平时只往后追加一个文本节点。
        // 第一行要把占位的「准备就绪。」顶掉，不能直接粘在它后面
        if (lines.length === 1) log.textContent = m;
        else log.append('\n' + m);
      }
      if (atBottom) log.scrollTop = log.scrollHeight;
    };
    logSink = report; // downloadBlob 埋得深，靠这个把「⬇ 文件名 大小」写进同一份日志

    const shape = $('mufyx-shape').value;
    const opts = {
      tidy: $('mufyx-tidy').checked,
      json: $('mufyx-json').checked,
      shape,
      split: shape === 'split',
      chunk: Math.max(0, parseInt($('mufyx-chunk').value, 10) || 0),
      // 🔑 只有电子书按时间正序（旧 → 新）。
      //    书是从第一页开始读的 —— 有用户拿到书翻开第一章，看到的是最近那段，
      //    以为「最前面的聊天记录消失了」，其实它在最后一章。
      //    ZIP 保持「新 → 旧」不变：那是备份，查最近的最方便，
      //    而且 00_目录.md 里本来就写明了排序规则。
      //    ⚠️ 这个开关要在**排序**这一步生效，不能只在渲染时把章节倒过来 ——
      //    否则分批导出时「书内正序、书与书之间倒序」，更乱。
      oldestFirst: shape === 'epub',
      autoLoad: $('mufyx-autoload').checked,
      _moved: new Map(),        // 自动载入挪过「当前聊天」的角色 → 导完切回（见 restoreCurrent）
    };
    const scope = $('mufyx-scope').value;
    opts.liveOnly = scope === 'live';   // 只导「正在聊的这一段」
    // 🔴 v1.54：输入框灰了不等于值没了 —— 以前选「只要正在聊的这一段」时，框里残留的 20
    //    照样生效，日志写「本批抓第 1–1 段」、文件名带「第1-1段」，
    //    用户就一直等「第二包」（2026-12-05 用户反馈）。单段 / 救援用不上分包，这里直接归零。
    if (scope === 'live' || scope === 'rescue') opts.chunk = 0;

    goBtn.disabled = true;
    lines.length = 0;
    downloadCount = 0;
    sawCardMissing = false;

    // 导出期间别让屏幕熄。有安卓用户反馈「导全部角色时息屏几次之后就直接被踢出去了」——
    // 手机息屏/切后台之后系统会回收标签页，导出当场断。
    // Wake Lock 只在页面可见时有效，息屏或切走会自动释放，所以回到前台要重新申请。
    await acquireWakeLock(report);
    document.addEventListener('visibilitychange', onVisibleReacquire);

    try {
      report('确认登录态…');
      await ensureToken();
      report('登录态 OK');

      // 角色卡也是账号级的，走自己的路
      if (scope === 'cards') {
        report('读取你创建的角色卡…');
        const cards = await getMyCards(report);
        if (!cards.length) throw new Error('没找到你创建的角色卡。');
        await emitCards(cards, opts, stamp(), report);
        reportFinish(report);
        return;
      }

      // 面具是账号级的一份清单，不挂角色，走自己的路，走完就结束
      if (scope === 'masks') {
        report('读取人设面具库…');
        const got = await getMasks(report);
        const masks = got.list;
        if (!masks.length) throw new Error('面具库是空的（或者接口没返回内容）。');
        report(`共 ${masks.length} 个面具。`);
        // 少拿到了要当场喊，而且这句话得跟着进文件——只写日志会被后面几百行冲走
        opts.maskNote = maskShortfallNote(masks.length, got.total, got.truncated);
        if (opts.maskNote) report('🔴 ' + opts.maskNote);
        await emitMasks(masks, opts, stamp(), report);
        reportFinish(report);
        return;
      }

      // 救援：卡没了、角色从列表里消失了，只能靠用户手上的地址把门找回来。
      // 这条路和下面那套「先拿一串 characterId 再逐个 collectCharacter」不一样
      // （它根本列不出 session），所以单独走完就结束。
      if (scope === 'rescue') {
        const parsed = parseRescueInput($('mufyx-sid').value);
        for (const b of parsed.bad) {
          report(`⚠️ 这一行里没找到 roleId，跳过：${b}…`);
        }
        if (!parsed.groups.length) {
          throw new Error('没解析出任何 roleId。请把聊天页的**整条地址**粘进来'
            + '（形如 ?roleId=…&sessionId=…），一行一条。');
        }
        const noSid = parsed.groups.filter((g) => !g.sessionIds.length).length;
        if (noSid) {
          report(`⚠️ 有 ${noSid} 个角色只给了 roleId、没有 sessionId ——`);
          report('   那就只能导它还列得出来的存档段，没存过档的段仍然够不着。');
        }
        // 🔴 2026-08-14 实测点破的一件事：**聊天页的标题是站名，
        //    每一页都一样，网址里也只有两串 ID —— 没有任何地方带角色名。**
        //    所以在浏览器历史里根本没法按角色名去找，也分不出哪一条是那个消失的角色。
        //    ⇒ 别让人去分辨：让他把历史里的 mufy 聊天页地址**一股脑全粘进来**，
        //      由脚本拉一遍「聊过的角色」列表，**还在列表里的自动挑掉**（那些没消失，
        //      正常导出就能拿到），只救真正消失的那些。
        report('先拉一遍「聊过的角色」列表，把还在的挑掉…');
        const alive = new Map();
        try {
          for (const c of await getCharacterList(false)) {
            if (c.characterId) alive.set(c.characterId, c.name || '');
          }
          report(`  列表里有 ${alive.size} 个角色。`);
        } catch (e) {
          report(`  （列表读不到：${e.message}——那就不挑了，你给的全都导。）`);
        }
        const skipped = [];
        const todo = parsed.groups.filter((g) => {
          if (!alive.size || !alive.has(g.characterId)) return true;
          skipped.push(alive.get(g.characterId) || g.characterId.slice(0, 8));
          return false;
        });
        if (skipped.length) {
          report(`跳过 ${skipped.length} 个**还在列表里**的角色（它们没消失，用别的范围正常导就行）：`);
          report('   ' + skipped.join('、'));
        }
        if (!todo.length) {
          throw new Error('你给的这些角色**都还在「聊过的角色」列表里，没有需要救的**。'
            + '想导它们请用「全部聊过的角色」或「手动填角色 ID」。');
        }
        report(`救援模式：${todo.length} 个消失的角色，`
          + `${todo.reduce((n, g) => n + g.sessionIds.length, 0)} 个对话 ID。`);
        const ts2 = stamp();
        let ok = 0;
        for (const g of todo) {
          try {
            const pack = await collectBySessions(g.characterId, g.sessionIds, opts, report);
            if (!pack.sessions.length) {
              report(`  ⚠️ 【${pack.name}】一段都没抓到，不出文件。对话 ID 对吗？`);
              continue;
            }
            if (await emit(pack, opts, ts2, report)) ok += 1;
          } catch (e) {
            report(`❌ 【${g.characterId.slice(0, 8)}】失败：${e.message}`);
          } finally {
            // 跟主路径一样：自动载入挪过「当前聊天」的，这个角色一导完就切回去
            try { await restoreCurrent(g.characterId, opts, report); } catch (e) { /* 自己会报 */ }
          }
        }
        report(`救援完成：${ok} 个角色出了文件。`);
        if (opts.loadedCount) report(`🔓 其中 ${opts.loadedCount} 段存档的原会话已被 mufy 清空，都已自动「载入」还原成全文。`);
        if (opts.stubCount) report(`🔴 有 ${opts.stubCount} 段只留下了存档摘要（一问一答），日志上面逐段写了。`);
        reportFinish(report);
        return;
      }

      // 🚑 拆开导：某一段太大，整段导会把浏览器撑爆。边翻页边出文件，走完就结束。
      // 这条路故意**不复用** collectCharacter —— 那一套是「整段进内存再打包」，
      // 正是这里要绕开的东西。和「救回卡已消失的角色」一样，单开一条。
      if (scope === 'bigsplit') {
        const rid = ($('mufyx-id').value.trim() || qs('roleId') || '').trim();
        if (!rid) {
          throw new Error('请在「角色 ID」里填 roleId（地址栏 roleId= 后面那串），'
            + '或者在那个角色的聊天页里再点一次「开始导出」。');
        }
        const part万 = Math.max(10, parseInt($('mufyx-partsize').value, 10) || PART_CHARS_DEFAULT_万);
        const partChars = part万 * 10000;

        const got0 = await getCharacter(rid);
        const charName = got0.name;
        if (got0.missing) {
          report('⚠️ 这个角色的卡在 mufy 那边取不到了（作者删了卡、或者设为私密）。');
          report('   开场白拿不到了，但**聊天记录照样导**，名字会退成角色 ID 前八位。');
        }
        report(`【${charName}】准备拆开导，每包最多 ${part万} 万字。`);

        // 段清单：存档 + 「最后聊的那一段」（后者常常没存过档，只走存档会漏）
        const segs = new Map();
        const segArcs = new Map();          // sourceSessionId → 它的全部存档（自动载入要用）
        const arcLabel = (a) => String(a.createdAt || '').slice(0, 10) + (a.remark ? ' ' + a.remark : '');
        try {
          for (const a of await getArchives(rid)) {
            if (!a.sourceSessionId) continue;
            if (!segs.has(a.sourceSessionId)) segs.set(a.sourceSessionId, arcLabel(a));
            if (!segArcs.has(a.sourceSessionId)) segArcs.set(a.sourceSessionId, []);
            segArcs.get(a.sourceSessionId).push(a);
          }
        } catch (e) {
          report(`  ⚠️ 存档列表读不到（${e.message}），只能导「最后聊的那一段」。`);
        }
        const live = qs('roleId') === rid && qs('sessionId') ? qs('sessionId') : got0.lastSessionId;
        if (live && !segs.has(live)) segs.set(live, '最后聊的那一段（可能没存过档）');
        if (!segs.has(live) && !segs.size) {
          throw new Error('这个角色一段对话都列不出来。如果卡也没了，请改用「救回卡已消失的角色」，'
            + '把聊天页地址整条粘进去。');
        }
        report(`  共 ${segs.size} 段，逐段拆。`);

        const ts4 = stamp();
        const stem = safeName(charName);
        const R = [];                       // 拆包报告
        R.push(`Mufy 拆开导 · 报告　v${VERSION}`);
        R.push(`角色：${charName}`);
        R.push(`roleId：${rid}`);
        R.push(`导出时间：${new Date().toLocaleString('zh-CN')}`);
        R.push(`每包上限：${part万} 万字`);
        R.push('');
        R.push('🔑 内容一个字都没删 —— 这条路只做一件事：按字数把太大的一段切成几个文件。');
        R.push('');

        let segNo = 0, 出了几个文件 = 0;
        // 用队列而不是直接 for…of segs：存过档的段原会话被清空时，要就地换成「它的每条存档」
        const queue = [...segs].map(([sid, label]) => ({ sid, label }));
        for (let qi = 0; qi < queue.length; qi++) {
          let { sid, label } = queue[qi];
          // 🔓 v1.53：mufy 存档之后原会话被清空，这里以前会「取到 0 条、切成 0 包」，等于什么都没出。
          //    先花一次请求探一下原会话是不是空的；空的就换成逐条载入它的存档（每条是独立快照）。
          //    ⚠️ 不能用 getDialogs 探 —— 这条路要避开的正是「整段进内存」。
          const arcs = segArcs.get(sid);
          if (!queue[qi].arc && opts.autoLoad && arcs && arcs.length) {
            let n = null;
            try {
              const d = await api(`/api/dialogs/query?sessionId=${encodeURIComponent(sid)}` +
                `&characterId=${encodeURIComponent(rid)}&pageNum=1&pageSize=1`);
              n = d && typeof d.total === 'number' ? d.total : ((d && d.data) || []).length;
            } catch (e) { /* 探不到就照原样拆，别瞎换 */ }
            if (n === 0) {
              report(`── ${label}：原会话已经被 mufy 清空了，改为自动载入它的 ${arcs.length} 条存档再拆`);
              queue.splice(qi, 1, ...arcs.map((a) => ({ sid, arc: a, label: arcLabel(a) + '（自动载入的存档）' })));
              ({ label } = queue[qi]);
            }
          }
          if (queue[qi].arc) {
            try {
              noteMoved(opts, rid, got0.lastSessionId, charName);
              sid = await loadArchive(rid, queue[qi].arc.archiveId);
              opts.loadedCount = (opts.loadedCount || 0) + 1;
            } catch (e) {
              report(`  ⚠️ 自动载入存档「${label}」失败：${e.message}`);
              R.push(`── ${label}　🔴 自动载入失败：${e.message}`);
              R.push('');
              continue;
            }
          }
          segNo += 1;
          report(`── 第 ${segNo}/${queue.length} 段　${sid.slice(0, 8)}…　${label}`);
          const info = { charName, characterId: rid, sessionId: sid, segNo, desc: false };
          const 本段文件 = [];
          const st = await streamSessionParts(sid, rid, partChars, async (msgs, partNo, from, to, chars, desc) => {
            info.from = from; info.to = to; info.chars = chars; info.desc = desc;
            const base = `mufy_${stem}_${ts4}_第${segNo}段_第${from}-${to}条`;
            download(base + '.md', partToMarkdown(info, msgs, opts));
            if (opts.json) {
              download(base + '.json', JSON.stringify({
                characterId: rid, name: charName, sessionId: sid,
                segNo, part: partNo, from, to, count: msgs.length,
                exportedAt: new Date().toISOString(),
                dialogs: msgs,
              }, null, 2));
            }
            出了几个文件 += opts.json ? 2 : 1;
            本段文件.push({ partNo, from, to, chars });
            report(`  📦 第 ${partNo} 包：第 ${from}–${to} 条，约 ${字数(chars)}`);
          });

          R.push(`── 第 ${segNo} 段　${sid}　${label}`);
          R.push(`   实际取到 ${st.got} 条（接口说 ${st.expected == null ? '?' : st.expected}）` +
                 `，切成 ${st.parts} 包`);
          if (st.earliest) R.push(`   时间跨度：${st.earliest} → ${st.latest}`);
          const 总字 = st.lens.reduce((a, b) => a + b, 0);
          R.push(`   共约 ${字数(总字)}，平均每条 ${Math.round(总字 / Math.max(1, st.got))} 字`);
          if (st.desc && !st.asc) {
            R.push('   ⚠️ 接口是按**从新到旧**给的：第 1 包是最近的那部分，包号越大越早。');
          }
          if (st.expected !== null && st.got < st.expected) {
            R.push(`   🔴 接口说共 ${st.expected} 条，只取到 ${st.got} 条 —— 少的那些 mufy 那边也翻不出来了。`);
            report(`  🔴 接口说 ${st.expected} 条，只取到 ${st.got} 条。`);
          }
          if (st.stopped) {
            R.push(`   🔴 中途停了：${st.stopped}　（已经出的包是真的，没受影响）`);
            report(`  🔴 中途停了：${st.stopped}`);
          }
          // 🔑 几十个文件摆在下载目录里，人不知道该从哪读。
          //    把「疑似从第几条开始暴走」算出来，就能告诉她哪几包才是真正的聊天。
          const ra = guessRunawayStart(st.lens);
          if (ra) {
            R.push(`   ⚠️ 疑似从第 ${ra.第几条} 条开始暴走：`);
            R.push(`      前面平均每条 ${ra.基线} 字上下，这之后经常单条上万字。`);
            // ⚠️ 分界落在第 1 包时，「它之前的包」根本不存在 —— 那句话自相矛盾。
            //    两种情况说法必须分开，不然读的人会以为自己漏了几个文件。
            const 分界 = 本段文件.find((f) => f.to >= ra.第几条);
            if (分界 && 分界.partNo > 1) {
              R.push(`      → 第 1–${分界.partNo - 1} 包（到第 ${分界.from - 1} 条为止）多半是你真正的聊天；`);
              R.push(`        第 ${分界.partNo} 包跨在分界上，再往后基本都是暴走出来的内容。`);
            } else if (分界) {
              R.push(`      → 分界就落在**第 1 包里面**（这一包装的是第 ${分界.from}–${分界.to} 条）：`);
              R.push(`        这一包前半截是你真正的聊天，从第 ${ra.第几条} 条起开始暴走；`);
              R.push(`        后面的包基本都是暴走出来的内容。`);
            }
            R.push('      （这只是按字数猜的，不一定准，自己翻一眼最保险。）');
            report(`  ⚠️ 疑似从第 ${ra.第几条} 条开始暴走（前面平均 ${ra.基线} 字/条）。`);
          }
          R.push('');
          await sleep(200);
        }

        R.push('── 怎么读这些文件 ──');
        R.push('  文件名里的「第 A-B 条」就是这一包装的是第几条到第几条。');
        R.push('  .md 是能直接读的正文；.json 是同一批消息的原文备份（勾了才有）。');
        R.push('  如果上面写了「疑似从第 N 条开始暴走」，先看 N 之前的那几包。');
        R.push('');
        R.push('── 为什么要拆 ──');
        R.push('  聊天时模型有时会停不下来，一直生成新正文（每次内容都不一样，不是复读）。');
        R.push('  当时不一定看得出来，只觉得「这次输出好久没结束」。');
        R.push('  于是一段对话能堆到几千万字 —— 整段导会把浏览器直接撑爆。');
        R.push('  这条路边抓边出文件，所以多大都导得出来。**内容一个字没删。**');
        download(`mufy_${stem}_${ts4}_拆包报告.txt`, R.join('\n'));

        report(`拆完了：${segNo} 段，共产出 ${出了几个文件 + 1} 个文件（含一份拆包报告）。`);
        report('   ⚠️ 文件多，浏览器可能拦掉后面的自动下载——面板底部「⬇ 手动保存」能补存最近几个。');
        reportFinish(report);
        return;
      }

      // 体检：只查状态、不导内容。下面那套「收集 → 打包」它一样都用不上，走完就结束。
      if (scope === 'check') {
        const cs = $('mufyx-checkscope').value;
        const fsel = $('mufyx-folder');
        // 收藏夹只筛「已关注」那一半；只查聊过的时候它没有意义，这里直接置空，
        // 免得报告抬头写着一个根本没起作用的夹名。
        const folderId = cs === 'chatted' ? '' : fsel.value;
        const folderLabel = folderId ? ((fsel.options[fsel.selectedIndex] || {}).text || '') : '';
        // 选了收藏夹之后，范围**由用户决定**，面板上两个选项写得明明白白：
        //   · 「只查这个收藏夹里的」  → folderStrict：名单严格等于这个夹
        //   · 「这个收藏夹 ＋ 聊过的全部」→ 夹当作收藏那一半，再并上聊过的
        // 🔴 v1.49 的毛病是**没得选**：夹只筛得动「已关注」那一半，而默认范围里
        //    「聊过的」那一半不带筛选，两边一合并夹就等于没选 —— clover 实测：
        //    夹里 20 个点完之后，脚本接着把她其余的收藏也点了一遍。
        // 🔴 v1.50 我矫枉过正，改成「选了夹就强制只查夹」，结果把 💛 废了：
        //    夹里的角色全都是收藏过的，「聊过了但还没收藏」永远是 0。
        //    所以现在两种都留着，靠**选项文案**让人看得懂自己选了什么。
        const folderStrict = !!folderId && cs !== 'merged';
        const scopeLabel = folderId
          ? (folderStrict ? `只查收藏夹「${folderLabel}」里的角色`
                          : `收藏夹「${folderLabel}」 ＋ 聊过的全部（合并去重）`)
          : cs === 'merged' ? '收藏的 ＋ 聊过的（合并去重）'
          : cs === 'followed' ? '只查收藏的' : '只查聊过的';
        const notes = [];
        let truncatedAny = false;
        let folderShort = '';       // 「夹说有几个、实际给回几个」的那段话，判空时还要用
        let folderSaid = 0;
        const byId = new Map();

        if (folderStrict || cs === 'merged' || cs === 'followed') {
          let rows;
          if (folderId) {
            // 收藏夹走的是另一个接口（query_session 不认夹），见 getFolderCharacters
            report(`读取收藏夹「${folderLabel}」里的角色…`);
            const fc = await getFolderCharacters(folderId);
            rows = fc.list;
            report(folderStrict
              ? `  收藏夹里：${rows.length} 个 —— 这一轮只查这些。`
              : `  收藏夹里：${rows.length} 个 —— 待会儿还会并上你聊过的全部角色。`);
            if (fc.missing > 0) {
              // 「说有 6 个、给回 0 个」—— 差额是这个夹里已经没了的角色，必须当场喊
              folderShort = folderShortfallNote(fc.name || folderLabel, fc.said, rows.length);
              folderSaid = fc.said;
              report('🔴 ' + folderShort);
              notes.push(folderShort);
            }
            notes.push(folderStrict
              ? `这一轮**只查了收藏夹「${folderLabel}」里的 ${rows.length} 个角色**，`
                + '你其余的收藏、以及聊过但不在这个夹里的角色，都不在这份报告里。'
                + '（想顺带找出「聊过了但还没收藏」的，把「体检哪些角色」换成'
                + '「这个收藏夹 ＋ 聊过的全部」。）'
              : `这一轮查的是**收藏夹「${folderLabel}」里的 ${rows.length} 个 ＋ 你聊过的全部角色**。`
                + '你在别的夹里、或者没归夹的收藏，不在这份名单里 —— '
                + '但「有没有收藏过」这件事是按你的**全部收藏**判的，不会只看这一个夹。');
          } else {
            report('读取已关注角色列表…');
            rows = await getCharacterList(true);
            if (listTruncated) truncatedAny = true;
            report(`  已关注：${rows.length} 个`);
          }
          for (const c of rows) {
            if (c.characterId) byId.set(c.characterId, Object.assign({}, c, { followed: true, chatted: false }));
          }
        }
        // 🔴 「这个夹 ＋ 聊过的全部」这种组合下，名单里会混进只在「聊过的」列表里的角色。
        //    它们到底收藏过没有，**不能只看这一个夹** —— 用户在别的夹里、或者没归夹的
        //    收藏也是收藏。只看这个夹的话，那些人会被当成"没收藏"塞进 💛，是谎报。
        //    所以这里额外读一遍完整的「已关注」列表，只用来定收藏状态。
        let followedIds = null;
        if (folderId && !folderStrict) {
          report('读取完整的已关注列表（只用来判断「有没有收藏过」）…');
          const af = await getCharacterList(true);
          followedIds = new Set(af.map((c) => c.characterId).filter(Boolean));
          report(`  你一共收藏了 ${followedIds.size} 个角色。`);
        }

        // 选了夹、且只查这个夹时，也读一遍「聊过的」，但**只补字段，绝不加人**：
        // 收藏夹接口不给 lastInteracted，而这份列表给 —— 补上了报告里才有「最后互动」。
        if (folderStrict) {
          report('读取聊过的角色列表（只用来补「最后互动」，不会加人）…');
          const g3 = await getCharacterList(false);
          let 补到 = 0;
          for (const c of g3) {
            const cur = c.characterId && byId.get(c.characterId);
            if (!cur) continue;                       // 🔑 不在夹里的一律不收
            cur.chatted = true;
            if (!cur.lastSessionId && c.lastSessionId) cur.lastSessionId = c.lastSessionId;
            if (!cur.lastInteracted && c.lastInteracted) cur.lastInteracted = c.lastInteracted;
            补到 += 1;
          }
          report(`  其中 ${补到} 个在「聊过的」列表里，已补上最后互动时间。`);
        } else if (cs === 'merged' || cs === 'chatted') {
          report('读取聊过的角色列表…');
          const g2 = await getCharacterList(false);
          if (listTruncated) truncatedAny = true;
          for (const c of g2) {
            if (!c.characterId) continue;
            const cur = byId.get(c.characterId);
            if (cur) {
              // 两份列表里都有 ＝ 收藏了、也聊过。
              // ⚠️ 「已关注」那一半可能没带 lastSessionId（关注了没聊过就没有），
              //    而「聊过的」那一半一定有 —— 缺什么补什么，别整条覆盖掉。
              cur.chatted = true;
              if (!cur.lastSessionId && c.lastSessionId) cur.lastSessionId = c.lastSessionId;
              if (!cur.lastInteracted && c.lastInteracted) cur.lastInteracted = c.lastInteracted;
            } else {
              // followedIds 有值时以它为准（「夹 ＋ 聊过的」那种组合），否则沿用原来的判断
              const isFollowed = followedIds ? followedIds.has(c.characterId) : false;
              byId.set(c.characterId, Object.assign({}, c, { followed: isFollowed, chatted: true }));
            }
          }
          report(`  聊过的：${g2.length} 个`);
        }

        const chars = Array.from(byId.values());
        if (!chars.length) {
          // 🔴 「夹里一个都取不回来」和「夹是空的」是两回事，说法必须分开：
          //    前者是**这些角色已经没了**（mufy 连名字都不给），后者只是你还没往里放东西。
          //    笼统一句「一个角色都没有」会把前者说成后者 —— 而前者恰恰是最要紧的答案。
          if (folderShort) {
            report('🔴 ' + folderShort);
            throw new Error(`收藏夹「${folderLabel}」里的角色**一个都取不回来**：`
              + `mufy 说有 ${folderSaid} 个，实际给回 0 个 —— 它们已经下架或被作者设为私密了。`
              + `上面那段红字写了这是怎么回事、以及怎么把聊天记录救回来。`);
          }
          throw new Error(folderId
            ? `收藏夹「${folderLabel}」是空的（夹里一个角色都没有）。`
            : '这个范围里一个角色都没有。');
        }
        if (truncatedAny) {
          const w = `角色多到撞上了脚本的分页上限（${LIST_MAX_PAGES} 页 × ${LIST_PAGE_SIZE}`
            + ` ＝ ${LIST_MAX_PAGES * LIST_PAGE_SIZE} 个），后面的角色这次没读到，不在这份报告里。`;
          report('🔴 ' + w);
          report('   这是脚本自己的防失控上限，不是 mufy 的限制。请把这件事报给我们，我们把上限调高。');
          notes.push(w);
        }
        report(`去重后 ${chars.length} 个角色。每个角色 1～3 个请求，全程只读。`);

        let startAt = Math.max(1, parseInt($('mufyx-start').value, 10) || 1);
        if (startAt > chars.length) {
          throw new Error(`「从第 ${startAt} 个开始」超出范围：这次一共只有 ${chars.length} 个角色。`);
        }
        if (startAt > 1) {
          report(`共 ${chars.length} 个，从第 ${startAt} 个开始 → 本次体检 ${chars.length - startAt + 1} 个。`);
          report('   （顺序按「最近聊过」排，中途去聊天会让编号变化。）');
          notes.push(`这次是从第 ${startAt} 个开始体检的，前面 ${startAt - 1} 个不在这份报告里。`);
        }
        const willDo = chars.length - startAt + 1;
        if (willDo > 50 && !confirm(`要体检 ${willDo} 个角色，会跑一会儿（只查状态，不导出内容）。继续吗？`)) {
          throw new Error('已取消。');
        }

        // 🔴 报告要出，哪怕中途停了 —— 跑了半天的结果不能跟着一个错误一起没。
        //    （掉登录会从 checkAll 里抛上来，那时候 rows 里已经攒着几百条了。）
        const rows = [];
        let broke = null;
        try {
          await checkAll(chars, report, startAt, rows);
        } catch (e) {
          broke = e;
          report('❌ 体检中断：' + e.message);
          report('   已经查到的这些照样出报告，不会白跑。');
        }
        if (!rows.length) throw (broke || new Error('一个角色都没查成。'));

        const stoppedAt = startAt - 1 + rows.length;
        if (stoppedAt < chars.length) {
          const w = `只体检到第 ${stoppedAt} 个（共 ${chars.length} 个）——`
            + `下次把「从第几个角色开始」填 ${stoppedAt + 1} 接着跑，前面的不用重来。`;
          report('⏸ ' + w);
          notes.push(w);
        }

        // 这三条和这一轮跑得怎么样无关，但少了任何一条，名单都会被读错
        notes.push('**被作者设为私密的角色不在这份报告里。** mufy 会把它从你的「已关注」和「聊过的」'
          + '两份列表里一起摘掉，而体检能枚举的只有这两份列表，所以它压根不会出现。\n'
          + '  想找回它们：浏览器按 Ctrl+H 打开历史记录、搜 roleId，把聊天页地址整条粘进脚本范围里的'
          + '「救回卡已消失的角色」。⏳ 历史一般只留 90 天，要救趁早。');
        notes.push('**「一条记录都不剩了」不一定等于真的没了。** 没有会员时，过期的历史存档在 mufy 那边'
          + '就看不到、接口也不返回 —— 脚本拿不到，这里就会显示成空的。续上会员再体检一次，'
          + '数字可能会变回来。');
        notes.push('体检全程只读：没有改动、删除、取关任何东西。');

        // 只查聊过的时候没读「已关注」列表 —— 收藏状态是不知道的，别让报告去猜。
        // 其余情况都知道：只查夹时名单全部来自夹（必然收藏过）；
        // 「夹 ＋ 聊过的」时上面额外读了完整的已关注列表。
        const followKnown = folderStrict || cs !== 'chatted';
        const text = buildCheckReport(rows, { scopeLabel, folderLabel, notes, followKnown });
        const ts3 = stamp();
        download(`mufy_体检_${ts3}.txt`, text);
        if (opts.json) {
          download(`mufy_体检_${ts3}.json`, JSON.stringify({
            version: VERSION,
            exportTime: new Date().toISOString(),
            scope: cs,
            scopeLabel,
            followKnown,
            folder: folderLabel || '全部',
            notes,
            rows,
          }, null, 2));
        }

        // 结尾把账再算一遍：日志会被几百行冲走，但结尾这几行是她最后看到的
        report('');
        for (const [key, icon, label] of CHECK_BUCKETS) {
          const cnt = rows.filter((r) => bucketOf(r) === key).length;
          if (cnt) report(`${icon} ${label}：${cnt}`);
        }
        if (followKnown) {
          const 来得及 = rows.filter((r) => bucketOf(r) === 'ok' && !r.followed);
          if (来得及.length) report(`💛 有 ${来得及.length} 个「聊过了但还没收藏」——卡和记录都还在，报告里列了名单。`);
          const tgt = rows.filter((r) => bucketOf(r) === 'empty' && !r.followed);
          if (tgt.length) report(`🎯 其中「未收藏 ＋ 一条记录都不剩」的有 ${tgt.length} 个，已经晚了。`);
        } else {
          report('（这次没读「已关注」列表，所以判断不了哪些没收藏。想看就换成「收藏的 ＋ 聊过的」。）');
        }
        report('⚠️ 被作者设为私密的角色查不到（mufy 把它从列表里摘掉了）——报告开头写了怎么救。');
        reportFinish(report);
        return;
      }

      let ids = []; // [{ id, live }]
      if (scope === 'current' || scope === 'live') {
        const rid = qs('roleId');
        if (!rid) throw new Error('当前页面地址里没有 roleId，请在某个角色的聊天页里用，或改用「手动填角色 ID」。');
        ids = [{ id: rid, live: null }];
      } else if (scope === 'manual') {
        const v = $('mufyx-id').value.trim();
        if (!v) throw new Error('请填角色 ID。');
        ids = [{ id: v, live: null }];
      } else {
        const followedOnly = scope === 'followed';
        // 收藏夹只筛「已关注」那一半：「聊过的角色」不挂在收藏夹底下，选了也不起作用，
        // 所以这里干脆不读它 —— 免得面板上选着一个夹、导出来的却是全部。
        const fsel = $('mufyx-folder');
        const exFolderId = followedOnly ? fsel.value : '';
        const exFolderName = exFolderId ? ((fsel.options[fsel.selectedIndex] || {}).text || '') : '';
        report(followedOnly
          ? (exFolderId ? `读取收藏夹「${exFolderName}」里的角色…` : '读取已关注角色列表…')
          : '读取聊过的角色列表…');
        let chars;
        if (followedOnly && exFolderId) {
          // 收藏夹走的是另一个接口（query_session 不认夹），见 getFolderCharacters
          const fc = await getFolderCharacters(exFolderId);
          chars = fc.list;
          listTruncated = false;
          if (fc.missing > 0) {
            report('🔴 ' + folderShortfallNote(fc.name || exFolderName, fc.said, chars.length));
            report('   这几个不在这次导出的名单里 —— 名字都拿不到，够不着。');
          }
        } else {
          chars = await getCharacterList(followedOnly);
        }
        // 撞到分页上限必须当场喊 —— 少拿了却不说，等于骗人
        if (listTruncated) {
          report(`🔴 角色多到超过了脚本的分页上限（${LIST_MAX_PAGES} 页 × ${LIST_PAGE_SIZE} ＝ `
            + `${LIST_MAX_PAGES * LIST_PAGE_SIZE} 个），**后面的角色这次没读到**。`);
          report('   这是脚本自己的防失控上限，不是 mufy 的限制。请把这件事报给我们，我们把上限调高。');
        }

        // 从没聊过的没有存档，跳掉；但要说清楚跳了多少，不做静默截断
        // 「连没聊过的也导」：从没聊过的角色没有任何对话记录（lastSessionId 是空的、
        // lastInteracted 是 0001-01-01 的零值），但**开场白还挂在卡上**——
        // 她说过「开场白也是回忆」，而作者一旦删卡或设为私密，开场白也跟着没了。
        // ⚠️ 默认仍然跳过：多数人只想要聊天记录，几十上百个空包是噪音。
        const includeNever = followedOnly && $('mufyx-nochat').checked;
        const usable = includeNever ? chars : chars.filter(hasChatted);
        const never = chars.length - chars.filter(hasChatted).length;
        if (never && includeNever) {
          report(`${chars.length} 个里有 ${never} 个从没聊过 —— 按你的勾选，这些也导（里面只有开场白）。`);
        } else if (never) {
          report(`${chars.length} 个里有 ${never} 个从没聊过（无存档），跳过。`);
          report('   想把它们的开场白也留下来，勾上「连没聊过的也导」再跑一次。');
        }

        // 先数一遍撞名的，在文件名里补 characterId 前六位。
        // 🔴 **必须按「最终文件名」数，不能按原始角色名数**：
        //    safeName 会把 / : * ? " < > | 换成 _、把连续空白压成一个、再截到 60 字，
        //    两个不同的角色名完全可能被规整成同一个文件名（「夜色/温柔」和「夜色:温柔」）。
        //    按原名数会认为它们不重复 → 两个包同名 → 浏览器把后到的存成「xxx (1)」，
        //    谁拿到正名取决于下载先后 → 用户看到的就是「文件名是 A 卡、点进去是 B 卡」。
        //    （真有用户这么报过。和面具那次「层级降级判错字符串」是同一类错。）
        const counts = new Map();
        for (const c of usable) { const k = safeName(c.name); counts.set(k, (counts.get(k) || 0) + 1); }
        opts.dupNames = new Set([...counts].filter(([, n]) => n > 1).map(([nm]) => nm));
        if (opts.dupNames.size) report(`有 ${opts.dupNames.size} 个重名角色，文件名会补角色 ID 区分。`);

        // name 带上，失败清单里才报得出人名，不然只剩一串 UUID
        // interacted 带上：万一这个角色一条对话都取不到，产物里要能说出
        // 「你最后一次跟它互动是哪天」——那是区分「没聊过」和「记录没了」的唯一凭据
        ids = usable.filter((c) => c.characterId)
          .map((c) => ({ id: c.characterId, live: c.lastSessionId, name: c.name, interacted: c.lastInteracted }));
        if (!ids.length) {
          // 收藏夹整夹取不回来时，别只说「没有可导出的角色」—— 原因上面已经知道了
          if (followedOnly && exFolderId) {
            throw new Error(`收藏夹「${exFolderName}」里没有可导出的角色。`
              + `如果上面报了「说有 N 个、实际只给回 M 个」，那就是这些角色已经下架或被设为私密 ——`
              + `连名字都拿不到，只能走范围里的「救回卡已消失的角色」。`);
          }
          throw new Error('没有可导出的角色。');
        }
        const unit = shape === 'epub' ? '一本电子书' : shape === 'one' ? '一份 Markdown'
          : shape === 'tavern' ? '一包酒馆对话' : '一个压缩包';
        if (!confirm(`要导出 ${ids.length} 个角色，每个角色${unit}，会跑很久。继续吗？`)) {
          throw new Error('已取消。');
        }
      }

      const ts = stamp();

      // 「从第 N 个开始」：手机上导几百个角色，中途被系统回收是常事，
      // 不该逼人从头再来一遍。编号就是下面日志里打的那个序号。
      const totalIds = ids.length;
      let startAt = 1;
      if (scope === 'chatted' || scope === 'followed') {
        startAt = Math.max(1, parseInt($('mufyx-start').value, 10) || 1);
        if (startAt > totalIds) {
          throw new Error(`「从第 ${startAt} 个开始」超出范围：这次一共只有 ${totalIds} 个角色。`);
        }
        if (startAt > 1) {
          ids = ids.slice(startAt - 1);
          report(`共 ${totalIds} 个，从第 ${startAt} 个开始 → 本次要导 ${ids.length} 个。`);
          report('   （顺序按「最近聊过」排，中途去聊天会让编号变化。）');
        }
      }

      // 单个角色失败不许拖垮整批：几百个角色跑到第 180 个才炸，前面 179 个不能白跑。
      // 但登录态断了是例外 —— 那不是"这个角色的问题"，继续跑只会刷几百条同样的错。
      opts.usedStems = new Set(); // 运行期文件名占用表，防两个角色写出同名文件
      const failed = [];
      let okCount = 0;
      let emptyCount = 0;
      let seq = startAt - 1; // 打给人看的序号，和「从第 N 个开始」是同一套编号

      for (const t of ids) {
        seq += 1;
        try {
          if (opts.chunk) {
            // 分批：每批只抓这一批的对话，打包完就放掉再抓下一批。
            // 关键是「抓」也要分批 —— 只切 ZIP 的话，全部对话还是会先整个进内存。
            let from = 0, total = null, done = 0, msgs = 0, name = t.name || t.id;
            let lastPack = null;   // 一段都没导成时，可能还剩个开场白要留（见下面）
            for (;;) {
              const pack = await collectCharacter(t.id, opts, report, opts.chunk, t.live, from, t.interacted, t.name);
              name = pack.name;
              lastPack = pack;
              if (total === null) total = pack.totalSessions;
              if (pack.sessions.length) {
                // 用槽位范围而不是 pack.sessions.length：空段会被过滤掉，
                // 拿留下来的条数当上界会让下一批的编号对不上（出现过 1-19 接 21-40）。
                // from/to 是「槽位范围」，只用来给文件名贴标签；
                // seqBase 是「已经导出了多少段」，用来给段号连续编号 ——
                // 空段会被过滤掉，用槽位当段号会错位，跟不分批时也对不上。
                // v1.54：一批就装完（总段数 ≤ 每包段数）时不贴「第1-1段」标签 ——
                //    那个标签会让人以为后面还有包。产物和不分包时一模一样（seqBase 本来就是 0）。
                if (total > opts.chunk) {
                  pack.batch = { from: from + 1, to: Math.min(from + opts.chunk, total), total, seqBase: done };
                }
                await emit(pack, opts, ts, report);
                done += pack.sessions.length;
                msgs += pack.sessions.reduce((n, s) => n + s.messageCount, 0);
              }
              from += opts.chunk;
              if (from >= total) break;
            }
            if (!done) {
              // 分批这条路同理：没有一段对话，但开场白还在的话，照样给她留一份。
              // 这里的 pack 没有 batch 标签，出来就是个普通的包，不带「第几到第几段」。
              if (lastPack && (lastPack.greeting || '').trim() && await emit(lastPack, opts, ts, report)) {
                report(`✅ [${seq}/${totalIds}] 【${name}】${emptyWhy(lastPack)}`);
                okCount += 1;
              } else {
                report(`【${name}】没有可导出的对话，跳过。`);
                emptyCount += 1;
              }
            }
            else {
              const nb = Math.ceil(total / opts.chunk);
              report(`✅ [${seq}/${totalIds}] 【${name}】已导出 ${done} 段对话 / ${msgs} 条消息` +
                (nb > 1 ? `（分 ${nb} 批）` : '（一共就这些段，一个包装完了）'));
              okCount += 1;
            }
          } else {
          const pack = await collectCharacter(t.id, opts, report, null, t.live, 0, t.interacted, t.name);
          // 🔴 一段对话都没有，不代表没东西可留：**角色卡自带的开场白也是记录**
          //    （实测有角色的开场白 2900 字，是完整的一幕场景）。
          //    以前这里只看 sessions.length 就跳过，把这类角色整个丢掉了 ——
          //    而更早的版本是会出包的，等于我们把它悄悄弄丢了一次。
          //    ⚠️ 别改成「有开场白就一定出包」：酒馆那条路故意不放开场白
          //    （首条来自卡自己的 first_mes，塞进去会重复），所以那种输出下
          //    只有开场白＝真的没东西可导，emit 里自己会说明并跳过。
          if (!pack.sessions.length && !(pack.greeting || '').trim()) {
            report(`【${pack.name}】没有可导出的对话，跳过。`);
            emptyCount += 1;
          } else {
            // 🔴 成没成要问 emit，别自己假定。酒馆那条路对「只有开场白」的角色
            //    什么都不产出，这里如果照旧报成功就是谎报（本项目栽过三次的那类错）。
            const made = await emit(pack, opts, ts, report);
            const msgs = pack.sessions.reduce((n, s) => n + s.messageCount, 0);
            if (!made) {
              emptyCount += 1;                       // emit 自己已经说明了原因
            } else if (!pack.sessions.length) {
              report(`✅ [${seq}/${totalIds}] 【${pack.name}】${emptyWhy(pack)}`);
              okCount += 1;
            } else {
              report(`✅ [${seq}/${totalIds}] 【${pack.name}】已导出 ${pack.sessions.length} 段对话 / ${msgs} 条消息`);
              okCount += 1;
            }
          }
          }
        } catch (e) {
          if (/续不上登录态/.test(e.message)) throw e; // 掉登录，整批停下来才对
          failed.push({ id: t.id, name: t.name || t.id, msg: e.message });
          report(`❌ [${seq}/${totalIds}] 【${t.name || t.id}】失败：${e.message}`);
          // 「Invalid string length」不是网络问题，是这个角色大到超过了 JS 单个字符串的上限。
          // 甩一句英文报错没用，直接告诉她怎么办。
          if (/单独这一段/.test(e.message)) {
            // 上面已经把话说全了，这里再补一句会更乱
          } else if (/Invalid string length|string length|RangeError/i.test(e.message)) {
            report('   ↳ 这个角色太大了（超过 JS 单个字符串的上限），不是网络问题。');
            report('     把面板上「每包最多多少段对话」填 20 再导一次，通常就过了；');
            report('     还不行就填 10，或者先取消勾选「附带 JSON 完整备份」。');
            report('     ⚠️ 如果填到 1 还是不行，那就不是「段多」而是**某一段自己太大**——');
            report('     分包对那种没有用，见 README「一段太大导不出来」那节。');
          } else if (/out of memory|Array buffer allocation|allocation failed/i.test(e.message)) {
            report('   ↳ 内存不够。同样：把「每包最多多少段对话」填 20 再试。');
          }
          report('   已跳过，继续下一个。');
        } finally {
          // 🔴 放在 finally：这个角色导到一半出错，也得把「当前聊天」切回去。
          //    每个角色导完就切，别攒到最后 —— 标签页中途被杀的话，最多只影响一个角色。
          try { await restoreCurrent(t.id, opts, report); } catch (e) { /* restoreCurrent 自己会报 */ }
        }
        await sleep(400);
      }

      // 不完整必须在结尾再喊一次 —— 中间那行 ⚠️ 早被后面几百行冲走了
      if (opts.incompleteCount) {
        report(`🔴 有 ${opts.incompleteCount} 段没导完整，分别是：`);
        for (const it of opts.incompleteList || []) {
          report(`   · 【${it.name}】${it.when ? it.when + ' 那段' : ''}　${it.reason}`);
        }
        report('   （对应文件的开头也有同样的红字，不用一个个点开找。）');
        // 只有真的是抓取失败才值得重跑；「接口说 N 条只给 M 条」已查实是 mufy 丢了数据，
        // 让人重跑一遍只是白等（收尾话必须由这一轮真发生的事推出来）。
        if ((opts.incompleteList || []).some((it) => /取失败|页数超过/.test(it.reason || ''))) {
          report('   其中「取失败」的那几段多半是网络抖动，单独重导一次通常就好了。');
        }
      }

      if (opts.loadedCount) {
        report(`🔓 有 ${opts.loadedCount} 段存档的原会话已被 mufy 清空，都已自动「载入」还原成全文导出。`);
      }

      // 只拿到存档摘要的那几段（1KB 的小文件），和上面的「没导完整」不是一回事：
      // 那边是抓了一半，这边是接口一条都不给。救法也完全不同，所以分开报。
      if (opts.stubCount) {
        report(`🔴 有 ${opts.stubCount} 段只拿到了存档摘要（文件里只剩一问一答，比真实对话短得多）：`);
        for (const it of opts.stubList || []) {
          report(`   · 【${it.name}】${it.when ? it.when + ' 那段' : ''}${it.remark ? '「' + it.remark + '」' : ''}`);
        }
        if (opts.autoLoad) {
          report('   这几段自动载入也没救回来（上面日志里有具体原因）。可以在 mufy 里手动「载入」试试，');
          report('   然后重新导出这个角色。');
        } else {
          report('   救法：勾上面板里的「自动载入还原全文」，重新导出这个角色就行。');
        }
        report('   （对应文件的开头和 00_目录.md 里也写了同样的话。）');
      }

      // 同一份记录被导两遍的，合并了要说一声 —— 不然用户会以为少了几段。
      if (opts.dupList && opts.dupList.length) {
        report(`🔁 有 ${opts.dupList.length} 段和别的段内容完全相同，已合并，没有重复出文件：`);
        for (const it of opts.dupList) {
          report(`   · 【${it.name}】「${it.dropped}」＝「${it.kept}」`);
        }
        report('   通常是你在 mufy 里载入过某个存档，它同时又成了「最后一次聊天」，');
        report('   一份记录走了两条路。合并只去掉重复的那一份，内容一个字没少。');
      }

      // 结尾的账要算清楚：成功几个、空的几个、失败几个，失败的是谁
      const tally = `成功 ${okCount} 个` + (emptyCount ? `，无对话跳过 ${emptyCount} 个` : '') +
        (failed.length ? `，失败 ${failed.length} 个` : '');
      if (failed.length) {
        report(`🔴 ${tally}。失败的是：`);
        for (const f of failed) report(`   · ${f.name}　${f.id}`);
        report('   可以用「手动填角色 ID」把这几个单独补一遍。');
      } else {
        report(tally + '。');
      }
      if (seq < totalIds) {
        report(`⏸ 只跑到第 ${seq} 个（共 ${totalIds} 个）。下次把「从第几个角色开始」填 ${seq + 1}。`);
      }
      reportFinish(report);
    } catch (e) {
      report('❌ ' + e.message);
    } finally {
      // 兜底：走到这儿还有没切回的（比如登录态断了整批停下），能切的都切回去
      for (const cid of [...opts._moved.keys()]) {
        try { await restoreCurrent(cid, opts, report); } catch (e) { /* 自己会报 */ }
      }
      goBtn.disabled = false;
      document.removeEventListener('visibilitychange', onVisibleReacquire);
      releaseWakeLock();
    }
  }

  btn.onclick = open;
  window.__mufyExporter = {
    open, collectCharacter, toMarkdown, toMarkdownOne, emit,
    getArchives, getDialogs, getCharacterList, hasChatted,
    loadArchive, restoreCurrent,           // 自动载入那条路（v1.53）
    run,                                   // 整条导出流程：拆开导那条路藏在里面，拿假面板才测得到
    // 体检那条路：buildCheckReport 是纯函数（rows 进、文本出），
    // 拿假 rows 就能在控制台直接验分组和结论，不用真去跑几百个角色。
    getFolders, getFolderCharacters, folderShortfallNote,
    checkOne, checkAll, buildCheckReport, bucketOf, CHECK_BUCKETS,
    getMasks, maskToMarkdown, emitMasks, maskTitle,
    getMyCards, cardToMarkdown, emitCards, cardRoles, cardAdversity, fetchCardImages,
    ensureToken, refreshToken, api, makeZip,
    parseRescueInput, collectBySessions,   // 救援那条路，挂出来才验得了
    streamSessionParts, partToMarkdown, guessRunawayStart,   // 拆开导那条路
    downloadBlob, renderRecent, recentFiles, setLogSink: (f) => { logSink = f; },
    contentToText, tidy, sessionToTavern,
    // 下面这几个是给自测用的：EPUB 那条路是纯函数（pack 进、书出），
    // 挂出来就能拿真实存档在浏览器/Node 里直接验，不用真的连账号。
    buildEpub, drawCover, stripTags, dropMachinery, chapterTitleEpub, uuid5,
  };
  open();
})();
