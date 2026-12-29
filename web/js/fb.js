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

  function tooBig() {
    return userError('這份作品解開後超過 ' + C.formatSize(C.LIMITS.fileBytes) + ' 的上限，已經拒絕開啟。');
  }

  /**
   * 解開存放的內容。一邊解一邊算大小，超過上限就停：
   * 壓縮過的資料可以很小、解開卻大到把瀏覽器撐爆，不能等整份解完才發現。
   */
  async function unpack(parts, enc) {
    var body = C.joinChunks(parts);
    if (enc !== 'gzip') {
      if (body.length > C.LIMITS.fileBytes) throw tooBig();
      return body;
    }
    if (typeof DecompressionStream === 'undefined') throw userError('這個瀏覽器太舊，開不了這個作品。請改用新版的 Chrome、Edge 或 Safari。');
    var reader = new Blob([body]).stream().pipeThrough(new DecompressionStream('gzip')).getReader();
    var out = [], total = 0;
    try {
      for (;;) {
        var r = await reader.read();
        if (r.done) break;
        total += r.value.length;
        if (total > C.LIMITS.fileBytes) throw tooBig();
        out.push(r.value);
      }
    } catch (e) {
      try { reader.cancel().catch(function () {}); } catch (e2) { /* 已經停了 */ }
      throw e && e.friendly ? e : userError('這份作品的內容損壞，解不開。');
    }
    return C.joinChunks(out);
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
    var info = C.scan(html);
    if (!info.looksLikeHtml) throw userError('這個檔案看起來不是網頁，請確認選對檔案。');
    return { bytes: bytes, html: html, info: info };
  }

  // ───────── 自動檢查 ─────────

  /**
   * 試跑：把作品放進隔離區實際開幾秒，看它會不會卡死、想不想跑去別的網頁、有沒有偷連別的網站。
   * 實際執行在 check.html（見 check.js 開頭的說明），這裡開一個小框載入它、把內容交過去、等它回報。
   */
  function trial(html) {
    return new Promise(function (resolve) {
      var box = el('div', 'check-box');
      box.setAttribute('role', 'status');
      box.appendChild(el('div', 'check-label', '自動檢查中，大約 8 秒…'));
      var f = document.createElement('iframe');
      f.title = '自動檢查';
      f.src = 'check.html';
      box.appendChild(f);
      var done = false;
      function finish(result) {
        if (done) return;
        done = true;
        clearTimeout(timer);
        window.removeEventListener('message', onMessage);
        box.remove();
        resolve(result);
      }
      function onMessage(e) {
        if (e.source !== f.contentWindow || e.origin !== location.origin || !e.data) return;
        if (e.data.arcade === 'check-ready') f.contentWindow.postMessage({ arcade: 'check', html: html }, location.origin);
        else if (e.data.arcade === 'checked') finish({ flags: e.data.flags || [], net: e.data.net || [] });
      }
      // 連檢查頁自己都沒有回應（整個被拖住）：一樣算卡住
      var timer = setTimeout(function () { finish({ flags: ['frozen'], net: [] }); }, 25000);
      window.addEventListener('message', onMessage);
      document.body.appendChild(box);
    });
  }

  /**
   * 完整檢查：規則式檢查，再試跑。回傳 C.judge 的結果（ok 是 false 就不能上架）。
   * 規則式檢查已經確定不行的話就不用試跑；always 設為 true 則無論如何都試跑（老師要看完整結果時用）。
   */
  async function vet(html, always) {
    var found = C.scan(html);
    if (found.block.length && !always) return C.judge(found, null);
    return C.judge(found, await trial(html));
  }

  // ───────── 通行證（學生用代碼換來的身分） ─────────

  /** 通行證的有效時間，和 firestore.rules 裡的數字是一對 */
  var SESSION_MS = 12 * 60 * 60 * 1000;

  // 交作品頁會把座號、姓名記在這台裝置（見 submit.js）。離開、或通行證失效時要一起清掉，下一個人才不會看到
  function forgetMe() {
    try { localStorage.removeItem('arcade:me'); } catch (e) {}
  }

  /** 把通行證和代碼存根都刪掉（兩份是一對，見 firestore.rules 的說明） */
  async function dropSession(uid) {
    var ref = db.doc('sessions/' + uid);
    var batch = db.batch();
    batch.delete(ref);
    batch.delete(ref.collection('secret').doc('code'));
    await batch.commit();
  }

  /**
   * 目前的通行證；沒有、過期了、或代碼已被老師重設，就回傳 null。
   * 過期或失效的會順手清掉：留在這台電腦上的身分，不該給下一個坐到這裡的人接著用。
   */
  async function getSession() {
    var u = await currentUser();
    if (!u) return null;
    var s = await db.doc('sessions/' + u.uid).get();
    if (!s.exists) return null;
    var d = s.data();
    var at = d.at && d.at.toMillis ? d.at.toMillis() : 0;
    var live = Date.now() - at <= SESSION_MS;
    if (live) {
      // 代碼有沒有被老師重設，這裡沒辦法直接查（代碼不放在網頁讀得到的地方）。
      // 改成讀自己的班級：通行證有效才讀得到，被拒絕就是失效了
      try {
        await db.doc('classes/' + d.classId).get();
      } catch (e) {
        if (!e || e.code !== 'permission-denied') throw e;
        live = false;
      }
    }
    if (live) return d;
    forgetMe();
    try {
      // 每人一組：身分跟著代碼走，匿名身分留著沒有用，整個丟掉。
      // 全班共用：身分是「這個瀏覽器＋這個班」，匿名身分要留著，同一個人重新輸入代碼才找得回自己交的作品
      if (d.kind === 'person') await leave(); else await dropSession(u.uid);
    } catch (e) { /* 清不掉也沒關係：失效的通行證本來就什麼都做不了 */ }
    return null;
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
      classId: d.classId, cls: d.cls, kind: d.kind, seat: d.seat,
      // 每人一組：身分是「班級＋座號」，不跟著代碼走，老師重設代碼後還是同一個人。
      // 全班共用：身分是「這個瀏覽器＋這個班」，同一台電腦換別班的人來用，互相看不到
      key: d.kind === 'person' ? 'p_' + d.classId + '_' + d.seat : 'u_' + u.uid + '_' + d.classId,
      at: FV.serverTimestamp()
    };
    // 通行證建立之後不能改，所以先把舊的交出去，再把通行證和代碼存根一起建立。
    // 代碼只在這裡寫進存根，之後這個網頁（和任何人）都讀不回來
    await dropSession(u.uid);
    var ref = db.doc('sessions/' + u.uid);
    var batch = db.batch();
    batch.set(ref, sess);
    batch.set(ref.collection('secret').doc('code'), { code: code });
    await batch.commit();
    return sess;
  }

  /**
   * 離開：交出通行證。學生用的匿名身分也一起丟掉，
   * 這樣下一個用這台電腦的人會是全新的身分，看不到前一個人的東西。
   * （老師如果在同一個瀏覽器試用學生的流程，不會因此被登出。）
   */
  async function leave() {
    forgetMe();
    var u = await currentUser();
    if (!u) return;
    try { await dropSession(u.uid); } catch (e) { /* 已經沒有了也算離開 */ }
    if (u.isAnonymous) await auth.signOut();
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
    readFile: readFile, inspectFile: inspectFile, range: range, trial: trial, vet: vet,
    getSession: getSession, join: join, leave: leave, forgetMe: forgetMe, readSite: readSite,
    $: $, el: el, toast: toast, now: now
  };
})();
