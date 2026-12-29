/*
 * 自動檢查頁：把作品放進隔離區實際開幾秒，回報觀察到的行為。
 *
 * 交作品頁和老師頁的安全設定不准執行「寫在網頁裡的程式」，作品在那兩頁跑不起來，
 * 所以它們用一個小框載入這一頁，把檔案內容交過來，等這裡回報。
 * 這一頁不連資料庫、不讀登入狀態，只接受同一個網站的上層頁面交來的內容。
 */
(function () {
  'use strict';
  var C = window.ArcadeCore;

  var TICK = 500;           // 每半秒看一次
  var START_TICKS = 12;     // 6 秒內連「開始執行」的訊號都沒有：算卡住
  var RUN_TICKS = 13;       // 開始執行後觀察 6.5 秒
  var FROZEN_TICKS = 8;     // 連續 4 秒沒有心跳：算卡住
  var FLOOD = 3000;         // 試跑期間最多收這麼多則訊息，超過就是故意灌訊息
  var HOSTNAME = /^[a-z0-9.-]{1,253}$/;

  function run(html) {
    return new Promise(function (resolve) {
      var flags = {}, net = {};
      var started = false, beat = false, waited = 0, ticks = 0, missed = 0, done = false;

      // 這一次試跑的暗號：守門程式打招呼時要帶著才認（作品自己不知道暗號，假裝不了）
      var key = C.newKey();
      var port = null, got = 0;
      var frame = document.createElement('iframe');
      frame.title = '試跑中的作品';
      frame.setAttribute('sandbox', C.SANDBOX);
      frame.srcdoc = C.wrapGame(html, { id: 'trial', saved: {}, origin: location.origin, trial: true, key: key });

      // 守門程式從專用通道送來的訊息（原因見 core.js 的守門程式）
      function onGuard(d) {
        if (done || !d) return;
        if (++got > FLOOD) { flags.flood = true; finish(); return; }
        if (d.arcade === 'beat') beat = true;
        else if (d.arcade === 'flag') {
          // 連去哪裡會顯示在老師的畫面上，所以只收長得像網站名稱的；不然作品可以塞任意的句子進去
          if ((d.code === 'net' || d.code === 'leak') && typeof d.detail === 'string' && HOSTNAME.test(d.detail)) net[d.detail] = true;
          else if (d.code === 'dialogs' || d.code === 'frames') flags[d.code] = true;
        }
      }

      // 一般的訊息只認帶著暗號的招呼；之後都只從它交出來的專用通道收
      function onMessage(e) {
        if (e.source !== frame.contentWindow || !e.data) return;
        var d = e.data;
        if (d.arcade !== 'hello' || d.k !== key || !e.ports || !e.ports[0]) return;
        started = true;
        beat = true;
        if (port) port.onmessage = null;
        port = e.ports[0];
        port.onmessage = function (m) { if (this === port) onGuard(m.data); };
      }

      // 作品想把自己的畫面換成別的網頁時，瀏覽器會照這一頁的框架限制擋下，並在這裡留下紀錄
      function onViolation(e) {
        if (/^(frame|child)-src/.test(e.effectiveDirective || e.violatedDirective || '')) flags.navigate = true;
      }

      function finish() {
        if (done) return;
        done = true;
        clearInterval(timer);
        if (port) { port.onmessage = null; try { port.close(); } catch (e) {} }
        window.removeEventListener('message', onMessage);
        document.removeEventListener('securitypolicyviolation', onViolation);
        frame.remove();
        resolve({ flags: Object.keys(flags), net: Object.keys(net) });
      }

      // 用「看了幾次」來算時間，不用時鐘：這一頁自己被拖慢時，次數也會跟著變慢，不會冤枉作品
      var timer = setInterval(function () {
        if (!started) {
          if (++waited >= START_TICKS) { flags.frozen = true; finish(); }
          return;
        }
        ticks++;
        missed = beat ? 0 : missed + 1;
        beat = false;
        if (missed >= FROZEN_TICKS) { flags.frozen = true; finish(); return; }
        if (flags.navigate || ticks >= RUN_TICKS) finish();
      }, TICK);

      window.addEventListener('message', onMessage);
      document.addEventListener('securitypolicyviolation', onViolation);
      document.body.appendChild(frame);
    });
  }

  var busy = false;
  window.addEventListener('message', function (e) {
    if (e.source !== window.parent || e.origin !== location.origin) return;
    if (!e.data || e.data.arcade !== 'check' || typeof e.data.html !== 'string' || busy) return;
    busy = true;
    run(e.data.html).then(function (r) {
      window.parent.postMessage({ arcade: 'checked', flags: r.flags, net: r.net }, location.origin);
    });
  });

  if (window.parent !== window) window.parent.postMessage({ arcade: 'check-ready' }, location.origin);
})();
