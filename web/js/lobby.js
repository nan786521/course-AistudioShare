/* 大廳：列出已上架作品；投票開放時可以投票 */
(function () {
  'use strict';
  var C = window.ArcadeCore, A = window.Arcade;
  var $ = A.$, el = A.el;

  var site = null;
  var games = [];
  var voting = C.normalizeVoting(null);
  var state = { q: '', cls: '' };
  var session = null;       // 通行證（投票才需要）
  var ballot = [];          // 這一輪我投給哪些作品
  var saving = false;

  // 亂數排序的種子：每位訪客不同，作品不會因為編號排前面就比較多人玩；
  // 同一次瀏覽內固定，從試玩頁回到大廳時順序才不會變
  function loadSeed() {
    var fresh = String(Math.random()).slice(2);
    try {
      var s = sessionStorage.getItem('arcade-lobby:seed');
      if (!s) { s = fresh; sessionStorage.setItem('arcade-lobby:seed', s); }
      return s;
    } catch (e) { return fresh; }
  }
  var seed = loadSeed();

  function card(g) {
    var box = el('article', 'card');
    var a = el('a', 'card-link');
    a.href = 'play.html?id=' + encodeURIComponent(g.id);

    var th = el('div', 'thumb');
    var hue = C.hueOf(g.id);
    th.style.background = 'linear-gradient(135deg, hsl(' + hue + ' 65% 48%), hsl(' + ((hue + 40) % 360) + ' 70% 38%))';
    th.textContent = Array.from(g.title || '?')[0];
    th.setAttribute('aria-hidden', 'true');
    a.appendChild(th);

    var body = el('div', 'body');
    body.appendChild(el('h2', 'title', g.title));
    var meta = el('div', 'meta');
    if (g.cls) meta.appendChild(el('span', 'badge', g.cls));
    if (g.author) meta.appendChild(el('span', '', g.author));
    body.appendChild(meta);
    if (g.desc) body.appendChild(el('p', 'desc', g.desc));
    body.appendChild(el('div', 'no', 'No. ' + g.id));
    a.appendChild(body);
    box.appendChild(a);

    if (voting.open || voting.show) {
      var foot = el('div', 'card-foot');
      if (voting.show) foot.appendChild(el('span', 'votes', (voting.results[g.id] || 0) + ' 票'));
      if (voting.open) {
        var on = ballot.indexOf(g.id) >= 0;
        var b = el('button', 'btn small vote', on ? '已投票（按一下取消）' : '投這個一票');
        b.type = 'button';
        b.setAttribute('aria-pressed', on ? 'true' : 'false');
        b.dataset.id = g.id;
        b.addEventListener('click', function () { toggleVote(g.id); });
        foot.appendChild(b);
      }
      box.appendChild(foot);
    }
    return box;
  }

  function render() {
    var q = state.q.trim().toLowerCase();
    var list = games.filter(function (g) {
      if (state.cls && g.cls !== state.cls) return false;
      if (!q) return true;
      return ((g.title || '') + ' ' + (g.author || '') + ' ' + (g.desc || '') + ' ' + g.id).toLowerCase().indexOf(q) >= 0;
    });
    list = C.sortGames(list, site, seed);

    var grid = $('grid'), empty = $('empty');
    grid.textContent = '';
    list.forEach(function (g) { grid.appendChild(card(g)); });
    $('count').textContent = list.length === games.length ? '共 ' + games.length + ' 個作品' : list.length + ' / ' + games.length + ' 個作品';
    empty.hidden = list.length > 0;
    if (!list.length) empty.textContent = games.length ? '找不到符合的作品，換個關鍵字試試。' : '目前還沒有作品上架。';
    renderVoteBar();
  }

  function renderChips() {
    var box = $('classes');
    var classes = [];
    games.forEach(function (g) { if (g.cls && classes.indexOf(g.cls) < 0) classes.push(g.cls); });
    classes.sort(function (a, b) { return a.localeCompare(b, 'zh-Hant'); });
    if (classes.length < 2) return;
    [''].concat(classes).forEach(function (c) {
      var b = el('button', 'chip', c || '全部');
      b.type = 'button';
      b.setAttribute('aria-pressed', c === '' ? 'true' : 'false');
      b.addEventListener('click', function () {
        state.cls = c;
        Array.prototype.forEach.call(box.children, function (x) { x.setAttribute('aria-pressed', x === b ? 'true' : 'false'); });
        render();
      });
      box.appendChild(b);
    });
  }

  // ───────── 投票 ─────────

  function renderVoteBar() {
    var bar = $('voteBar');
    if (!voting.open && !voting.show) { bar.hidden = true; return; }
    bar.hidden = false;
    var text = '';
    if (voting.show) text = '投票結果已公布，共 ' + voting.voters + ' 人投票。';
    if (voting.open) {
      var left = voting.max - ballot.length;
      text += (text ? '　' : '') + '投票進行中，每人 ' + voting.max + ' 票。';
      if (session && left < 0) text += '你已投 ' + ballot.length + ' 票，比現在的票數多：只有先投的 ' + voting.max + ' 票會算，可以取消幾票來調整。';
      else if (session) text += '你已投 ' + ballot.length + ' 票' + (left > 0 ? '，還有 ' + left + ' 票。' : '，票已用完。');
    }
    $('voteText').textContent = text;
    $('voteJoin').hidden = !(voting.open && !session);
    $('voteLeave').hidden = !(voting.open && session);
  }

  async function loadBallot() {
    session = await A.getSession();
    ballot = [];
    if (!session) return;
    var v = await A.db.doc('votes/' + session.key).get().catch(function () { return null; });
    if (v && v.exists && v.data().round === voting.round) {
      ballot = (v.data().games || []).filter(function (id) { return site.ids.indexOf(id) >= 0; });
    }
  }

  function askCode() {
    $('codeErr').hidden = true;
    $('codeInput').value = '';
    $('codeDlg').showModal();
    $('codeInput').focus();
  }

  async function toggleVote(id) {
    if (saving) return;
    // 剛開頁面時，「這台裝置之前輸入過代碼沒有」還在讀。這時候就按投票的話先等它讀完，
    // 不然會把輸入過代碼的人當成沒輸入過，又問一次
    if (ballotLoading) { try { await ballotLoading; } catch (e) { /* 讀不到就當作還沒輸入過 */ } }
    if (saving) return;
    if (!session) { pendingVote = id; askCode(); return; }
    var next = ballot.slice();
    var at = next.indexOf(id);
    if (at >= 0) next.splice(at, 1);
    else {
      if (next.length >= voting.max) { A.toast('你的 ' + voting.max + ' 票已經用完了，要先取消一票才能改投。'); return; }
      next.push(id);
    }
    saving = true;
    try {
      await A.db.doc('votes/' + session.key).set({ round: voting.round, games: next, classId: session.classId, at: A.FV.serverTimestamp() });
      ballot = next;
      A.toast(at >= 0 ? '已取消這一票' : '已投票');
    } catch (e) {
      A.toast(e && e.code === 'permission-denied' ? '投票沒有成功：老師可能已經關閉投票、代碼已更換，或距離上次輸入代碼超過 12 小時。請重新整理頁面。' : A.explain(e));
    }
    saving = false;
    render();
  }

  var pendingVote = null;   // 還沒輸入代碼就按了投票：輸入完接著投
  var ballotLoading = null; // 剛開頁面、還在讀票單時是一個 Promise，讀完就清掉

  $('voteJoin').addEventListener('click', function () { pendingVote = null; askCode(); });
  // 共用的電腦：投完票按離開，下一個人要輸入自己的代碼才能投
  $('voteLeave').addEventListener('click', async function () {
    if (!confirm('要離開嗎？\n\n已經投的票會保留。下一個用這台電腦的人要輸入自己的代碼才能投票。')) return;
    try { await A.leave(); } catch (e) { /* 離不開就當作沒按 */ }
    try { await loadBallot(); } catch (e) { session = null; ballot = []; }
    render();
  });
  $('codeCancel').addEventListener('click', function () { pendingVote = null; $('codeDlg').close(); });
  $('codeForm').addEventListener('submit', async function (e) {
    e.preventDefault();
    var ok = $('codeOk');
    ok.disabled = true;
    try {
      await A.join($('codeInput').value);
      await loadBallot();
      $('codeDlg').close();
      render();
      var id = pendingVote;
      pendingVote = null;
      if (id && ballot.indexOf(id) < 0) await toggleVote(id);
    } catch (err) {
      $('codeErr').textContent = A.explain(err);
      $('codeErr').hidden = false;
    }
    ok.disabled = false;
  });

  $('q').addEventListener('input', function (e) { state.q = e.target.value; render(); });

  // ───────── 載入 ─────────

  (async function () {
    try {
      site = await A.readSite();
    } catch (e) {
      $('empty').hidden = false;
      $('empty').textContent = '作品清單載入失敗。' + A.explain(e);
      return;
    }
    games = site.games || [];
    voting = C.normalizeVoting(site.voting);

    // 遮蔽中（例如投票期間）清單裡本來就沒有作者資料，這裡只是告訴同學不是漏掉
    if (site.mask === 'author' || site.mask === 'all') {
      $('maskNote').textContent = site.mask === 'all' ? '目前不顯示作者與班級。' : '目前不顯示作者。';
      $('maskNote').hidden = false;
    }
    renderChips();
    render();
    // 之前在這台裝置輸入過代碼的話，把已經投的票顯示出來
    if (voting.open) {
      ballotLoading = loadBallot();
      try { await ballotLoading; } catch (e) { /* 讀不到就當作還沒投 */ }
      ballotLoading = null;
      render();
    }
  })();
})();
