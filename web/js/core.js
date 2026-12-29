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

  /** 從 <title> 取遊戲名稱當預設值 */
  function extractTitle(html) {
    var m = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(html);
    if (!m) return '';
    return decodeEntities(m[1]).replace(/\s+/g, ' ').trim();
  }

  /** 從 meta description 取簡介當預設值 */
  function extractDescription(html) {
    var m = /<meta[^>]+name=["']description["'][^>]*>/i.exec(html);
    if (!m) return '';
    var c = /content=["']([^"']*)["']/i.exec(m[0]);
    return c ? decodeEntities(c[1]).trim() : '';
  }

  /** 檢查作品：會連到哪些外部網站（代表試玩時需要網路）、看起來是不是網頁檔 */
  function analyze(html) {
    var hosts = {};
    var re = /https?:\/\/([a-z0-9.-]+\.[a-z]{2,})/gi;
    var m;
    // 這些只是文件內的命名空間或說明連結，不是真的會連線
    var ignore = /^(www\.w3\.org|react\.dev|reactjs\.org|tailwindcss\.com|github\.com|fb\.me|mui\.com|developer\.mozilla\.org)$/i;
    while ((m = re.exec(html))) {
      var h = m[1].toLowerCase();
      if (!ignore.test(h)) hosts[h] = (hosts[h] || 0) + 1;
    }
    return {
      hosts: Object.keys(hosts).sort(),
      looksLikeHtml: /<html[\s>]|<!doctype html|<body[\s>]|<script[\s>]/i.test(html)
    };
  }

  /** 把檔案位元組轉成文字。絕大多數是 UTF-8；不是的話當成 Big5 再試一次，避免舊檔案變亂碼 */
  function decodeHtml(u8) {
    try {
      return new TextDecoder('utf-8', { fatal: true }).decode(u8);
    } catch (e) {
      try { return new TextDecoder('big5').decode(u8); } catch (e2) { return new TextDecoder('utf-8').decode(u8); }
    }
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
    var online = (games || []).filter(function (g) { return g.online !== false; })
      .sort(function (a, b) { return a.id < b.id ? -1 : a.id > b.id ? 1 : 0; });
    var ids = online.map(function (g) { return g.id; });
    var voting = normalizeVoting(settings.voting);
    // 已下架的作品不留在公布的票數裡
    var results = {};
    Object.keys(voting.results).forEach(function (id) { if (ids.indexOf(id) >= 0) results[id] = voting.results[id]; });
    voting.results = results;
    return {
      v: 1,
      updated: updated || '',
      mask: mask,
      sort: normalizeSort(settings.sort),
      voting: voting,
      ids: ids,
      games: online.map(function (g) {
        return {
          id: g.id, title: g.title || '', desc: g.desc || '',
          cls: mask === 'all' ? '' : (g.cls || ''),
          author: mask === 'none' ? displayAuthor(g) : '',
          size: g.size || 0, chunks: g.chunks || 0, enc: g.enc || 'raw', rev: g.rev || 1,
          added: g.added || '', updated: g.updated || ''
        };
      })
    };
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

  /** 只算這一輪、而且投給目前上架中作品的票。回傳每個作品的票數與投票人數 */
  function tallyVotes(ballots, round, validIds) {
    var counts = {}, voters = 0;
    (ballots || []).forEach(function (b) {
      if (!b || b.round !== round || !Array.isArray(b.games)) return;
      var seen = {}, any = false;
      b.games.forEach(function (id) {
        if (seen[id] || (validIds && validIds.indexOf(id) < 0)) return;
        seen[id] = true; any = true;
        counts[id] = (counts[id] || 0) + 1;
      });
      if (any) voters++;
    });
    return { counts: counts, voters: voters };
  }

  // ───────── 隔離執行時的存檔 ─────────

  /**
   * 遊戲在隔離區裡執行，拿不到真正的 localStorage（一碰就出錯）。
   * 這段程式給遊戲一個記憶體版的 localStorage，內容一有變動就交給外層頁面代為保存，
   * 下次開啟時再由外層放回來。每個遊戲只看得到自己的存檔。
   * 同一段程式裡連續寫好幾次只送一次，但程式一跑完就立刻送，不等計時器，離開頁面前才不會漏掉最後一筆。
   */
  function saveShim(id, saved, origin) {
    var json = function (v) { return JSON.stringify(v).replace(/</g, '\\u003c'); };
    return '(function(){var data=' + json(saved || {}) + ';var ID=' + json(id) + ';var ORIGIN=' + json(origin || '*') + ';var queued=false;' +
      'function push(){if(queued)return;queued=true;Promise.resolve().then(function(){queued=false;try{parent.postMessage({arcade:"save",id:ID,data:data},ORIGIN);}catch(e){}});}' +
      'function has(s,k){return Object.prototype.hasOwnProperty.call(s,k);}' +
      'function make(store,changed){var A={' +
      'getItem:function(k){k=String(k);return has(store,k)?store[k]:null;},' +
      'setItem:function(k,v){store[String(k)]=String(v);changed();},' +
      'removeItem:function(k){delete store[String(k)];changed();},' +
      'clear:function(){Object.keys(store).forEach(function(k){delete store[k];});changed();},' +
      'key:function(i){var a=Object.keys(store);return i>=0&&i<a.length?a[i]:null;}};' +
      'return new Proxy(A,{' +
      'get:function(t,k){if(typeof k==="symbol")return t[k];if(k==="length")return Object.keys(store).length;if(k in t)return t[k];return has(store,k)?store[k]:undefined;},' +
      'set:function(t,k,v){store[String(k)]=String(v);changed();return true;},' +
      'deleteProperty:function(t,k){delete store[String(k)];changed();return true;},' +
      'has:function(t,k){return typeof k!=="symbol"&&(k in t||has(store,k));},' +
      'ownKeys:function(){return Object.keys(store);},' +
      'getOwnPropertyDescriptor:function(t,k){if(typeof k==="symbol"||!has(store,k))return undefined;return{value:store[k],writable:true,enumerable:true,configurable:true};}});}' +
      'var L=make(data,push),S=make({},function(){});' +
      'try{Object.defineProperty(window,"localStorage",{configurable:true,get:function(){return L;}});}catch(e){}' +
      'try{Object.defineProperty(window,"sessionStorage",{configurable:true,get:function(){return S;}});}catch(e){}' +
      '})();';
  }

  /** 把存檔程式插到 <head> 最前面，確保比遊戲自己的程式早執行 */
  function wrapGame(html, id, saved, origin) {
    var tag = '<script>' + saveShim(id, saved, origin) + '</script>';
    var m = /<head[^>]*>/i.exec(html) || /<html[^>]*>/i.exec(html) || /<!doctype[^>]*>/i.exec(html);
    if (!m) return tag + html;
    var at = m.index + m[0].length;
    return html.slice(0, at) + tag + html.slice(at);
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
    analyze: analyze,
    decodeHtml: decodeHtml,
    displayAuthor: displayAuthor,
    normalizeMask: normalizeMask,
    normalizeSort: normalizeSort,
    normalizeVoting: normalizeVoting,
    checkEntry: checkEntry,
    buildSite: buildSite,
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
    saveShim: saveShim,
    wrapGame: wrapGame,
    acceptSave: acceptSave,
    formatSize: formatSize
  };
});
