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

  // 作品裡的守門程式每秒會報一次平安。連續這麼多秒沒有消息，就當作它卡死了
  var FREEZE_TICKS = 8;
  // 連第一聲招呼都還沒收到時多等一下（很大的作品光是讀進來就要一點時間）
  var START_TICKS = 15;
  var watch = null, beat = false, missed = 0, dialogOpen = false;
  var link = null;          // 作品交過來的專用通道
  var connected = false;    // 收到過招呼了沒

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

  /** 把作品停掉（整個移除），並說明原因。按「重新開始」可以再開一次 */
  function unlink() {
    if (link) { link.onmessage = null; try { link.close(); } catch (e) {} }
    link = null;
    connected = false;
  }

  function halt(text) {
    clearInterval(watch);
    unlink();
    if (frame) { frame.remove(); frame = null; }
    var msg = $('msg');
    msg.textContent = '';
    msg.appendChild(A.el('p', '', text));
    msg.hidden = false;
  }

  function note(text) {
    $('notice').textContent = text;
    $('notice').hidden = false;
  }

  // 用「看了幾次」來算，不用時鐘：這一頁自己被拖慢、或分頁在背景時，不會冤枉作品
  function tick() {
    if (!frame) return;
    if (beat || dialogOpen || document.hidden) { beat = false; missed = 0; return; }
    // 還沒收到招呼：作品的第一段程式還沒跑完。可能是一開始就卡死，也可能只是一開始就跳出對話框
    // （這時候它還來不及交出專用通道）。對話框開著時這一頁會失去焦點，所以沒有焦點就先不算
    if (!connected && !document.hasFocus()) { missed = 0; return; }
    if (++missed >= (connected ? FREEZE_TICKS : START_TICKS)) halt('這個作品沒有回應，已經停止。可能是程式卡在跑不完的迴圈，或一次用掉太多記憶體。');
  }

  function start() {
    clearInterval(watch);
    unlink();
    if (frame) frame.remove();
    frame = document.createElement('iframe');
    frame.title = $('title').textContent;
    frame.setAttribute('sandbox', C.SANDBOX);
    frame.setAttribute('allow', 'fullscreen; autoplay; gamepad');
    // 作品的最前面會加上連線限制和守門程式（見 core.js 的 wrapGame）
    frame.srcdoc = C.wrapGame(html, { id: saveId, saved: loadSave(), origin: location.origin });
    // 鍵盤操作的遊戲要先讓遊戲畫面取得焦點，按鍵才收得到
    frame.addEventListener('load', function () { try { frame.focus(); } catch (e) {} });
    $('msg').hidden = true;
    $('notice').hidden = true;
    beat = true; missed = 0; dialogOpen = false;
    watch = setInterval(tick, 1000);
    document.body.appendChild(frame);
  }

  // 只收自己那個遊戲框送來的訊息
  window.addEventListener('message', function (e) {
    if (!frame || e.source !== frame.contentWindow || !e.data) return;
    var d = e.data;
    if (d.arcade === 'hello') {
      // 作品自己重新整理時會再打一次招呼、換一條新的通道
      unlink();
      connected = true;
      beat = true;
      dialogOpen = false;
      if (e.ports && e.ports[0]) {
        link = e.ports[0];
        link.onmessage = function (m) {
          var x = m.data;
          if (this !== link || !x) return;
          if (x.arcade === 'beat') beat = true;
          // 對話框開著的時候作品是停住的，不算卡死
          else if (x.arcade === 'dialog') { dialogOpen = x.open === true; beat = true; }
        };
      }
      return;
    }
    if (d.arcade === 'beat') { beat = true; return; }   // 沒有專用通道的舊瀏覽器才會走這裡
    if (d.arcade === 'dialog') { dialogOpen = d.open === true; beat = true; return; }
    if (d.arcade === 'flag') {
      if (d.code === 'frames') halt('這個作品不斷產生內嵌的網頁，已經停止。');
      else if (d.code === 'dialogs') note('對話框太多，已停用');
      return;   // 被擋下的連線（net）不用處理，擋下就好
    }
    // 遊戲的存檔由這一頁代為保存，格式和大小都合格才收
    var text = C.acceptSave(d, saveId);
    if (text === null) return;
    try { localStorage.setItem(saveKey, text); } catch (err) { /* 存不下就算了，不影響遊玩 */ }
  });

  // 作品想把自己的畫面換成別的網頁：瀏覽器已經照這一頁的框架限制擋下了，這裡把它停掉並說明
  document.addEventListener('securitypolicyviolation', function (e) {
    if (frame && /^(frame|child)-src/.test(e.effectiveDirective || e.violatedDirective || '')) {
      halt('這個作品想把畫面換成別的網頁，已經停止。');
    }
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
    // 老師頁開預覽時會指定版次。學生如果在這之間重新上傳，不能讓老師以為看到的是原本那一版
    var rev = params.get('rev');
    if (rev && String(sub.rev) !== rev) {
      fail('這份作品剛剛被重新上傳', '你要看的是第 ' + rev + ' 版，現在已經是第 ' + sub.rev + ' 版。請關掉預覽，按「重新整理」後再看一次。');
      return null;
    }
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
