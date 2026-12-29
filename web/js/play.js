/*
 * 試玩頁。
 *   play.html?id=007      已上架的作品（任何人）
 *   play.html?sub=…       學生交來、還沒上架的作品（只有作者本人和老師看得到）
 *
 * 遊戲是學生交來的程式，不能信任，所以關在隔離區（sandbox，而且不給 allow-same-origin）裡執行：
 * 它碰不到這個網站的登入狀態、資料庫和別的遊戲的存檔，也不能把整個頁面帶去別的網址。
 * 這一頁是隔離區的外層，所以這裡不放任何多餘的功能。
 */
(function () {
  'use strict';
  var C = window.ArcadeCore, A = window.Arcade;
  var $ = A.$;

  var params = new URLSearchParams(location.search);
  var gameId = params.get('id');
  var subId = params.get('sub');
  var frame = null;
  var html = '';
  var saveKey = '';
  var saveId = '';

  function fail(title, text, link) {
    $('title').textContent = title;
    var msg = $('msg');
    msg.textContent = '';
    var p = document.createElement('p');
    p.textContent = text;
    if (link) {
      p.appendChild(document.createElement('br'));
      var a = document.createElement('a');
      a.href = 'index.html';
      a.textContent = '回到大廳';
      p.appendChild(a);
    }
    msg.appendChild(p);
    msg.hidden = false;
  }

  function loadSave() {
    try {
      var d = JSON.parse(localStorage.getItem(saveKey) || '{}');
      return d && typeof d === 'object' && !Array.isArray(d) ? d : {};
    } catch (e) { return {}; }
  }

  function start() {
    if (frame) frame.remove();
    frame = document.createElement('iframe');
    frame.title = $('title').textContent;
    // 沒有 allow-same-origin：遊戲的網域是獨立的，讀不到這個網站的任何資料
    // 沒有 allow-top-navigation、allow-popups：不能把頁面帶走，也不能另開視窗
    frame.setAttribute('sandbox', 'allow-scripts allow-modals allow-pointer-lock allow-forms');
    frame.setAttribute('allow', 'fullscreen; autoplay; gamepad');
    frame.srcdoc = C.wrapGame(html, saveId, loadSave(), location.origin);
    // 鍵盤操作的遊戲要先讓遊戲畫面取得焦點，按鍵才收得到
    frame.addEventListener('load', function () { try { frame.focus(); } catch (e) {} });
    $('msg').hidden = true;
    document.body.appendChild(frame);
  }

  // 遊戲的存檔由這一頁代為保存。只收自己那個遊戲框送來、格式和大小都合格的內容
  window.addEventListener('message', function (e) {
    if (!frame || e.source !== frame.contentWindow) return;
    var text = C.acceptSave(e.data, saveId);
    if (text === null) return;
    try { localStorage.setItem(saveKey, text); } catch (err) { /* 存不下就算了，不影響遊玩 */ }
  });

  $('restart').addEventListener('click', start);
  $('full').addEventListener('click', function () {
    if (!frame) return;
    var f = frame.requestFullscreen || frame.webkitRequestFullscreen;
    if (f) f.call(frame);
  });

  async function loadPublishedGame() {
    var site = await A.readSite();
    var game = null;
    (site.games || []).forEach(function (g) { if (g.id === gameId) game = g; });
    if (!game) { fail('找不到這個作品', '這個作品可能已經下架。', true); return null; }
    document.title = game.title + '｜遊戲大廳';
    $('title').textContent = game.title;
    $('by').textContent = [game.cls, game.author].filter(Boolean).join('　');
    saveId = game.id;
    return A.loadPublished(game);
  }

  async function loadPreview() {
    // 預覽通常是嵌在老師頁或交作品頁裡看的，不需要「回大廳」
    $('back').hidden = true;
    $('previewTag').hidden = false;
    var user = await A.currentUser();
    if (!user) { fail('無法預覽', '請先登入（老師），或在交作品頁輸入代碼（作者本人）。'); return null; }
    var s = await A.db.doc('submissions/' + subId).get();
    if (!s.exists) { fail('找不到這個作品', '這份作品可能已經被刪除。'); return null; }
    var sub = s.data();
    if (sub.status === 'uploading') { fail(sub.title || '作品', '這份作品還在上傳中，等上傳完成再預覽。'); return null; }
    document.title = sub.title + '｜預覽';
    $('title').textContent = sub.title;
    $('by').textContent = sub.cls + '　' + sub.seat + ' 號';
    // 預覽時的存檔和正式上架後分開放，才不會互相影響
    saveId = 'preview:' + subId;
    return A.loadSubmission(subId, sub);
  }

  (async function () {
    if (!gameId && !subId) { fail('找不到這個作品', '網址不完整。', true); return; }
    try {
      var bytes = subId ? await loadPreview() : await loadPublishedGame();
      if (!bytes) return;
      html = C.decodeHtml(bytes);
      saveKey = 'arcade:save:' + saveId;
      $('restart').hidden = false;
      $('full').hidden = false;
      start();
    } catch (e) {
      fail('載入失敗', e && e.code === 'permission-denied' ? '你沒有權限看這份作品。' : A.explain(e), !subId);
    }
  })();
})();
