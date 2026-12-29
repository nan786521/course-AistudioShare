/*
 * 共用：資料庫存取、壓縮、通行證、小工具。
 * 需要先載入 Firebase 程式庫（/__/firebase/…）與 core.js。
 */
(function () {
  'use strict';
  var C = window.ArcadeCore;
  var db = firebase.firestore();
  var auth = firebase.auth();
  var FV = firebase.firestore.FieldValue;
  var FBlob = firebase.firestore.Blob;

  // ───────── 錯誤訊息 ─────────

  /** 可以直接顯示給使用者看的錯誤 */
  function userError(message) {
    var e = new Error(message);
    e.friendly = true;
    return e;
  }

  function explain(e) {
    if (e && e.friendly) return e.message;
    var code = e && e.code;
    if (code === 'permission-denied') return '沒有權限，或老師已經關閉這項功能。';
    if (code === 'unavailable') return '連不上伺服器，請檢查網路後再試。';
    if (code === 'resource-exhausted') return '今天的用量已達上限，請明天再試，或通知老師。';
    if (code === 'auth/popup-closed-by-user' || code === 'auth/cancelled-popup-request') return '登入視窗被關掉了，請再按一次登入。';
    if (code === 'auth/popup-blocked') return '瀏覽器擋住了登入視窗，請允許這個網站開啟彈出式視窗後再試。';
    return '發生錯誤：' + ((e && e.message) || e);
  }

  // ───────── 登入狀態 ─────────

  var firstState = new Promise(function (resolve) {
    var off = auth.onAuthStateChanged(function () { off(); resolve(); });
  });

  /** 等登入狀態讀出來之後，回傳目前的使用者（沒登入就是 null） */
  function currentUser() {
    return firstState.then(function () { return auth.currentUser; });
  }

  /** 學生不用帳號：沒登入的話就建立一個匿名身分，之後用代碼換通行證 */
  async function ensureUser() {
    var u = await currentUser();
    if (u) return u;
    return (await auth.signInAnonymously()).user;
  }

  // ───────── 壓縮與切塊 ─────────

  async function pipe(u8, stream) {
    var s = new Blob([u8]).stream().pipeThrough(stream);
    return new Uint8Array(await new Response(s).arrayBuffer());
  }

  /** 把檔案內容整理成要存進資料庫的樣子：壓縮（變小才用）後切塊 */
  async function pack(u8) {
    var body = u8, enc = 'raw';
    if (typeof CompressionStream !== 'undefined') {
      var gz = await pipe(u8, new CompressionStream('gzip'));
      if (gz.length < u8.length) { body = gz; enc = 'gzip'; }
    }
    return { enc: enc, size: u8.length, stored: body.length, parts: C.splitChunks(body, C.LIMITS.chunkBytes) };
  }

  async function unpack(parts, enc) {
    var body = C.joinChunks(parts);
    if (enc !== 'gzip') return body;
    if (typeof DecompressionStream === 'undefined') throw userError('這個瀏覽器太舊，開不了這個作品。請改用新版的 Chrome、Edge 或 Safari。');
    return pipe(body, new DecompressionStream('gzip'));
  }

  async function readParts(col, ids) {
    var snaps = await Promise.all(ids.map(function (id) { return col.doc(id).get(); }));
    return snaps.map(function (s) {
      if (!s.exists) throw userError('作品內容不完整，請通知老師。');
      return s.data().data.toUint8Array();
    });
  }

  function range(n) {
    var out = [];
    for (var i = 0; i < n; i++) out.push(i);
    return out;
  }

  /** 已上架作品的內容。entry 是公開清單裡的一筆（要有 id、rev、chunks、enc） */
  async function loadPublished(entry) {
    var ids = range(entry.chunks).map(function (i) { return entry.rev + '_' + i; });
    return unpack(await readParts(db.collection('games/' + entry.id + '/chunks'), ids), entry.enc);
  }

  /** 學生交來、還沒上架的內容（只有作者本人和老師讀得到） */
  async function loadSubmission(subId, sub) {
    var ids = range(sub.chunks).map(String);
    return unpack(await readParts(db.collection('submissions/' + subId + '/chunks'), ids), sub.enc);
  }

  /** 讀檔案成位元組 */
  function readFile(file) {
    return new Promise(function (resolve, reject) {
      var r = new FileReader();
      r.onload = function () { resolve(new Uint8Array(r.result)); };
      r.onerror = function () { reject(userError('讀不了「' + file.name + '」這個檔案。')); };
      r.readAsArrayBuffer(file);
    });
  }

  /** 檢查選的檔案能不能交，回傳 { bytes, html, info }；不行就丟出可顯示的錯誤 */
  async function inspectFile(file) {
    if (!/\.html?$/i.test(file.name)) throw userError('請選 .html 檔（從 AI Studio 下載的單一網頁檔）。');
    if (file.size > C.LIMITS.fileBytes) throw userError('檔案 ' + C.formatSize(file.size) + '，超過上限 ' + C.formatSize(C.LIMITS.fileBytes) + '。');
    if (!file.size) throw userError('這個檔案是空的。');
    var bytes = await readFile(file);
    var html = C.decodeHtml(bytes);
    var info = C.analyze(html);
    if (!info.looksLikeHtml) throw userError('這個檔案看起來不是網頁，請確認選對檔案。');
    return { bytes: bytes, html: html, info: info };
  }

  // ───────── 通行證（學生用代碼換來的身分） ─────────

  /** 目前的通行證；沒有、或代碼已被老師重設，就回傳 null */
  async function getSession() {
    var u = await currentUser();
    if (!u) return null;
    var s = await db.doc('sessions/' + u.uid).get();
    if (!s.exists) return null;
    var d = s.data();
    var c = await db.doc('codes/' + d.code).get();
    return c.exists ? d : null;
  }

  /** 用代碼換通行證 */
  async function join(input) {
    var code = C.normalizeCode(input);
    if (!/^[A-Z0-9]{4,16}$/.test(code)) throw userError('代碼格式不對，請照老師給的輸入。');
    var u = await ensureUser();
    var c = await db.doc('codes/' + code).get();
    if (!c.exists) throw userError('找不到這個代碼。請再確認一次，或問老師代碼是不是換過了。');
    var d = c.data();
    var sess = {
      code: code, classId: d.classId, cls: d.cls, kind: d.kind, seat: d.seat,
      // 每人一組：身分是「班級＋座號」，不跟著代碼走，老師重設代碼後還是同一個人
      key: d.kind === 'person' ? 'p_' + d.classId + '_' + d.seat : 'u_' + u.uid,
      at: FV.serverTimestamp()
    };
    await db.doc('sessions/' + u.uid).set(sess);
    return sess;
  }

  async function leave() {
    var u = await currentUser();
    if (u) await db.doc('sessions/' + u.uid).delete();
  }

  /** 公開清單。系統剛建好、老師還沒存過任何設定時是空的 */
  async function readSite() {
    var s = await db.doc('config/site').get();
    return s.exists ? s.data() : C.buildSite({}, [], '');
  }

  // ───────── 畫面小工具 ─────────

  function $(id) { return document.getElementById(id); }

  function el(tag, cls, text) {
    var e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text != null) e.textContent = text;
    return e;
  }

  var toastTimer = null;
  function toast(text) {
    var t = $('toast');
    if (!t) { t = el('div'); t.id = 'toast'; t.setAttribute('role', 'status'); document.body.appendChild(t); }
    t.textContent = text;
    t.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(function () { t.hidden = true; }, 4000);
  }

  function now() { return new Date().toISOString(); }

  window.Arcade = {
    db: db, auth: auth, FV: FV, FBlob: FBlob,
    userError: userError, explain: explain,
    currentUser: currentUser, ensureUser: ensureUser,
    pack: pack, unpack: unpack, loadPublished: loadPublished, loadSubmission: loadSubmission,
    readFile: readFile, inspectFile: inspectFile, range: range,
    getSession: getSession, join: join, leave: leave, readSite: readSite,
    $: $, el: el, toast: toast, now: now
  };
})();
