/*
 * 遊戲大廳線上版：核心邏輯（純函式，不碰畫面、不碰資料庫）
 * 瀏覽器以 <script> 載入成 window.ArcadeCore；Node 可 require 來跑測試。
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.ArcadeCore = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  // 這些上限和 firestore.rules 裡的數字是一對，改一邊要記得改另一邊
  var LIMITS = {
    fileBytes: 5 * 1024 * 1024,   // 單一遊戲檔最大 5 MB
    chunkBytes: 900000,           // 資料庫單一文件上限約 1 MB，所以切成每塊 900 KB
    maxChunks: 6,
    title: 60, desc: 200, name: 20, nick: 20, file: 120,
    slots: 3,                     // 每位學生最多交 3 個作品
    hosts: 40,                    // 一個作品最多可以連到幾個外部網站
    saveBytes: 300000             // 每個遊戲的存檔最多保留 300 KB
  };

  /** 編號補零成三碼，例如 7 → "007" */
  function padId(n) {
    var s = String(n);
    while (s.length < 3) s = '0' + s;
    return s;
  }

  // ───────── 從檔案內容取預設值 ─────────

  function decodeEntities(s) {
    return s.replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>')
      .replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&nbsp;/g, ' ');
  }

  // 名稱和簡介只在檔案開頭找，而且每一段都有長度上限。
  // 不設上限的話，故意做出來的檔案（幾十萬個沒有結尾的 <title）會讓比對跑上好幾分鐘，把選檔案的那一頁卡死。
  var HEAD_SCAN = 262144;

  /** 從 <title> 取遊戲名稱當預設值 */
  function extractTitle(html) {
    var m = /<title[^>]{0,200}>([\s\S]{0,400}?)<\/title>/i.exec(html.slice(0, HEAD_SCAN));
    if (!m) return '';
    return decodeEntities(m[1]).replace(/\s+/g, ' ').trim();
  }

  /** 從 meta description 取簡介當預設值 */
  function extractDescription(html) {
    var m = /<meta\s[^>]{0,300}?name=["']description["'][^>]{0,1000}>/i.exec(html.slice(0, HEAD_SCAN));
    if (!m) return '';
    var c = /content=["']([^"']{0,1000})["']/i.exec(m[0]);
    return c ? decodeEntities(c[1]).replace(/\s+/g, ' ').trim() : '';
  }

  /** 把檔案位元組轉成文字。絕大多數是 UTF-8；不是的話當成 Big5 再試一次，避免舊檔案變亂碼 */
  function decodeHtml(u8) {
    try {
      return new TextDecoder('utf-8', { fatal: true }).decode(u8);
    } catch (e) {
      try { return new TextDecoder('big5').decode(u8); } catch (e2) { return new TextDecoder('utf-8').decode(u8); }
    }
  }

  // ───────── 作品檢查 ─────────
  //
  // 學生交來的檔案不能信任。真正擋得住惡意行為的是三層強制限制（不靠猜，瀏覽器直接擋）：
  //   1. 隔離區：作品讀不到這個網站的任何資料，也開不了新視窗、下載不了檔案
  //   2. 連線白名單：只能連到「檔案裡明文寫出來、老師審核時看得到」的網站
  //   3. 外層頁面不准作品把畫面換成別的網頁
  // 這一段的規則式檢查是在那之上，把看得出來的問題在交件和審核時就擋下來。

  // 這些只是文件內的命名空間或說明連結，不是真的會連線
  var HOST_IGNORE = /^(www\.w3\.org|react\.dev|reactjs\.org|tailwindcss\.com|github\.com|fb\.me|mui\.com|developer\.mozilla\.org)$/;
  var HOST_OK = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,24}$/;

  // 常見的程式庫與字型來源。這些網站只會把檔案送回來，作品沒辦法拿它們來收資料，所以不用老師逐一確認。
  // 要注意的是：其中幾個（cdn.jsdelivr.net、unpkg.com、esm.sh、cdn.skypack.dev、ga.jspm.io）任何人都能把程式放上去，
  // 而且放上去的人之後可以換內容。也就是說，作品從這裡載入的程式，核准之後仍然可能變得和審核時不一樣。
  // 換過的程式一樣關在隔離區裡、一樣只能連到審核時列出的網站，能做的事沒有變多；但「畫面上顯示什麼」是可以變的。
  var HOST_KNOWN = ['ajax.googleapis.com', 'aistudiocdn.com', 'cdn.jsdelivr.net', 'cdn.skypack.dev', 'cdn.tailwindcss.com',
    'cdnjs.cloudflare.com', 'code.jquery.com', 'esm.sh', 'fonts.googleapis.com', 'fonts.gstatic.com', 'ga.jspm.io', 'unpkg.com'];

  /** 檔案裡明文寫到的外部網站（完整網址、JSON 裡跳脫過的網址、省略 https: 的寫法都算） */
  function findHosts(html) {
    var seen = {}, m;
    var res = [
      /(?:https?|wss?):(?:\\?\/){2}([a-z0-9.-]{4,253})/gi,
      /["'`]\/\/([a-z0-9.-]{4,253})(?=[\/"'`?#])/gi,
      /url\(\s*["']?\/\/([a-z0-9.-]{4,253})/gi
    ];
    for (var i = 0; i < res.length; i++) {
      while ((m = res[i].exec(html))) {
        var h = m[1].toLowerCase().replace(/[.-]+$/, '');
        if (h.length <= 253 && HOST_OK.test(h) && !HOST_IGNORE.test(h)) seen[h] = true;
      }
    }
    return Object.keys(seen).sort();
  }

  /**
   * 作品的連線限制（放在作品文件最前面，瀏覽器會強制執行）。
   * 程式和樣式可以寫在檔案裡，圖片、聲音、字型可以用內嵌的資料；
   * 要連到外面，只能連 hosts 裡的網站。表單不能送出去，也不能再嵌別的網頁。
   */
  function gamePolicy(hosts) {
    var web = hosts.map(function (h) { return 'https://' + h; }).join(' ');
    var ws = hosts.map(function (h) { return 'wss://' + h; }).join(' ');
    var add = function (base, extra) { return extra ? base + ' ' + extra : base; };
    return [
      "default-src 'none'",
      add("script-src 'unsafe-inline' 'unsafe-eval' blob: data:", web),
      add("style-src 'unsafe-inline'", web),
      add('img-src data: blob:', web),
      add('media-src data: blob:', web),
      add('font-src data:', web),
      add('connect-src data: blob:', add(web, ws)),
      'worker-src blob: data:',
      "frame-src 'none'", "object-src 'none'", "form-action 'none'", "base-uri 'none'"
    ].join('; ');
  }

  // 明確的樣式才列進來：看得到就是有，不靠猜。每一條都要有「為什麼不行」可以直接告訴學生。
  var has = function (re) { return function (s) { return re.test(s); }; };
  var BLOCK_RULES = [
    { code: 'key', text: '檔案裡有 API 金鑰或密鑰。放上公開網站後任何人都能拿去用，請先從程式裡拿掉（需要金鑰才能動的功能，在這裡不能用）。',
      test: function (s) {
        if (/(^|[^A-Za-z0-9+\/_-])AIza[0-9A-Za-z_-]{35}(?![A-Za-z0-9+\/_=-])/.test(s)) return true;
        if (/-----BEGIN (?:RSA |EC |DSA |OPENSSH )?PRIVATE KEY-----/.test(s)) return true;
        if (/(^|[^A-Za-z0-9])(?:gh[pousr]_[A-Za-z0-9]{36,}|AKIA[0-9A-Z]{16}(?![A-Za-z0-9])|xox[baprs]-[A-Za-z0-9-]{20,})/.test(s)) return true;
        // sk- 開頭的金鑰：後面要夠長，而且大小寫和數字都有，才不會把一般的樣式名稱當成金鑰
        var re = /(?:^|[^A-Za-z0-9_-])(sk-[A-Za-z0-9_-]{32,})/g, m;
        while ((m = re.exec(s))) {
          if (/[0-9]/.test(m[1]) && /[A-Z]/.test(m[1]) && /[a-z]/.test(m[1].slice(3))) return true;
        }
        return false;
      } },
    { code: 'password', text: '檔案裡有密碼輸入欄。遊戲不應該要玩家輸入密碼。',
      test: function (s) {
        return /(^|[^\[\w-])type\s*[=:]\s*(?:\\?["'`])?password\b/i.test(s) || /["']type["']\s*,\s*["']password["']/i.test(s);
      } },
    { code: 'top', text: '程式想把整個頁面帶到別的網址（top.location 或 parent.location）。',
      test: has(/(^|[^\w$.])(?:(?:window|self|globalThis)\s*\.\s*)?(?:top|parent)\s*\.\s*location\s*(?:=(?!=)|\.\s*(?:href\s*=(?!=)|replace\s*\(|assign\s*\())/) },
    { code: 'webrtc', text: '程式用了 WebRTC 連線（RTCPeerConnection）。這是繞過連線限制的管道，這裡不提供。',
      test: has(/\b(?:webkit|moz)?RTCPeerConnection\b|\bRTCDataChannel\b/) },
    // 只找屬性名稱本身。這個名稱在網頁原始碼裡沒有別的寫法可以代替；連同整個標籤一起比對的話，在標籤裡塞別的東西就比不到了
    { code: 'shadow', text: '檔案用了「宣告式 shadow DOM」（template 的 shadowrootmode）。放在裡面的東西系統檢查不到，這裡不提供。',
      test: has(/shadowrootmode\s*=/i) },
    { code: 'miner', text: '檔案裡有挖礦程式的特徵。',
      test: has(/coin-?hive|cryptonight|crypto-?loot|coinimp|webminepool|minero\.cc|jsecoin|deepminer|stratum\+tcp|monerominer/i) },
    { code: 'download', text: '檔案會讓玩家下載可執行檔（.exe、.msi、.bat、.apk 之類）。',
      test: function (s) {
        var ext = '\\.(?:exe|msi|bat|cmd|scr|ps1|vbs|apk|dmg|jar|lnk|hta|pif)';
        return new RegExp('\\bdownload\\s*=\\s*["\'][^"\'<>]{0,200}' + ext + '["\']', 'i').test(s) ||
          new RegExp('\\bhref\\s*=\\s*["\'][^"\'<>]{1,300}' + ext + '(?:[?#][^"\']*)?["\']', 'i').test(s);
      } },
    { code: 'packed', text: '程式內容被編碼藏起來、執行時才解開，看不出它實際做什麼。請交沒有加工過的原始檔。',
      test: has(/\b(?:eval|Function|setTimeout|setInterval)\s*\(\s*(?:window\s*\.\s*)?(?:atob|unescape|decodeURIComponent)\s*\(|\beval\s*\(\s*String\s*\.\s*fromCharCode\s*\(|\bdocument\s*\.\s*write(?:ln)?\s*\(\s*(?:atob|unescape)\s*\(/) }
  ];
  var WARN_RULES = [
    { code: 'frames', text: '作品裡有內嵌的網頁或外掛物件（iframe、embed、object），這裡不會顯示。',
      test: has(/<(?:iframe|frame|embed|object)[\s>]/i) },
    { code: 'sensor', text: '作品想用攝影機、麥克風、螢幕畫面或定位，這裡不提供，相關的功能不會動。',
      test: has(/getUserMedia|getDisplayMedia|navigator\s*\.\s*geolocation/) }
  ];

  /**
   * 規則式檢查。回傳：
   *   looksLikeHtml  看起來是不是網頁檔
   *   hosts          會連到的外部網站（known：常見的程式庫來源；unknown：其他，要老師確認）
   *   block          不能上架的原因（空的代表這一關通過）
   *   warn           提醒事項，不影響上架
   */
  function scan(html) {
    var hosts = findHosts(html);
    var out = {
      looksLikeHtml: /<html[\s>]|<!doctype html|<body[\s>]|<script[\s>]/i.test(html),
      hosts: hosts,
      known: hosts.filter(function (h) { return HOST_KNOWN.indexOf(h) >= 0; }),
      unknown: hosts.filter(function (h) { return HOST_KNOWN.indexOf(h) < 0; }),
      block: [], warn: []
    };
    BLOCK_RULES.forEach(function (r) { if (r.test(html)) out.block.push({ code: r.code, text: r.text }); });
    WARN_RULES.forEach(function (r) { if (r.test(html)) out.warn.push({ code: r.code, text: r.text }); });
    if (hosts.length > LIMITS.hosts) {
      out.block.push({ code: 'hosts', text: '檔案裡寫到的外部網站太多（' + hosts.length + ' 個，上限 ' + LIMITS.hosts + ' 個）。' });
    }
    return out;
  }

  // 試跑（實際在隔離區裡開幾秒）觀察到的行為
  var TRIAL_BLOCK = {
    frozen: '試跑時卡住沒有回應：可能有跑不完的迴圈，或一次用掉太多記憶體。',
    navigate: '一開啟就想把畫面換成別的網頁。',
    frames: '試跑時產生了系統拿不掉、或檢查不到的內嵌網頁。',
    flood: '試跑時不斷送出大量訊息。'
  };

  /**
   * 把規則式檢查和試跑的結果合起來，變成可以直接顯示的文字。
   * trial 是試跑的結果（{ flags, net }）；沒試跑就不給。
   * 回傳 { ok, block, warn, net, hosts, known, unknown }；ok 是 false 就不能上架。
   *   warn     其他提醒事項
   *   net      會連到哪些外部網站的說明（沒有就是空字串）。網站一律全部列出、不省略：
   *            作品能把資料送到這裡列的任何一個網站，只列前幾個的話，多放幾個常見的網站就能把真正要連的那一個擠到看不見
   *   unknown  不是常見程式庫來源的網站，老師核准前要逐一看過
   */
  function judge(found, trial) {
    var block = found.block.map(function (b) { return b.text; });
    var warn = found.warn.map(function (w) { return w.text; });
    if (trial) {
      (trial.flags || []).forEach(function (f) { if (TRIAL_BLOCK[f]) block.push(TRIAL_BLOCK[f]); });
      if (trial.net && trial.net.length) {
        block.push('試跑時想連到檔案裡沒有明寫的網站（' + trial.net.slice(0, 5).join('、') + '）。網址如果是執行時才拼出來的，系統沒辦法事先知道它要連去哪，所以不允許。');
      }
      if ((trial.flags || []).indexOf('dialogs') >= 0) warn.push('一開啟就連續跳出很多對話框。預覽時請確認不是惡作劇；真的太多時系統會自動停用它的對話框。');
    }
    var net = '';
    if (found.unknown.length) {
      net = '會連到 ' + found.unknown.length + ' 個外部網站：' + found.unknown.join('、') + '。老師審核時會逐一確認。' +
        (found.known.length ? '另外會用到常見的程式庫或字型來源（' + found.known.join('、') + '）。' : '') + '試玩時需要網路。';
    } else if (found.known.length) {
      net = '會用到常見的程式庫或字型來源（' + found.known.join('、') + '），試玩時需要網路。';
    }
    return { ok: block.length === 0, block: block, warn: warn, net: net, hosts: found.hosts, known: found.known, unknown: found.unknown };
  }

  // ───────── 作者顯示、遮蔽、排序 ─────────

  /** 公開頁要顯示的作者：選暱稱就只給暱稱，選本名才給姓名 */
  function displayAuthor(entry) {
    return entry.mode === 'real' ? (entry.name || '') : (entry.nick || '');
  }

  /** 公開頁的遮蔽程度：none 不遮、author 遮作者、all 作者與班級都遮 */
  var MASKS = ['none', 'author', 'all'];
  function normalizeMask(m) { return MASKS.indexOf(m) >= 0 ? m : 'none'; }

  /** 大廳的排序方式：random 亂數（預設）、title 依名稱。由老師設定，訪客不能自己改 */
  var SORTS = ['random', 'title'];
  function normalizeSort(s) { return SORTS.indexOf(s) >= 0 ? s : 'random'; }

  function clampInt(v, lo, hi, dflt) {
    var n = parseInt(v, 10);
    if (isNaN(n)) return dflt;
    return Math.min(hi, Math.max(lo, n));
  }

  /** 投票設定：open 是否開放、round 第幾輪、max 每人幾票、show 是否公布結果 */
  function normalizeVoting(v) {
    v = v || {};
    var show = !!v.show;
    return {
      open: !!v.open,
      round: String(v.round || 'r1'),
      max: clampInt(v.max, 1, 10, 3),
      show: show,
      results: show && v.results ? v.results : {},
      voters: show ? (parseInt(v.voters, 10) || 0) : 0
    };
  }

  /** 檢查一筆作品資料能不能送出／上架，回傳錯誤訊息陣列（空陣列代表可以） */
  function checkEntry(e) {
    var errs = [];
    var title = (e.title || '').trim();
    if (!title) errs.push('缺遊戲名稱');
    else if (title.length > LIMITS.title) errs.push('遊戲名稱最多 ' + LIMITS.title + ' 個字');
    if ((e.desc || '').length > LIMITS.desc) errs.push('簡介最多 ' + LIMITS.desc + ' 個字');
    if (!(e.cls || '').trim()) errs.push('缺班級');
    var seat = Number(e.seat);
    if (!(seat >= 1 && seat <= 99) || Math.floor(seat) !== seat) errs.push('座號要填 1 到 99');
    var name = (e.name || '').trim();
    if (!name) errs.push('缺姓名');
    else if (name.length > LIMITS.name) errs.push('姓名最多 ' + LIMITS.name + ' 個字');
    var nick = (e.nick || '').trim();
    if (nick.length > LIMITS.nick) errs.push('暱稱最多 ' + LIMITS.nick + ' 個字');
    if (e.mode !== 'real' && e.mode !== 'nick') errs.push('請選擇要顯示本名還是暱稱');
    else if (e.mode === 'nick' && !nick) errs.push('選了顯示暱稱，但暱稱是空的');
    return errs;
  }

  /**
   * 產生公開清單（config/site）。大廳只讀這一份。
   * 遮蔽時直接不把作者（與班級）寫進去，而不是只在畫面上藏起來，因為這份清單任何人都讀得到。
   * 完整資料留在只有老師讀得到的 games 集合。
   */
  function buildSite(settings, games, updated) {
    settings = settings || {};
    var mask = normalizeMask(settings.mask);
    var online = (games || []).filter(function (g) { return g.online !== false; });
    return assembleSite(settings, online.map(function (g) { return siteEntry(g, mask); }), updated);
  }

  /** 公開清單裡的一筆：從作品的完整資料挑出可以公開的欄位，作者與班級照遮蔽方式處理 */
  function siteEntry(g, mask) {
    return {
      id: g.id, title: g.title || '', desc: g.desc || '',
      cls: mask === 'all' ? '' : (g.cls || ''),
      author: mask === 'none' ? displayAuthor(g) : '',
      size: g.size || 0, chunks: g.chunks || 0, enc: g.enc || 'raw', rev: g.rev || 1,
      added: g.added || '', updated: g.updated || ''
    };
  }

  var ENTRY_KEYS = ['id', 'title', 'desc', 'cls', 'author', 'size', 'chunks', 'enc', 'rev', 'added', 'updated'];

  /** 把設定和一筆一筆的作品組成公開清單 */
  function assembleSite(settings, entries, updated) {
    settings = settings || {};
    entries = entries.slice().sort(function (a, b) { return a.id < b.id ? -1 : a.id > b.id ? 1 : 0; });
    var ids = entries.map(function (e) { return e.id; });
    var voting = normalizeVoting(settings.voting);
    // 已下架的作品不留在公布的票數裡
    var results = {};
    Object.keys(voting.results).forEach(function (id) { if (ids.indexOf(id) >= 0) results[id] = voting.results[id]; });
    voting.results = results;
    return {
      v: 1,
      updated: updated || '',
      mask: normalizeMask(settings.mask),
      sort: normalizeSort(settings.sort),
      voting: voting,
      ids: ids,
      games: entries
    };
  }

  /**
   * 只換掉公開清單裡有變動的那幾筆，其他的照舊。
   * 老師每做一個動作都要更新公開清單；如果每次都把所有作品重讀一遍再整份重算，
   * 作品一多，光是讀取次數就會把免費額度用完。所以改成只重讀有變動的作品，用這個函式把它那一筆換掉。
   *
   * current 是目前的公開清單，changes 是 [{ id, game }]：game 是那個作品最新的完整資料，
   * 作品已經刪掉就給 null（已下架的作品也會從清單拿掉）。
   * 留下來的舊資料一樣會照遮蔽方式處理，所以改成「遮得更多」可以用這個函式；
   * 改成「遮得更少」不行，因為清單裡本來就沒有被遮掉的作者與班級，那時要用 buildSite 整份重算。
   */
  function patchSite(current, settings, changes, updated) {
    settings = settings || {};
    var mask = normalizeMask(settings.mask);
    var byId = {};
    ((current && current.games) || []).forEach(function (e) {
      if (!e || !e.id) return;
      var kept = {};
      ENTRY_KEYS.forEach(function (k) { kept[k] = e[k]; });
      if (mask === 'all') kept.cls = '';
      if (mask !== 'none') kept.author = '';
      byId[e.id] = kept;
    });
    (changes || []).forEach(function (c) {
      if (c.game && c.game.online !== false) byId[c.id] = siteEntry(c.game, mask);
      else delete byId[c.id];
    });
    return assembleSite(settings, Object.keys(byId).map(function (id) { return byId[id]; }), updated);
  }

  /** 兩份公開清單列出的作品是不是一模一樣（只比作品，不比設定和更新時間） */
  function sameGames(a, b) {
    var x = (a && a.games) || [], y = (b && b.games) || [];
    if (x.length !== y.length) return false;
    for (var i = 0; i < x.length; i++) {
      for (var j = 0; j < ENTRY_KEYS.length; j++) {
        if (x[i][ENTRY_KEYS[j]] !== y[i][ENTRY_KEYS[j]]) return false;
      }
    }
    return true;
  }

  /** 把「種子＋編號」攪成一個數字，當亂數排序的依據；同一個種子算出來的順序固定 */
  function mix(s) {
    var h = 2166136261;
    for (var i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 16777619); }
    h ^= h >>> 15; h = Math.imul(h, 2246822507); h ^= h >>> 13; h = Math.imul(h, 3266489909); h ^= h >>> 16;
    return h >>> 0;
  }

  /** 沒有縮圖的作品，用編號算出固定的底色 */
  function hueOf(id) {
    var h = 0;
    for (var i = 0; i < id.length; i++) h = (h * 31 + id.charCodeAt(i)) % 360;
    return (h * 47) % 360;
  }

  /**
   * 大廳的作品順序。
   * 公布投票結果時依票數由高到低；否則照老師設定（依名稱或亂數）。票數相同時也照老師設定排。
   */
  function sortGames(list, site, seed) {
    var byTitle = normalizeSort(site && site.sort) === 'title';
    var voting = normalizeVoting(site && site.voting);
    var key = {};
    list.forEach(function (g) { key[g.id] = mix(seed + ':' + g.id); });
    return list.slice().sort(function (a, b) {
      if (voting.show) {
        var d = (voting.results[b.id] || 0) - (voting.results[a.id] || 0);
        if (d) return d;
      }
      if (byTitle) return (a.title || '').localeCompare(b.title || '', 'zh-Hant') || (a.id < b.id ? -1 : 1);
      return key[a.id] - key[b.id];
    });
  }

  // ───────── 代碼 ─────────

  // 31 個字元，拿掉容易看錯的 0、1、I、L、O
  var CODE_ALPHABET = '23456789ABCDEFGHJKMNPQRSTUVWXYZ';

  /**
   * 產生一組代碼。randomByte() 每次回傳 0–255 的亂數（瀏覽器用 crypto.getRandomValues）。
   * 248 以上的值丟掉重抽，每個字元出現的機率才會一樣。
   */
  function generateCode(len, randomByte) {
    var out = '';
    while (out.length < len) {
      var b = randomByte();
      if (b < 248) out += CODE_ALPHABET.charAt(b % 31);
    }
    return out;
  }

  /** 學生輸入的代碼：轉大寫，去掉空白與連字號 */
  function normalizeCode(s) {
    return String(s == null ? '' : s).toUpperCase().replace(/[^A-Z0-9]/g, '');
  }

  /** 顯示用：中間加連字號比較好唸，例如 K7M2XQ → K7M-2XQ */
  function formatCode(c) {
    if (!c) return '';
    if (c.length < 6 || c.length % 2) return c;
    return c.slice(0, c.length / 2) + '-' + c.slice(c.length / 2);
  }

  // ───────── 檔案切塊 ─────────

  function splitChunks(u8, size) {
    var out = [];
    for (var i = 0; i < u8.length; i += size) out.push(u8.subarray(i, Math.min(u8.length, i + size)));
    if (!out.length) out.push(new Uint8Array(0));
    return out;
  }

  function joinChunks(list) {
    var total = 0, i;
    for (i = 0; i < list.length; i++) total += list[i].length;
    var out = new Uint8Array(total), at = 0;
    for (i = 0; i < list.length; i++) { out.set(list[i], at); at += list[i].length; }
    return out;
  }

  // ───────── 計票 ─────────

  /** 只算這一輪、而且投給目前上架中作品的票；每張票最多算 max 票（不給就不限）。回傳每個作品的票數與投票人數 */
  function tallyVotes(ballots, round, validIds, max) {
    var counts = {}, voters = 0;
    (ballots || []).forEach(function (b) {
      if (!b || b.round !== round || !Array.isArray(b.games)) return;
      var seen = {}, used = 0;
      b.games.forEach(function (id) {
        if (seen[id] || (validIds && validIds.indexOf(id) < 0)) return;
        // 每張票只算前面 max 票：老師中途把每人票數調低時，之前投超過的不會多算
        if (max != null && used >= max) return;
        seen[id] = true; used++;
        counts[id] = (counts[id] || 0) + 1;
      });
      if (used) voters++;
    });
    return { counts: counts, voters: voters };
  }

  // ───────── 隔離執行：守門程式與存檔 ─────────

  /**
   * 這個函式會被轉成文字，放在每個作品的最前面，比作品自己的程式早執行（見 wrapGame）。
   * 它做五件事：
   *   1. 定時向外層報平安（心跳）。作品卡死時心跳會停，外層就知道要把它停掉。
   *   2. 回報被瀏覽器擋下的連線。
   *   3. 作品自己產生的內嵌網頁一律拿掉（裡面的程式不受這裡管，WebRTC 也會在裡面復活）；
   *      拿不掉就回報，外層會把整個作品停掉。「預先連線」這類連線白名單管不到的管道也一樣。
   *   4. 對話框太多時停用，並拿掉 WebRTC（連線白名單管不到的管道）。
   *   5. 給作品一個記憶體版的 localStorage，內容一有變動就交給外層代為保存，下次開啟再放回來。
   *      （作品在隔離區裡拿不到真正的 localStorage，一碰就出錯。）每個作品只看得到自己的存檔。
   *
   * 它和作品在同一個隔離區裡，作品有辦法干擾它，所以這裡只負責「偵測、回報、提供替代品」；
   * 擋得住的限制都在瀏覽器層級（隔離區、連線白名單、外層頁面的框架限制）。
   * 為了不那麼容易被干擾，這裡有三個做法：
   *   - 會用到的內建功能，趁作品的程式還沒開始跑先各留一份，之後一律用留下來的那一份。
   *     不然作品可以把內建功能換成自己的版本（例如讓「移除」變成什麼都不做、讓「內嵌網頁的數量」永遠是零）。
   *     作品沒辦法另外弄到一份乾淨的：它自己產生的內嵌網頁對它來說是別的網站，裡面的東西它碰不到。
   *   - 和外層之間的訊息只走一條專用通道，打招呼時要帶著外層每次隨機產生的暗號（cfg.key）。
   *     作品不知道暗號（放暗號的這段程式一開始就把自己從頁面上拿掉了），所以沒辦法假裝成這裡向外層報平安。
   *   - 被干擾到沒辦法運作時，結果是心跳停掉，外層會把作品停掉，而不是讓它繼續跑。
   *
   * 注意：這個函式的原始碼會原樣放進網頁，裡面不能出現網頁的程式結束標籤。
   */
  function guardMain(cfg) {
    'use strict';
    var W = window, D = document, up = W.parent;

    // ── 先把要用的內建功能各留一份 ──
    var apply = Reflect.apply;
    var use = function (fn, self, args) { return apply(fn, self, args || []); };
    var getter = function (o, name) {
      try { var d = o && Object.getOwnPropertyDescriptor(o, name); return (d && d.get) || null; } catch (e) { return null; }
    };
    var proto = function (name) { try { return (W[name] && W[name].prototype) || null; } catch (e) { return null; } };
    var EP = proto('Element'), NLP = proto('NodeList'), FP = proto('DocumentFragment');
    var nRemove = EP && EP.remove, nGetAttr = EP && EP.getAttribute, nQueryEl = EP && EP.querySelectorAll, nMatches = EP && EP.matches;
    var nAdded = getter(proto('MutationRecord'), 'addedNodes');
    var nQueryDoc = D.querySelectorAll, nQueryFrag = FP && FP.querySelectorAll;
    var nListLen = getter(NLP, 'length'), nItem = NLP && NLP.item;
    var nNodeType = getter(proto('Node'), 'nodeType');
    var nFrames = getter(W, 'length');                      // 這個視窗裡有幾個內嵌網頁
    var nHref = getter(proto('HTMLLinkElement'), 'href');
    var nNow = Date.now, nExec = RegExp.prototype.exec, nLower = String.prototype.toLowerCase;
    var nPostUp = up.postMessage;

    // 放暗號的就是這一段程式，先把它從頁面上拿掉，作品才讀不到
    try { var me = D.currentScript; if (me) use(nRemove || me.remove, me); } catch (e) {}

    // ── 和外層的專用通道 ──
    // 一般的訊息要等「目前這段程式跑完」才送得出去；對話框一開，程式就停在那裡，
    // 所以「對話框開了」如果走一般訊息，外層要等對話框關掉才收得到，會把看對話框的時間當成卡死。
    // 專用通道送出的訊息立刻就到。打招呼之後，所有訊息都只走這條通道。
    var port = null, nPortPost = null;
    try {
      var channel = new MessageChannel();
      port = channel.port1;
      nPortPost = port.postMessage;
      use(nPostUp, up, [{ arcade: 'hello', k: cfg.key }, cfg.origin, [channel.port2]]);
    } catch (e) { port = null; }
    var tell = function (m) { try { if (port) use(nPortPost, port, [m]); } catch (e) {} };

    var flagged = Object.create(null), nFlags = 0;
    var flag = function (code, detail) {
      var k = code + ':' + (detail || '');
      if (flagged[k] || nFlags >= 30) return;
      flagged[k] = true;
      nFlags++;
      tell({ arcade: 'flag', code: code, detail: detail || '' });
    };

    // ── 內嵌的網頁、預先連線 ──
    var remove = function (node) { try { use(nRemove || node.remove, node); } catch (e) {} };
    var frameCount = function () { return nFrames ? use(nFrames, W) : W.length; };
    /** 對 root 底下符合 sel 的每個元素做 fn */
    var each = function (root, sel, fn) {
      var t = nNodeType ? use(nNodeType, root) : root.nodeType;
      var q = t === 9 ? nQueryDoc : t === 11 ? (nQueryFrag || root.querySelectorAll) : (nQueryEl || root.querySelectorAll);
      var list = use(q, root, [sel]);
      var n = nListLen ? use(nListLen, list) : list.length;
      for (var i = 0; i < n; i++) fn(nItem ? use(nItem, list, [i]) : list[i]);
    };

    // 內嵌的網頁一律拿掉：裡面的程式不受這裡管，而且這裡本來就不提供。
    // 拿完還有剩（作品把它藏在這裡找不到的地方），就回報，外層會把整個作品停掉
    var FRAMES = 'iframe,frame,object,embed,fencedframe,portal';
    var roots = { root: D, next: null };      // 要找的範圍：文件本身，加上作品建立的每個 shadow root
    /** node 本身是內嵌網頁就拿掉，不是的話拿掉它底下的 */
    var strip = function (node) {
      try {
        var t = nNodeType ? use(nNodeType, node) : node.nodeType;
        if (t !== 1 && t !== 9 && t !== 11) return;
        if (t === 1 && use(nMatches || node.matches, node, [FRAMES])) { remove(node); return; }
        each(node, FRAMES, remove);
      } catch (e) {}
    };
    var sweepFrames = function () {
      for (var r = roots; r; r = r.next) strip(r.root);
      if (frameCount()) flag('frames');
    };

    // 「預先連線」（prerender、preconnect、dns-prefetch）是瀏覽器的加速功能，連線白名單管不到：
    // 作品可以用它對任何網站送出請求，把資料夾在網址裡帶出去。
    // 檔案裡明文寫出來的網站已經列給老師看了，可以用；連到沒列出的網站就拿掉並回報
    var allowed = Object.create(null);
    try { (cfg.hosts || []).forEach(function (h) { allowed[h] = true; }); } catch (e) {}
    var HINT = /(?:^|\s)(?:prerender|preconnect|dns-prefetch)(?:\s|$)/, HOST = /^(?:https?|wss?):\/\/([^\/:?#]+)/i;
    var hostOf = function (url) {
      var m = use(nExec, HOST, ['' + (url || '')]);
      return m ? use(nLower, m[1]) : '';
    };
    var checkLink = function (link) {
      var rel = use(nGetAttr || link.getAttribute, link, ['rel']);
      if (!rel || !use(nExec, HINT, [use(nLower, '' + rel)])) return;
      var host = hostOf(nHref ? use(nHref, link) : link.href);
      if (!host || allowed[host]) return;
      remove(link);
      flag('leak', host);
    };
    var sweepLinks = function () { try { each(D, 'link[rel]', checkLink); } catch (e) {} };
    var sweep = function () {
      try { sweepFrames(); } catch (e) {}
      sweepLinks();
    };
    try {
      var WATCH = { childList: true, subtree: true, attributes: true, attributeFilter: ['rel', 'href'] };
      // 頁面內容一有變動就檢查新加進來的東西；整份重找一遍比較花時間，留給每秒一次的心跳去做。
      // 新加進來的沒清乾淨的話（數量不是零），當場整份重找
      var mo = new MutationObserver(function (records) {
        try {
          for (var i = 0; i < records.length; i++) {
            var added = nAdded ? use(nAdded, records[i]) : records[i].addedNodes;
            var n = added ? (nListLen ? use(nListLen, added) : added.length) : 0;
            for (var j = 0; j < n; j++) strip(nItem ? use(nItem, added, [j]) : added[j]);
          }
        } catch (e) {}
        if (frameCount()) sweepFrames();
        sweepLinks();
      });
      var nObserve = mo.observe;
      use(nObserve, mo, [D, WATCH]);
      var attach = EP && EP.attachShadow;
      if (attach) {
        EP.attachShadow = function () {
          var root = use(attach, this, arguments);
          try { roots = { root: root, next: roots }; use(nObserve, mo, [root, WATCH]); } catch (e) {}
          return root;
        };
      }
    } catch (e) {}

    // 「宣告式」的 shadow root（寫在網頁原始碼裡的 template shadowrootmode）是瀏覽器在讀網頁時直接建立的，
    // 不會經過上面改過的 attachShadow，而且可以是封閉的：這裡看不到裡面，瀏覽器也不把裡面的內嵌網頁算進數量。
    // 內嵌的網頁藏在裡面就能執行。檔案原文裡有寫的，規則式檢查會擋下（見 BLOCK_RULES 的 shadow）；
    // 執行時還有幾個入口會照這種寫法建立 shadow root：setHTMLUnsafe、parseHTMLUnsafe、setHTML、parseHTML、document.write。
    // 這幾個都先看要處理的內容，裡面有這種寫法就中斷並回報。
    // （innerHTML、insertAdjacentHTML、DOMParser 不會處理這種寫法，所以不用管。）
    try {
      var SHADOW = /shadowrootmode/i;
      var nSlice = String.prototype.slice;
      var refuse = function () {
        flag('frames');
        throw new Error('這裡不提供宣告式的 shadow DOM');
      };
      /** 把 owner[name] 換成「先看第一個參數（要處理的網頁內容）」的版本。內容只轉成文字一次，檢查的和實際處理的是同一份 */
      var screen = function (owner, name) {
        var real = owner && owner[name];
        if (typeof real !== 'function') return;
        owner[name] = function (html) {
          var args = [];
          for (var i = 0; i < arguments.length; i++) args[i] = arguments[i];
          args[0] = '' + html;
          if (use(nExec, SHADOW, [args[0]])) refuse();
          return use(real, this, args);
        };
      };
      var SRP = proto('ShadowRoot'), DocP = proto('Document');
      screen(EP, 'setHTMLUnsafe'); screen(EP, 'setHTML');
      screen(SRP, 'setHTMLUnsafe'); screen(SRP, 'setHTML');
      screen(W.Document, 'parseHTMLUnsafe'); screen(W.Document, 'parseHTML');
      // document.write 可以分好幾次寫，所以把上一次寫的最後幾個字留著接上去看
      var written = '';
      var screenWrite = function (name) {
        var real = DocP && DocP[name];
        if (typeof real !== 'function') return;
        DocP[name] = function () {
          var text = '';
          for (var i = 0; i < arguments.length; i++) text += arguments[i];
          if (use(nExec, SHADOW, [written + text])) refuse();
          written = use(nSlice, written + text, [-16]);
          return use(real, this, [text]);
        };
      };
      screenWrite('write'); screenWrite('writeln');
    } catch (e) {}

    // ── 心跳。有些程式會「把所有計時器清掉」，所以不讓作品清到這一個 ──
    try {
      var clearI = W.clearInterval, clearT = W.clearTimeout;
      var beat = W.setInterval(function () { tell({ arcade: 'beat' }); sweep(); }, cfg.trial ? 500 : 1000);
      // 編號先轉成數字再比：不然傳文字的 "5" 進來，比對時不等於 5，交給內建功能時卻會被當成 5
      W.clearInterval = function (id) { var n = +id; if (n !== beat) return use(clearI, W, [n]); };
      W.clearTimeout = function (id) { var n = +id; if (n !== beat) return use(clearT, W, [n]); };
    } catch (e) {}

    // ── 被連線白名單擋下的連線，回報是連去哪裡 ──
    try {
      D.addEventListener('securitypolicyviolation', function (e) {
        var host = hostOf(e.blockedURI);
        if (host) flag('net', host);
      });
    } catch (e) {}

    // ── WebRTC 不受連線白名單管，瀏覽器也沒有提供關掉它的設定，只能在這裡拿掉 ──
    ['RTCPeerConnection', 'webkitRTCPeerConnection', 'mozRTCPeerConnection', 'RTCDataChannel'].forEach(function (name) {
      try { delete W[name]; } catch (e) {}
      try { Object.defineProperty(W, name, { value: undefined, writable: false, configurable: false }); } catch (e) {}
    });

    // ── 對話框：短時間內太多就停用，並中斷正在跑的那段程式（不然「一直跳對話框」的迴圈停不下來）──
    // 試跑時沒有人可以按，所以不真的跳出來，直接給一個答案。
    try {
      var rAlert = W.alert, rConfirm = W.confirm, rPrompt = W.prompt;
      var LIMIT = cfg.trial ? 12 : 20, SPAN = 30000, muted = false;
      var times = Object.create(null), head = 0, tail = 0;     // 最近每個對話框是什麼時候開的
      var dialog = function (kind, real, args) {
        var now = use(nNow, null);
        times[tail++] = now;
        while (head < tail && now - times[head] > SPAN) { delete times[head]; head++; }
        if (muted || tail - head > LIMIT) {
          if (!muted) { muted = true; flag('dialogs'); }
          throw new Error('這個作品跳出太多對話框，對話框已停用');
        }
        if (cfg.trial) return kind === 'confirm' ? true : kind === 'prompt' ? '1' : undefined;
        tell({ arcade: 'dialog', open: true });
        try { return use(real, W, args); } finally { tell({ arcade: 'dialog', open: false }); }
      };
      W.alert = function () { return dialog('alert', rAlert, arguments); };
      W.confirm = function () { return dialog('confirm', rConfirm, arguments); };
      W.prompt = function () { return dialog('prompt', rPrompt, arguments); };
      W.print = function () {};
    } catch (e) {}

    // ── 存檔。同一段程式裡連續寫好幾次只送一次，但程式一跑完就立刻送，不等計時器，離開頁面前才不會漏掉最後一筆 ──
    var data = cfg.saved || {}, queued = false;
    var push = function () {
      if (queued) return;
      queued = true;
      Promise.resolve().then(function () { queued = false; tell({ arcade: 'save', id: cfg.id, data: data }); });
    };
    var own = function (s, k) { return Object.prototype.hasOwnProperty.call(s, k); };
    var make = function (store, changed) {
      var api = {
        getItem: function (k) { k = String(k); return own(store, k) ? store[k] : null; },
        setItem: function (k, v) { store[String(k)] = String(v); changed(); },
        removeItem: function (k) { delete store[String(k)]; changed(); },
        clear: function () { Object.keys(store).forEach(function (k) { delete store[k]; }); changed(); },
        key: function (i) { var a = Object.keys(store); return i >= 0 && i < a.length ? a[i] : null; }
      };
      return new Proxy(api, {
        get: function (t, k) {
          if (typeof k === 'symbol') return t[k];
          if (k === 'length') return Object.keys(store).length;
          if (k in t) return t[k];
          return own(store, k) ? store[k] : undefined;
        },
        set: function (t, k, v) { store[String(k)] = String(v); changed(); return true; },
        deleteProperty: function (t, k) { delete store[String(k)]; changed(); return true; },
        has: function (t, k) { return typeof k !== 'symbol' && (k in t || own(store, k)); },
        ownKeys: function () { return Object.keys(store); },
        getOwnPropertyDescriptor: function (t, k) {
          if (typeof k === 'symbol' || !own(store, k)) return undefined;
          return { value: store[k], writable: true, enumerable: true, configurable: true };
        }
      });
    };
    var local = make(data, push), session = make({}, function () {});
    try { Object.defineProperty(W, 'localStorage', { configurable: true, get: function () { return local; } }); } catch (e) {}
    try { Object.defineProperty(W, 'sessionStorage', { configurable: true, get: function () { return session; } }); } catch (e) {}
  }

  // 隔離區的權限。沒有 allow-same-origin：作品的網域是獨立的，讀不到這個網站的任何資料。
  // 沒有 allow-top-navigation、allow-popups、allow-downloads：不能把頁面帶走、不能另開視窗、不能讓人下載檔案。
  var SANDBOX = 'allow-scripts allow-modals allow-pointer-lock allow-forms';

  /** 放進網頁的文字不能提早結束程式區塊，所以把 < 換掉 */
  function inlineJson(v) { return JSON.stringify(v).replace(/</g, '\\u003c'); }

  /** 每次開啟作品用的暗號：作品裡的守門程式向外層打招呼時要帶著，外層才認它 */
  function newKey() {
    var b = new Uint8Array(16), s = '';
    crypto.getRandomValues(b);
    for (var i = 0; i < b.length; i++) s += (b[i] < 16 ? '0' : '') + b[i].toString(16);
    return s;
  }

  /**
   * 守門程式的文字。cfg：{ id 存檔用的編號, saved 之前的存檔, origin 外層頁面的網址, trial 是不是試跑,
   *                       key 這一次的暗號, hosts 這個作品可以連的網站 }
   */
  function guardScript(cfg) {
    return '(' + guardMain.toString() + ')(' + inlineJson({
      id: String(cfg.id == null ? '' : cfg.id), saved: cfg.saved || {}, origin: cfg.origin || '*', trial: !!cfg.trial,
      key: String(cfg.key || ''), hosts: cfg.hosts || []
    }) + ');';
  }

  /**
   * 把作品包起來：最前面放連線限制和守門程式，後面才是學生的檔案原文。
   * 一定要放在整份文件的最前面。如果是「找到 head 再插進去」，
   * 學生只要在檔案開頭放一段寫著 head 的註解，就能讓限制插到註解裡而失效。
   * 原檔如果有宣告文件類型就照樣保留在最前面，排版方式才會和學生自己開的時候一樣。
   */
  function wrapGame(html, cfg) {
    var doctype = /^\uFEFF?\s*(<!doctype[^>]*>)/i.exec(html);
    var hosts = findHosts(html).slice(0, LIMITS.hosts);
    return (doctype ? doctype[1] : '') +
      '<meta http-equiv="Content-Security-Policy" content="' + gamePolicy(hosts) + '">' +
      '<script>' + guardScript({ id: cfg.id, saved: cfg.saved, origin: cfg.origin, trial: cfg.trial, key: cfg.key, hosts: hosts }) + '</script>' + html;
  }

  /** 外層收到遊戲送來的存檔時，檢查格式與大小；合格就回傳要保存的文字，不合格回傳 null */
  function acceptSave(msg, id) {
    if (!msg || msg.arcade !== 'save' || msg.id !== id) return null;
    var d = msg.data;
    if (!d || typeof d !== 'object' || Array.isArray(d)) return null;
    var clean = {};
    var keys = Object.keys(d);
    for (var i = 0; i < keys.length; i++) {
      if (typeof d[keys[i]] !== 'string') return null;
      clean[keys[i]] = d[keys[i]];
    }
    var text = JSON.stringify(clean);
    return text.length > LIMITS.saveBytes ? null : text;
  }

  function formatSize(n) {
    if (n >= 1048576) return (n / 1048576).toFixed(1) + ' MB';
    return Math.max(1, Math.round(n / 1024)) + ' KB';
  }

  return {
    LIMITS: LIMITS,
    padId: padId,
    extractTitle: extractTitle,
    extractDescription: extractDescription,
    analyze: scan,
    scan: scan,
    judge: judge,
    findHosts: findHosts,
    gamePolicy: gamePolicy,
    HOST_KNOWN: HOST_KNOWN,
    decodeHtml: decodeHtml,
    displayAuthor: displayAuthor,
    normalizeMask: normalizeMask,
    normalizeSort: normalizeSort,
    normalizeVoting: normalizeVoting,
    checkEntry: checkEntry,
    buildSite: buildSite,
    patchSite: patchSite,
    sameGames: sameGames,
    mix: mix,
    hueOf: hueOf,
    sortGames: sortGames,
    CODE_ALPHABET: CODE_ALPHABET,
    generateCode: generateCode,
    normalizeCode: normalizeCode,
    formatCode: formatCode,
    splitChunks: splitChunks,
    joinChunks: joinChunks,
    tallyVotes: tallyVotes,
    SANDBOX: SANDBOX,
    newKey: newKey,
    guardScript: guardScript,
    wrapGame: wrapGame,
    acceptSave: acceptSave,
    formatSize: formatSize
  };
});
