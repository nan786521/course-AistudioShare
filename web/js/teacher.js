/*
 * 老師管理頁：審核學生作品、管理已上架作品、班級與代碼、大廳顯示與投票。
 * 這一頁做的每件事，資料庫的安全規則都會再檢查一次是不是老師，所以就算有人照著改網頁也改不了資料。
 */
(function () {
  'use strict';
  var C = window.ArcadeCore, A = window.Arcade;
  var $ = A.$, el = A.el, db = A.db, FV = A.FV;

  var me = null;
  var site = C.buildSite({}, [], '');
  var games = [];        // 已上架作品的完整資料（含姓名座號，只有老師讀得到）
  var subs = [];         // 學生交來的作品
  var classes = [];
  var codes = [];        // 所有代碼（文件編號就是代碼）
  var quota = {};        // 班級編號 → 收件計數
  var shown = {};        // 哪些班的代碼表是展開的
  var busy = false;
  var lastTally = null;
  var previewed = {};    // 這次登入期間，每份學生作品預覽過的是哪一版：{ rev 第幾版, born 這一筆是什麼時候建立的 }
  var lastActive = Date.now();

  // 上一次是怎麼離開管理畫面的（idle 閒置太久、reopened 關掉的分頁又被打開、logout 自己按登出）。
  // 登出後會整頁重新載入，所以用分頁的暫存空間把原因帶到重新載入之後
  var WHY_KEY = 'arcade:why', LEFT_KEY = 'arcade:left';
  function stash(k, v) { try { if (v == null) sessionStorage.removeItem(k); else sessionStorage.setItem(k, v); } catch (e) {} }
  function unstash(k) { try { var v = sessionStorage.getItem(k); sessionStorage.removeItem(k); return v; } catch (e) { return null; } }
  var why = unstash(WHY_KEY) || '';
  // 分頁關掉後，瀏覽器的「重新開啟關閉的分頁」會連登入狀態一起還原。
  // 離開這一頁時記下時間；再載入時如果隔了一段時間，就是被還原的（重新整理只隔一兩秒），要重新登入
  var REOPEN_MS = 30 * 1000;
  var leftAt = Number(unstash(LEFT_KEY)) || 0;
  var reopened = leftAt > 0 && Date.now() - leftAt > REOPEN_MS;
  window.addEventListener('pagehide', function () { stash(LEFT_KEY, String(Date.now())); });

  // 太久沒操作就自動登出：教室的電腦常常是共用的，老師離開座位後不能一直停在管理畫面
  var IDLE_MS = 30 * 60 * 1000;

  var MASK_TEXT = { none: '正常顯示', author: '遮蔽作者', all: '遮蔽作者與班級' };
  var SORT_TEXT = { random: '亂數', title: '依名稱' };
  var STATUS = { uploading: ['未傳完', 'warn'], pending: ['等待審核', ''], approved: ['已上架', 'ok'], rejected: ['已退回', 'bad'] };
  var MODE_TEXT = { class: '全班共用一組代碼', person: '每人一組代碼' };

  // ───────── 小工具 ─────────

  function rows(snap) {
    return snap.docs.map(function (d) { var v = d.data(); v.id = d.id; return v; });
  }

  /** 執行一個動作：同時間只跑一個，出錯就用提示顯示原因 */
  async function run(fn) {
    if (busy) { A.toast('上一個動作還在進行，請稍候。'); return; }
    busy = true;
    document.body.setAttribute('aria-busy', 'true');
    try { await fn(); } catch (e) { if (!(e && e.friendly)) console.error(e); A.toast(A.explain(e)); }
    busy = false;
    document.body.removeAttribute('aria-busy');
  }

  function fmtTime(t) {
    if (!t) return '';
    var d = t.toDate ? t.toDate() : new Date(t);
    if (isNaN(d)) return '';
    var p = function (n) { return n < 10 ? '0' + n : String(n); };
    return d.getFullYear() + '/' + p(d.getMonth() + 1) + '/' + p(d.getDate()) + ' ' + p(d.getHours()) + ':' + p(d.getMinutes());
  }

  function button(text, cls, fn) {
    var b = el('button', 'btn small' + (cls ? ' ' + cls : ''), text);
    b.type = 'button';
    b.addEventListener('click', fn);
    return b;
  }

  function showErrors(box, list) {
    box.textContent = '';
    list.forEach(function (t) { box.appendChild(el('p', 'err', t)); });
  }

  function authorLine(e) {
    return e.mode === 'real' ? '顯示本名' : '顯示暱稱「' + (e.nick || '') + '」';
  }

  /**
   * 學生填的文字要放進確認視窗前，先變成一行。
   * 名稱裡可以有換行（資料庫只檢查長度），原樣放進去的話，可以在視窗裡排出一段像是系統說的假訊息。
   */
  function oneLine(s) {
    return String(s == null ? '' : s).replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g, ' ').trim();
  }

  // ───────── 讀取與儲存 ─────────
  //
  // 免費方案一天只能讀 5 萬筆資料。全部重讀一遍（loadAll）要讀「作品數＋交件數＋代碼數」那麼多筆，
  // 所以只在開啟這一頁和按「重新整理」時做；平常每做完一個動作，只重讀有變動的那幾筆
  // （saveSite、refreshSubs、refreshClass），讀取筆數才不會跟著作品越積越多。

  function byName(a, b) { return a.name.localeCompare(b.name, 'zh-Hant'); }

  function withId(d) {
    if (!d.exists) return null;
    var v = d.data();
    v.id = d.id;
    return v;
  }

  async function loadAll() {
    var r = await Promise.all([
      A.readSite(), db.collection('games').get(), db.collection('submissions').get(),
      db.collection('classes').get(), db.collection('codes').get(), db.collection('quota').get()
    ]);
    site = r[0];
    games = rows(r[1]);
    subs = rows(r[2]);
    classes = rows(r[3]).sort(byName);
    codes = rows(r[4]);
    quota = {};
    rows(r[5]).forEach(function (q) { quota[q.id] = q.n || 0; });
    await fixQuota();
    // 公開清單平常只更新有變動的那一筆，這裡趁全部作品都讀進來了對一次帳：
    // 和實際的作品不一致（例如上次做到一半就關掉分頁）就整份重算
    if (!C.sameGames(site, C.buildSite(site, games, ''))) await saveSite(null, null, games);
    renderAll();
  }

  /**
   * 只重讀有變動的交件：ids 指定的那幾筆，加上所有「等待審核」的
   * （學生隨時會交新的進來，老師做完一個動作就該看到）。
   * 已經處理過的舊交件不會自己變，不用重讀。
   */
  async function refreshSubs(ids) {
    ids = (ids || []).filter(Boolean);
    var r = await Promise.all([db.collection('submissions').where('status', '==', 'pending').get()]
      .concat(ids.map(function (id) { return db.doc('submissions/' + id).get(); })));
    var fresh = {};     // 編號 → 最新的內容；已經不存在的是 null
    rows(r[0]).forEach(function (s) { fresh[s.id] = s; });
    r.slice(1).forEach(function (d) { fresh[d.id] = withId(d); });
    // 畫面上還在等審核、這次卻沒查到的：學生正在重新上傳，或已經在別的地方被處理掉，個別確認
    var gone = subs.filter(function (s) { return s.status === 'pending' && !(s.id in fresh); });
    var again = await Promise.all(gone.map(function (s) { return db.doc('submissions/' + s.id).get(); }));
    again.forEach(function (d) { fresh[d.id] = withId(d); });
    subs = subs.filter(function (s) { return !(s.id in fresh); });
    Object.keys(fresh).forEach(function (id) { if (fresh[id]) subs.push(fresh[id]); });
  }

  /** 只重讀一個班；withCodes 是 true 的話連它的代碼一起。其他班不動 */
  async function refreshClass(id, withCodes) {
    var r = await Promise.all([
      db.doc('classes/' + id).get(),
      withCodes ? db.collection('codes').where('classId', '==', id).get() : null
    ]);
    var c = withId(r[0]);
    classes = classes.filter(function (x) { return x.id !== id; });
    if (c) {
      classes.push(c);
      classes.sort(byName);
      if (quota[id] == null) quota[id] = 0;
    } else {
      delete quota[id];
    }
    if (r[1]) codes = codes.filter(function (x) { return x.classId !== id; }).concat(rows(r[1]));
  }

  // 收件計數如果和實際件數不一樣（例如學生上傳到一半失敗），以實際件數為準
  async function fixQuota() {
    var fixes = [];
    classes.forEach(function (c) {
      var real = subs.filter(function (s) { return s.classId === c.id; }).length;
      if (quota[c.id] !== real) {
        quota[c.id] = real;
        fixes.push(db.doc('quota/' + c.id).set({ n: real, last: '' }));
      }
    });
    if (fixes.length) await Promise.all(fixes);
  }

  /**
   * 更新公開清單（大廳讀的那一份）。
   *
   * touched 是這次有變動的作品編號：只重讀這幾個作品，把它們在清單裡的那一筆換掉，其他的照舊。
   * 讀和寫在同一筆交易裡，所以兩台電腦同時操作不同的作品，也不會把對方的變更蓋掉。
   * change 可以修改設定（遮蔽、排序、投票）。
   *
   * 只有兩種情況要讀全部的作品來整份重算：改了遮蔽方式（每一筆都要重算，
   * 而且清單裡沒有被遮掉的作者與班級），或是公開清單還不存在。
   * 呼叫的人手上已經有剛讀回來的全部作品時，可以用 known 直接給，省掉重讀。
   */
  async function saveSite(change, touched, known) {
    var ids = touched || [];
    var all = known || null;
    var built, fresh;
    for (;;) {
      var needAll = false;
      await db.runTransaction(async function (tx) {
        needAll = false;
        built = null;
        fresh = [];
        var ref = db.doc('config/site');
        var cur = await tx.get(ref);
        var s = cur.exists ? cur.data() : null;
        var next = { mask: s ? s.mask : undefined, sort: s ? s.sort : undefined, voting: Object.assign({}, s ? s.voting : null) };
        if (change) change(next);
        if (all) {
          built = C.buildSite(next, all, A.now());
        } else if (!s || C.normalizeMask(next.mask) !== C.normalizeMask(s.mask)) {
          needAll = true;     // 交易裡不能查整個集合，先退出去讀完再來一次
          return;
        } else {
          for (var i = 0; i < ids.length; i++) {
            fresh.push({ id: ids[i], game: withId(await tx.get(db.doc('games/' + ids[i]))) });
          }
          built = C.patchSite(s, next, fresh, A.now());
        }
        tx.set(ref, built);
      });
      if (!needAll) break;
      all = rows(await db.collection('games').get());
    }
    site = built;
    if (all) {
      games = all;
    } else {
      fresh.forEach(function (c) {
        games = games.filter(function (g) { return g.id !== c.id; });
        if (c.game) games.push(c.game);
      });
    }
  }

  async function readStored(path, ids) {
    var snaps = await Promise.all(ids.map(function (id) { return db.doc(path + '/' + id).get(); }));
    return snaps.map(function (s) {
      if (!s.exists) throw A.userError('這份作品的內容不完整，請退回讓學生重新上傳。');
      return s.data().data.toUint8Array();
    });
  }

  /**
   * 把一份內容上架（新作品、學生交的更新版、老師換檔案都走這裡）。
   * 做法：先把新內容寫進去但不公開 → 一次切換（作品資料、內容公開、學生那份標成已上架）→ 更新公開清單 → 刪掉舊內容。
   * 中途失敗的話，大廳看到的還是舊的、完整的版本。
   */
  async function publish(o) {
    var gid = o.gameId || '';
    var old = null;
    if (gid) {
      var g = await db.doc('games/' + gid).get();
      if (g.exists) old = g.data(); else gid = '';
    }
    if (!gid) {
      // 取號：編號只增不減，刪掉的編號不會再用
      gid = await db.runTransaction(async function (tx) {
        var ref = db.doc('config/state');
        var st = await tx.get(ref);
        var n = (st.exists && st.data().nextId) || 1;
        tx.set(ref, { nextId: n + 1 });
        return C.padId(n);
      });
    }
    var rev = old ? (old.rev || 1) + 1 : 1;
    var online = old ? old.online !== false : true;
    var chunk = function (r, i) { return db.doc('games/' + gid + '/chunks/' + r + '_' + i); };
    var stamp = A.now();
    var f = o.fields;
    var meta = {
      id: gid, title: f.title, desc: f.desc || '', cls: f.cls, seat: f.seat, name: f.name, mode: f.mode, nick: f.nick || '',
      file: f.file || '', size: o.size, stored: o.stored, chunks: o.parts.length, enc: o.enc, rev: rev, online: online,
      added: old ? old.added : stamp, updated: stamp, subId: o.sub ? o.sub.id : ((old && old.subId) || '')
    };
    var written = [];
    try {
      for (var i = 0; i < o.parts.length; i++) {
        written.push(i);
        await chunk(rev, i).set({ data: A.FBlob.fromUint8Array(o.parts[i]), pub: false });
      }
      await db.runTransaction(async function (tx) {
        if (o.sub) {
          var sref = db.doc('submissions/' + o.sub.id);
          var cur = await tx.get(sref);
          var d = cur.exists ? cur.data() : null;
          // 連線不穩時這一段可能會重跑：如果上一次其實已經成功，就不用再做
          if (d && d.status === 'approved' && d.gameId === gid && d.rev === o.sub.rev) return;
          if (!d || d.status !== 'pending' || d.rev !== o.sub.rev) {
            throw A.userError('學生剛剛重新上傳了這份作品，這次沒有上架。請重新整理後再審一次。');
          }
          tx.update(sref, { status: 'approved', gameId: gid, note: '', updated: FV.serverTimestamp() });
        }
        tx.set(db.doc('games/' + gid), meta);
        for (var j = 0; j < o.parts.length; j++) tx.update(chunk(rev, j), { pub: online });
      });
    } catch (e) {
      // 沒有成功就把剛寫的內容收掉，不留下沒人管的資料
      await Promise.all(written.map(function (i) { return chunk(rev, i).delete().catch(function () {}); }));
      throw e;
    }
    await saveSite(null, [gid]);
    if (old) {
      try { await sweepChunks(gid, rev); } catch (e) {
        throw A.userError('No. ' + gid + ' 已經換成新內容，但舊內容沒有清乾淨。請按「重新整理」，再對它按一次「下架」和「重新上架」。');
      }
    }
    return gid;
  }

  /**
   * 把這個作品不是目前版本的內容清掉。
   * 不照「上一版有幾塊」去刪，而是實際列出來看：之前如果有哪一次沒清乾淨，這次會一起清掉，
   * 不然那些舊內容會一直留著、而且任何人都還讀得到。
   */
  async function sweepChunks(gid, rev) {
    var all = await db.collection('games/' + gid + '/chunks').get();
    var stale = all.docs.filter(function (d) { return d.id.indexOf(rev + '_') !== 0; });
    if (!stale.length) return;
    // 刪之前再確認一次現在的版本還是 rev。這段時間如果別的分頁或另一位老師換了檔案，
    // 剛才列出來「不是這一版」的內容裡就有新的那一版，刪下去作品就開不起來了
    await db.runTransaction(async function (tx) {
      var g = await tx.get(db.doc('games/' + gid));
      if (g.exists && g.data().rev !== rev) return;
      stale.forEach(function (d) { tx.delete(d.ref); });
    });
  }

  // ───────── 自動檢查（老師端） ─────────

  /** 通過檢查但有需要留意的地方（不是常見程式庫的外部網站、其他提醒）時，要老師看過再決定 */
  function needsLook(v) {
    return v.unknown.length > 0 || v.warn.length > 0;
  }

  /**
   * 自動檢查的結果要老師看過再決定時，用這個視窗問。老師按了確定才回傳 true。
   * 不用瀏覽器內建的確認視窗：內建的視窗內容一長就會被截掉，而這裡的重點是「會連到的每一個外部網站」都要讓老師看到，
   * 所以用自己的視窗，網站一個一行、可以捲動。
   * o：{ heading 標題, block 是不是連沒通過的原因一起列, outro 最後一段說明, ok 確定鈕的文字 }
   */
  var vetAnswer = null;
  function askVet(v, o) {
    $('vetTitle').textContent = o.heading;
    var body = $('vetBody');
    body.textContent = '';
    var list = function (items, cls) {
      var ul = el('ul', cls || '');
      items.forEach(function (t) { ul.appendChild(el('li', '', oneLine(t))); });
      body.appendChild(ul);
    };
    if (o.block && v.block.length) list(v.block);
    if (v.warn.length) {
      if (o.block && v.block.length) body.appendChild(el('p', '', '另外請留意：'));
      list(v.warn);
    }
    if (v.unknown.length) {
      body.appendChild(el('p', '', '會連到下面 ' + v.unknown.length + ' 個外部網站。作品可以和這些網站互傳資料，請確認每一個都是這個作品需要的：'));
      list(v.unknown, 'hosts');
    }
    if (v.known.length) body.appendChild(el('p', 'hint', '也會用到常見的程式庫或字型來源：' + v.known.join('、')));
    if (o.outro) body.appendChild(el('p', '', o.outro));
    $('vetOk').textContent = o.ok || '確定上架';
    return new Promise(function (resolve) {
      vetAnswer = resolve;
      $('vetDlg').showModal();
      $('vetCancel').focus();
    });
  }
  function closeVet(yes) {
    var answer = vetAnswer;
    vetAnswer = null;
    if ($('vetDlg').open) $('vetDlg').close();
    if (answer) answer(yes);
  }
  $('vetOk').addEventListener('click', function () { closeVet(true); });
  $('vetCancel').addEventListener('click', function () { closeVet(false); });
  // 按 Esc、或閒置登出時視窗被關掉：都當作取消
  $('vetDlg').addEventListener('close', function () { closeVet(false); });

  /**
   * 老師自己放上來的檔案（直接上架、換檔案）：一樣跑自動檢查，但由老師決定要不要照樣上架。
   * 學生交的作品不走這裡，沒通過就是不能上架。
   */
  async function teacherVet(html, title) {
    var v = await A.vet(html, true);
    var name = '《' + oneLine(title) + '》';
    if (!v.ok) {
      return askVet(v, { heading: name + '沒有通過自動檢查', block: true, ok: '仍然上架',
        outro: '學生交的話會被擋下。這是你自己放上來的檔案，可以自己決定：仍然要上架嗎？' });
    }
    if (needsLook(v)) return askVet(v, { heading: name + '通過自動檢查，請留意', ok: '確定上架' });
    return true;
  }

  // ───────── 待審作品 ─────────

  function renderSubs() {
    var all = $('subFilter').value === 'all';
    var list = subs.filter(function (s) { return all || s.status === 'pending'; });
    list.sort(function (a, b) {
      var ta = a.updated && a.updated.toMillis ? a.updated.toMillis() : 0;
      var tb = b.updated && b.updated.toMillis ? b.updated.toMillis() : 0;
      return ta - tb;   // 先交的先審
    });
    var ul = $('subs');
    ul.textContent = '';
    list.forEach(function (s) {
      var li = el('li', 'item');
      var info = el('div', 'grow');
      info.appendChild(el('div', 'name', s.title));
      var st = STATUS[s.status] || [s.status, ''];
      var line = el('div', 'small');
      line.appendChild(el('span', 'badge ' + st[1], st[0]));
      if (s.gameId && s.status !== 'approved') line.appendChild(el('span', 'badge', 'No. ' + s.gameId + ' 的更新版'));
      if (s.gameId && s.status === 'approved') line.appendChild(el('span', 'badge', 'No. ' + s.gameId));
      line.appendChild(document.createTextNode('　' + s.cls + '　' + s.seat + ' 號　' + s.name + '　' + authorLine(s)));
      info.appendChild(line);
      info.appendChild(el('div', 'small', C.formatSize(s.size) + '　第 ' + s.rev + ' 版　' + fmtTime(s.updated) + (s.file ? '　' + s.file : '')));
      if (s.desc) info.appendChild(el('div', 'small', '簡介：' + s.desc));
      if (s.status === 'rejected' && s.note) info.appendChild(el('div', 'small', '退回原因：' + s.note));
      li.appendChild(info);

      var acts = el('div', 'acts');
      if (s.status !== 'uploading') acts.appendChild(button('預覽', '', function () {
        previewed[s.id] = { rev: s.rev, born: bornAt(s) };
        openPreview(s.title, 'play.html?sub=' + encodeURIComponent(s.id) + '&rev=' + encodeURIComponent(s.rev));
      }));
      if (s.status === 'pending') {
        acts.appendChild(button('核准上架', 'primary', function () { run(function () { return approve(s); }); }));
        acts.appendChild(button('退回', '', function () { openReject(s); }));
      }
      acts.appendChild(button('刪除', 'danger', function () {
        var extra = s.status === 'approved' ? '\n\n已經上架的 No. ' + s.gameId + ' 不會受影響，要下架請到「已上架作品」。' : '';
        if (!confirm('確定要刪除 ' + oneLine(s.cls) + ' ' + s.seat + ' 號交的《' + oneLine(s.title) + '》嗎？\n\n學生那邊也會看不到這一筆，要重新交。' + extra)) return;
        run(async function () { await removeSub(s); await refreshSubs([s.id]); renderAll(); A.toast('已刪除'); });
      }));
      li.appendChild(acts);
      ul.appendChild(li);
    });
    var pending = subs.filter(function (s) { return s.status === 'pending'; }).length;
    $('nReview').textContent = pending ? '（' + pending + '）' : '';
    $('subsEmpty').hidden = list.length > 0;
    $('subsEmpty').textContent = all ? '還沒有學生交作品。' : '目前沒有等待審核的作品。';
  }

  /** 這一筆交件是什麼時候建立的。同一個編號刪掉再交，版次一樣是第 1 版，要靠這個才分得出不是同一份 */
  function bornAt(s) {
    return s.created && s.created.toMillis ? s.created.toMillis() : 0;
  }

  async function approve(sub) {
    var snap = await db.doc('submissions/' + sub.id).get();
    var s = snap.exists ? snap.data() : null;
    if (!s || s.status !== 'pending' || s.rev !== sub.rev) {
      await refreshSubs([sub.id]);
      renderAll();
      throw A.userError('這份作品剛剛有變動（學生重新上傳，或已經被處理），清單已更新，請再看一次。');
    }
    // 學生可以在老師預覽之後重新上傳。核准的那一版如果不是看過的那一版，要先講清楚
    var seen = previewed[sub.id];
    if (seen && seen.born !== bornAt(s)) seen = null;     // 看過的那一份已經被刪掉，現在這個是後來重新交的
    if (!seen || seen.rev !== s.rev) {
      var reason = seen
        ? '學生在你預覽之後重新上傳了：你看過的是第 ' + seen.rev + ' 版，現在是第 ' + s.rev + ' 版。'
        : '你還沒有預覽過這份作品。';
      if (!confirm(reason + '\n\n確定不看就核准《' + oneLine(s.title) + '》嗎？')) return;
    }
    var parts = await readStored('submissions/' + sub.id + '/chunks', A.range(s.chunks).map(String));
    // 以實際存放的內容再檢查一次。學生那一頁的檢查是在學生的瀏覽器做的，可以被繞過；這裡才是把關的地方
    var bytes = await A.unpack(parts, s.enc);
    var v = await A.vet(C.decodeHtml(bytes));
    if (!v.ok) {
      openReject(sub, ('自動檢查沒有通過：' + v.block.join(' ')).slice(0, 500));
      A.toast('《' + s.title + '》沒有通過自動檢查，不能上架。');
      return;
    }
    if (needsLook(v) && !(await askVet(v, { heading: '《' + oneLine(s.title) + '》通過自動檢查，請留意', ok: '確定核准上架' }))) return;
    var gid = await publish({
      parts: parts, enc: s.enc, size: bytes.length, stored: s.stored, gameId: s.gameId,
      fields: { title: s.title, desc: s.desc, cls: s.cls, seat: s.seat, name: s.name, mode: s.mode, nick: s.nick, file: s.file },
      sub: { id: sub.id, rev: s.rev }
    });
    await refreshSubs([sub.id]);
    renderAll();
    A.toast('已上架 No. ' + gid + '《' + s.title + '》');
  }

  var rejecting = null;
  function openReject(s, note) {
    rejecting = s;
    $('rejectNote').value = note || '';
    $('rejectDlg').showModal();
    $('rejectNote').focus();
  }

  async function reject(sub, note) {
    await db.runTransaction(async function (tx) {
      var ref = db.doc('submissions/' + sub.id);
      var cur = await tx.get(ref);
      var d = cur.exists ? cur.data() : null;
      if (!d || d.status !== 'pending' || d.rev !== sub.rev) throw A.userError('這份作品剛剛有變動，沒有退回。請重新整理後再看一次。');
      tx.update(ref, { status: 'rejected', note: note, updated: FV.serverTimestamp() });
    });
  }

  async function removeSub(s) {
    // 收件計數當場讀：學生隨時在交，畫面上記的數字不一定是最新的
    var r = await Promise.all([db.collection('submissions/' + s.id + '/chunks').get(), db.doc('quota/' + s.classId).get()]);
    var n = r[1].exists ? (r[1].data().n || 0) : 0;
    var batch = db.batch();
    r[0].docs.forEach(function (d) { batch.delete(d.ref); });
    batch.delete(db.doc('submissions/' + s.id));
    if (n > 0) batch.update(db.doc('quota/' + s.classId), { n: FV.increment(-1) });
    await batch.commit();
    if (n > 0) quota[s.classId] = n - 1;
  }

  // ───────── 已上架作品 ─────────

  function renderGames() {
    var q = $('gameFilter').value.trim().toLowerCase();
    var list = games.slice().sort(function (a, b) { return a.id < b.id ? -1 : 1; }).filter(function (g) {
      if (!q) return true;
      return [g.id, g.title, g.cls, g.name, g.nick, g.seat].join(' ').toLowerCase().indexOf(q) >= 0;
    });
    var ul = $('games');
    ul.textContent = '';
    list.forEach(function (g) {
      var li = el('li', 'item');
      var info = el('div', 'grow');
      info.appendChild(el('div', 'name', 'No. ' + g.id + '　' + g.title));
      var line = el('div', 'small');
      line.appendChild(el('span', 'badge ' + (g.online !== false ? 'ok' : 'warn'), g.online !== false ? '上架中' : '已下架'));
      line.appendChild(document.createTextNode('　' + g.cls + (site.mask === 'all' ? '（遮蔽中）' : '') + '　' + g.seat + ' 號　' + g.name));
      info.appendChild(line);
      info.appendChild(el('div', 'small', '大廳上顯示：' + (C.displayAuthor(g) || '（沒有）') + (site.mask !== 'none' ? '（遮蔽中）' : '') +
        '　' + C.formatSize(g.size) + '　第 ' + g.rev + ' 版　' + fmtTime(g.updated)));
      li.appendChild(info);

      var acts = el('div', 'acts');
      if (g.online !== false) acts.appendChild(button('試玩', '', function () { openPreview('No. ' + g.id + '　' + g.title, 'play.html?id=' + encodeURIComponent(g.id)); }));
      acts.appendChild(button('編輯', '', function () { openEdit(g); }));
      acts.appendChild(button('換檔案', '', function () { replacing = g; $('replaceFile').value = ''; $('replaceFile').click(); }));
      acts.appendChild(button(g.online !== false ? '下架' : '重新上架', '', function () {
        run(async function () { await setOnline(g, g.online === false); renderAll(); A.toast(g.online === false ? '已重新上架 No. ' + g.id : '已下架 No. ' + g.id); });
      }));
      acts.appendChild(button('刪除', 'danger', function () {
        if (!confirm('確定要刪除 No. ' + g.id + '《' + oneLine(g.title) + '》嗎？\n\n大廳會移除這個作品，遊戲內容也會刪掉，無法復原。\n只是暫時不想公開的話，請改用「下架」。')) return;
        run(async function () { await removeGame(g); await refreshSubs([g.subId]); renderAll(); A.toast('已刪除 No. ' + g.id); });
      }));
      li.appendChild(acts);
      ul.appendChild(li);
    });
    $('nGames').textContent = games.length ? '（' + games.length + '）' : '';
    $('gameCount').textContent = list.length === games.length ? '共 ' + games.length + ' 個' : list.length + ' / ' + games.length + ' 個';
    $('gamesEmpty').hidden = list.length > 0;
    $('gamesEmpty').textContent = games.length ? '找不到符合的作品。' : '還沒有作品上架。核准學生交的作品，或用「直接上架檔案」。';
  }

  async function setOnline(g, online) {
    // 版次和內容塊數以資料庫裡現在的為準，不用這一頁記得的：別的分頁或另一位老師可能剛換過檔案。
    // 照舊的版次去做，會把現在這一版的內容當成舊的刪掉，作品還掛在大廳上卻開不起來
    var cur = null;
    await db.runTransaction(async function (tx) {
      var ref = db.doc('games/' + g.id);
      var d = await tx.get(ref);
      if (!d.exists) throw A.userError('No. ' + g.id + ' 已經不存在了（可能在別的地方被刪除）。請按「重新整理」。');
      cur = d.data();
      tx.update(ref, { online: online, updated: A.now() });
      A.range(cur.chunks).forEach(function (i) { tx.update(db.doc('games/' + g.id + '/chunks/' + cur.rev + '_' + i), { pub: online }); });
    });
    try {
      // 再確認沒有舊版內容留著，不然下架之後舊版還是任何人都讀得到
      await sweepChunks(g.id, cur.rev);
    } finally {
      await saveSite(null, [g.id]);
    }
  }

  async function removeGame(g) {
    var cs = await db.collection('games/' + g.id + '/chunks').get();
    var sdoc = g.subId ? await db.doc('submissions/' + g.subId).get() : null;
    var batch = db.batch();
    cs.docs.forEach(function (d) { batch.delete(d.ref); });
    batch.delete(db.doc('games/' + g.id));
    // 這個作品如果是學生交的，讓學生那邊也知道它被移除了
    if (sdoc && sdoc.exists && sdoc.data().gameId === g.id) {
      batch.update(sdoc.ref, sdoc.data().status === 'approved'
        ? { status: 'rejected', note: '作品已被老師從大廳移除。', gameId: '', updated: FV.serverTimestamp() }
        : { gameId: '' });
    }
    await batch.commit();
    await saveSite(null, [g.id]);
  }

  // 編輯作品資料／直接上架，共用同一個對話框
  var editing = null;      // 正在編輯的作品；直接上架時是 null
  var picked = null;       // 直接上架時選好的檔案
  var replacing = null;    // 正在換哪個作品的檔案

  function fillEdit(v) {
    $('eTitle').value = v.title || '';
    $('eDesc').value = v.desc || '';
    $('eCls').value = v.cls || '';
    $('eSeat').value = v.seat || '';
    $('eName').value = v.name || '';
    $('eMode').value = v.mode === 'real' ? 'real' : 'nick';
    $('eNick').value = v.nick || '';
    $('eRealNote').hidden = $('eMode').value !== 'real';
    showErrors($('editErrs'), []);
    var dl = $('clsList');
    dl.textContent = '';
    classes.forEach(function (c) { var o = el('option'); o.value = c.name; dl.appendChild(o); });
  }

  function openEdit(g) {
    editing = g;
    picked = null;
    $('editTitle').textContent = '編輯 No. ' + g.id;
    $('editFileField').hidden = true;
    $('editFileInfo').hidden = true;
    $('editSave').textContent = '儲存';
    fillEdit(g);
    $('editDlg').showModal();
  }

  function openAdd() {
    editing = null;
    picked = null;
    $('editTitle').textContent = '直接上架檔案';
    $('editFileField').hidden = false;
    $('editFile').value = '';
    $('editFileInfo').hidden = true;
    $('editSave').textContent = '上架';
    fillEdit({});
    $('editDlg').showModal();
  }

  function describeFile(f, info) {
    var text = f.name + '　' + C.formatSize(f.size);
    if (info.hosts.length) text += '　會連到 ' + info.hosts.length + ' 個外部網站，按「上架」後會列出來讓你確認。';
    return text;
  }

  // ───────── 班級與代碼 ─────────

  function randomByte() {
    var b = new Uint8Array(1);
    crypto.getRandomValues(b);
    return b[0];
  }

  function takenCodes() {
    var t = {};
    codes.forEach(function (c) { t[c.id] = true; });
    return t;
  }

  function newCode(len, taken) {
    var c;
    do { c = C.generateCode(len, randomByte); } while (taken[c]);
    taken[c] = true;
    return c;
  }

  // 班級代碼 6 碼；每人一組的數量多，用 8 碼比較不容易被猜中
  function addCodes(batch, cls, mode, seats, taken) {
    if (mode === 'class') {
      batch.set(db.doc('codes/' + newCode(6, taken)), { classId: cls.id, cls: cls.name, kind: 'class', seat: 0 });
    } else {
      seats.forEach(function (n) {
        batch.set(db.doc('codes/' + newCode(8, taken)), { classId: cls.id, cls: cls.name, kind: 'person', seat: n });
      });
    }
  }

  function classCodes(c) {
    return codes.filter(function (x) { return x.classId === c.id; }).sort(function (a, b) { return a.seat - b.seat; });
  }

  async function createClass(name, mode, seats) {
    if (classes.some(function (c) { return c.name === name; })) throw A.userError('已經有「' + name + '」這個班了。');
    var ref = db.collection('classes').doc();
    var batch = db.batch();
    batch.set(ref, { name: name, mode: mode, submitOpen: true, cap: Math.max(150, seats * C.LIMITS.slots), created: A.now() });
    batch.set(db.doc('quota/' + ref.id), { n: 0, last: '' });
    addCodes(batch, { id: ref.id, name: name }, mode, A.range(seats).map(function (i) { return i + 1; }), takenCodes());
    await batch.commit();
    return ref.id;
  }

  /**
   * 這個班現在實際有哪些代碼（seat 有給的話，只查那個座號的）。
   * 重設和刪除都要當場查，不用這一頁記得的：別的分頁或另一位老師可能加過、重設過代碼，
   * 只刪這一頁記得的，漏掉的那些會一直有效，而且重新讀取之後畫面上也看不到。
   */
  async function liveCodes(classId, seat) {
    var q = db.collection('codes').where('classId', '==', classId);
    if (seat != null) q = q.where('seat', '==', seat);
    return rows(await q.get());
  }

  /**
   * 把這個班的代碼全部換新（mode 不同的話順便切換驗證方式）。舊代碼立刻失效。
   * seats 是要發代碼的座號；給 null 代表「照現在有的座號」（每人一組的班級全部重設時用）
   */
  async function resetCodes(c, mode, seats) {
    var old = await liveCodes(c.id);
    if (!seats) {
      var have = {};
      old.forEach(function (x) { if (x.kind === 'person') have[x.seat] = true; });
      seats = Object.keys(have).map(Number).sort(function (a, b) { return a - b; });
    }
    var batch = db.batch();
    old.forEach(function (x) { batch.delete(db.doc('codes/' + x.id)); });
    addCodes(batch, c, mode, seats, takenCodes());
    if (mode !== c.mode) batch.update(db.doc('classes/' + c.id), { mode: mode });
    await batch.commit();
  }

  async function resetOne(c, x) {
    var old = await liveCodes(c.id, x.seat);
    var batch = db.batch();
    batch.delete(db.doc('codes/' + x.id));
    old.forEach(function (o) { if (o.id !== x.id) batch.delete(db.doc('codes/' + o.id)); });
    addCodes(batch, c, 'person', [x.seat], takenCodes());
    await batch.commit();
  }

  async function removeClass(c) {
    var old = await liveCodes(c.id);
    var batch = db.batch();
    old.forEach(function (x) { batch.delete(db.doc('codes/' + x.id)); });
    batch.delete(db.doc('classes/' + c.id));
    batch.delete(db.doc('quota/' + c.id));
    await batch.commit();
  }

  function submitUrl() {
    return location.host + '/submit.html';
  }

  function printCodes(c) {
    var area = $('printArea');
    area.textContent = '';
    area.appendChild(el('h2', '', c.name + '　交作品與投票代碼'));
    var slips = el('div', 'slips');
    classCodes(c).forEach(function (x) {
      var s = el('div', 'slip');
      s.appendChild(el('div', 'seat', c.name + '　' + x.seat + ' 號'));
      s.appendChild(el('div', 'code', C.formatCode(x.id)));
      s.appendChild(el('div', 'url', submitUrl()));
      slips.appendChild(s);
    });
    area.appendChild(slips);
    document.body.classList.add('printing');
    window.print();
  }
  window.addEventListener('afterprint', function () { document.body.classList.remove('printing'); });

  function renderClasses() {
    var box = $('classes');
    box.textContent = '';
    classes.forEach(function (c) {
      var mine = classCodes(c);
      var count = subs.filter(function (s) { return s.classId === c.id; }).length;
      var p = el('div', 'panel');
      p.dataset.cls = c.name;
      var head = el('div', 'toolbar');
      head.appendChild(el('h2', 'grow', c.name));
      head.appendChild(el('span', 'badge', MODE_TEXT[c.mode] || c.mode));
      p.appendChild(head);

      var bar = el('div', 'toolbar');
      bar.appendChild(el('span', 'badge ' + (c.submitOpen ? 'ok' : 'warn'), c.submitOpen ? '收件開放中' : '收件已關閉'));
      bar.appendChild(el('span', 'grow small', '已收 ' + count + ' 件（上限 ' + c.cap + ' 件）'));
      bar.appendChild(button(c.submitOpen ? '關閉收件' : '開放收件', '', function () {
        run(async function () {
          await db.doc('classes/' + c.id).update({ submitOpen: !c.submitOpen });
          await refreshClass(c.id, false);
          renderAll();
          A.toast(c.name + (c.submitOpen ? ' 已關閉收件' : ' 已開放收件'));
        });
      }));
      p.appendChild(bar);

      if (c.mode === 'class') {
        var line = el('p', '');
        line.appendChild(el('span', 'code big', mine.length ? C.formatCode(mine[0].id) : '（沒有代碼）'));
        p.appendChild(line);
        p.appendChild(el('p', 'hint', '學生到 ' + submitUrl() + ' 輸入這組代碼就能交作品；投票時也用同一組。'));
      } else {
        var open = !!shown[c.id];
        var tools = el('div', 'toolbar');
        tools.appendChild(el('span', 'grow small', '共 ' + mine.length + ' 組代碼'));
        tools.appendChild(button(open ? '隱藏代碼表' : '顯示代碼表', '', function () { shown[c.id] = !open; renderClasses(); }));
        tools.appendChild(button('列印代碼表', '', function () { printCodes(c); }));
        tools.appendChild(button('增加人數', '', function () {
          var n = parseInt(prompt('要增加幾位學生的代碼？', '1'), 10);
          if (!(n >= 1 && n <= 50)) return;
          var max = mine.reduce(function (m, x) { return Math.max(m, x.seat); }, 0);
          if (max + n > 99) { A.toast('座號最多到 99。'); return; }
          run(async function () {
            var batch = db.batch();
            addCodes(batch, c, 'person', A.range(n).map(function (i) { return max + i + 1; }), takenCodes());
            await batch.commit();
            await refreshClass(c.id, true);
            renderAll();
            A.toast('已增加 ' + n + ' 組代碼');
          });
        }));
        p.appendChild(tools);
        if (open) {
          var wrap = el('div', 'table-wrap');
          var table = el('table');
          var thead = el('thead');
          var hr = el('tr');
          ['座號', '代碼', ''].forEach(function (t) { hr.appendChild(el('th', '', t)); });
          thead.appendChild(hr);
          table.appendChild(thead);
          var tb = el('tbody');
          mine.forEach(function (x) {
            var tr = el('tr');
            tr.appendChild(el('td', '', x.seat + ' 號'));
            var td = el('td');
            td.appendChild(el('span', 'code', C.formatCode(x.id)));
            tr.appendChild(td);
            var act = el('td');
            act.appendChild(button('重設', '', function () {
              if (!confirm('要重設 ' + c.name + ' ' + x.seat + ' 號的代碼嗎？\n\n舊代碼立刻失效。這位學生之前交的作品和投的票都還在，用新代碼登入就看得到。')) return;
              run(async function () { await resetOne(c, x); await refreshClass(c.id, true); renderAll(); A.toast('已重設 ' + x.seat + ' 號的代碼'); });
            }));
            tr.appendChild(act);
            tb.appendChild(tr);
          });
          table.appendChild(tb);
          wrap.appendChild(table);
          p.appendChild(wrap);
        }
      }

      var foot = el('div', 'toolbar');
      foot.appendChild(el('span', 'grow'));
      foot.appendChild(button(c.mode === 'class' ? '重設代碼' : '全部重設', '', function () {
        if (!confirm('要重設 ' + c.name + ' 的' + (c.mode === 'class' ? '代碼' : '全部代碼') + '嗎？\n\n舊代碼立刻失效，學生要用新代碼才能交作品和投票。')) return;
        run(async function () { await resetCodes(c, c.mode, c.mode === 'class' ? [] : null); await refreshClass(c.id, true); renderAll(); A.toast(c.name + ' 的代碼已重設'); });
      }));
      foot.appendChild(button(c.mode === 'class' ? '改成每人一組代碼' : '改成全班共用一組', '', function () {
        var to = c.mode === 'class' ? 'person' : 'class';
        var seats = [];
        if (to === 'person') {
          var n = parseInt(prompt(c.name + ' 有幾位學生？（之後可以再增加）', '40'), 10);
          if (!(n >= 1 && n <= 99)) return;
          seats = A.range(n).map(function (i) { return i + 1; });
        } else if (!confirm('要把 ' + c.name + ' 改成全班共用一組代碼嗎？\n\n目前每位學生的代碼都會失效。')) return;
        run(async function () { await resetCodes(c, to, seats); await refreshClass(c.id, true); renderAll(); A.toast(c.name + ' 已改成' + MODE_TEXT[to]); });
      }));
      foot.appendChild(button('刪除班級', 'danger', function () {
        if (!confirm('確定要刪除 ' + c.name + ' 嗎？\n\n這個班的代碼會全部失效。' + (count ? '學生已經交的 ' + count + ' 件作品不會刪除，你仍然可以審核。' : ''))) return;
        run(async function () { await removeClass(c); await refreshClass(c.id, true); renderAll(); A.toast('已刪除 ' + c.name); });
      }));
      p.appendChild(foot);
      box.appendChild(p);
    });
    $('classesEmpty').hidden = classes.length > 0;
  }

  // ───────── 顯示與投票 ─────────

  function renderSettings() {
    var v = C.normalizeVoting(site.voting);
    $('mask').value = C.normalizeMask(site.mask);
    $('sort').value = C.normalizeSort(site.sort);
    $('voteState').textContent = v.open ? '投票開放中，同學可以在大廳投票。' : '投票目前關閉。';
    $('voteToggle').textContent = v.open ? '關閉投票' : '開放投票';
    $('voteMax').value = String(v.max);
    $('publishResults').textContent = v.show ? '收回公布的結果' : '公布結果到大廳';
    renderTally();
  }

  function renderTally() {
    var table = $('tallyTable'), body = $('tallyBody');
    body.textContent = '';
    if (!lastTally) { table.hidden = true; $('tallyInfo').textContent = '還沒計票。按「重新計票」看目前票數。'; return; }
    var online = games.filter(function (g) { return g.online !== false; });
    online.sort(function (a, b) { return (lastTally.counts[b.id] || 0) - (lastTally.counts[a.id] || 0) || (a.id < b.id ? -1 : 1); });
    var rank = 0, prev = null;
    online.forEach(function (g, i) {
      var n = lastTally.counts[g.id] || 0;
      if (n !== prev) { rank = i + 1; prev = n; }
      var tr = el('tr');
      tr.appendChild(el('td', 'num', String(rank)));
      tr.appendChild(el('td', '', g.id));
      tr.appendChild(el('td', '', g.title));
      tr.appendChild(el('td', '', g.cls));
      tr.appendChild(el('td', '', g.seat + ' 號　' + g.name));
      tr.appendChild(el('td', 'num', String(n)));
      body.appendChild(tr);
    });
    table.hidden = online.length === 0;
    $('tallyInfo').textContent = '共 ' + lastTally.voters + ' 人投票（' + fmtTime(lastTally.at) + ' 計票）。';
  }

  async function tally() {
    var v = C.normalizeVoting(site.voting);
    var ballots = rows(await db.collection('votes').where('round', '==', v.round).get());
    lastTally = C.tallyVotes(ballots, v.round, site.ids, v.max);
    lastTally.at = new Date();
  }

  async function clearVotes() {
    var all = await db.collection('votes').get();
    for (var i = 0; i < all.docs.length; i += 400) {
      var batch = db.batch();
      all.docs.slice(i, i + 400).forEach(function (d) { batch.delete(d.ref); });
      await batch.commit();
    }
  }

  function renderAll() {
    renderSubs();
    renderGames();
    renderClasses();
    renderSettings();
  }

  // ───────── 預覽 ─────────

  function openPreview(name, url) {
    $('previewName').textContent = name;
    $('previewFrame').src = url;
    $('previewDlg').showModal();
  }
  $('previewClose').addEventListener('click', function () { $('previewDlg').close(); });
  // 關掉預覽時把遊戲停掉，不然聲音會繼續播
  $('previewDlg').addEventListener('close', function () { $('previewFrame').src = 'about:blank'; });

  // ───────── 事件 ─────────

  Array.prototype.forEach.call(document.querySelectorAll('.tab'), function (t) {
    t.addEventListener('click', function () {
      Array.prototype.forEach.call(document.querySelectorAll('.tab'), function (x) {
        var on = x === t;
        x.setAttribute('aria-selected', on ? 'true' : 'false');
        $('tab-' + x.dataset.tab).hidden = !on;
      });
    });
  });

  $('reload').addEventListener('click', function () { run(async function () { await loadAll(); A.toast('已更新'); }); });
  $('subFilter').addEventListener('change', renderSubs);
  $('gameFilter').addEventListener('input', renderGames);
  $('directAdd').addEventListener('click', openAdd);

  $('rejectCancel').addEventListener('click', function () { $('rejectDlg').close(); });
  $('rejectForm').addEventListener('submit', function (e) {
    e.preventDefault();
    var s = rejecting, note = $('rejectNote').value.trim();
    if (!note) { A.toast('請寫退回原因，學生才知道要改什麼。'); return; }
    $('rejectDlg').close();
    run(async function () { await reject(s, note); await refreshSubs([s.id]); renderAll(); A.toast('已退回《' + s.title + '》'); });
  });

  $('eMode').addEventListener('change', function () { $('eRealNote').hidden = $('eMode').value !== 'real'; });
  $('editCancel').addEventListener('click', function () { $('editDlg').close(); });
  $('editFile').addEventListener('change', async function () {
    var f = $('editFile').files[0];
    picked = null;
    $('editFileInfo').hidden = true;
    showErrors($('editErrs'), []);
    if (!f) return;
    try {
      var r = await A.inspectFile(f);
      picked = { file: f, bytes: r.bytes, html: r.html };
      $('editFileInfo').textContent = describeFile(f, r.info);
      $('editFileInfo').hidden = false;
      if (!$('eTitle').value.trim()) $('eTitle').value = C.extractTitle(r.html).slice(0, C.LIMITS.title);
      if (!$('eDesc').value.trim()) $('eDesc').value = C.extractDescription(r.html).slice(0, C.LIMITS.desc);
    } catch (err) {
      $('editFile').value = '';
      showErrors($('editErrs'), [A.explain(err)]);
    }
  });
  $('editForm').addEventListener('submit', function (e) {
    e.preventDefault();
    var fields = {
      title: $('eTitle').value.trim(), desc: $('eDesc').value.trim(), cls: $('eCls').value.trim(),
      seat: Number($('eSeat').value), name: $('eName').value.trim(), mode: $('eMode').value, nick: $('eNick').value.trim()
    };
    var errs = C.checkEntry(fields);
    if (!editing && !picked) errs.unshift('請選擇遊戲檔');
    showErrors($('editErrs'), errs);
    if (errs.length) return;
    var g = editing, file = picked;
    $('editDlg').close();
    run(async function () {
      if (g) {
        fields.updated = A.now();
        await db.doc('games/' + g.id).update(fields);
        // 這個作品如果是學生交的，把改過的內容也寫回學生那一份；
        // 不然學生之後交更新版時，表單帶出的還是舊名稱，核准後會把老師改的蓋回去
        if (g.subId) {
          var sref = db.doc('submissions/' + g.subId);
          var sd = await sref.get();
          if (sd.exists && sd.data().gameId === g.id) {
            await sref.update({ title: fields.title, desc: fields.desc, name: fields.name, mode: fields.mode, nick: fields.nick });
          }
        }
        await saveSite(null, [g.id]);
        await refreshSubs([g.subId]);
        renderAll();
        A.toast('已儲存 No. ' + g.id);
      } else {
        if (!(await teacherVet(file.html, fields.title))) return;
        var packed = await A.pack(file.bytes);
        if (packed.parts.length > C.LIMITS.maxChunks) throw A.userError('檔案太大，放不進去。');
        fields.file = file.file.name.slice(0, C.LIMITS.file);
        var gid = await publish({ parts: packed.parts, enc: packed.enc, size: packed.size, stored: packed.stored, gameId: '', fields: fields, sub: null });
        renderAll();
        A.toast('已上架 No. ' + gid + '《' + fields.title + '》');
      }
    });
  });

  $('replaceFile').addEventListener('change', async function () {
    var f = $('replaceFile').files[0], g = replacing;
    if (!f || !g) return;
    var r;
    try { r = await A.inspectFile(f); } catch (err) { A.toast(A.explain(err)); return; }
    if (!confirm('要用「' + oneLine(f.name) + '」取代 No. ' + g.id + '《' + oneLine(g.title) + '》目前的檔案嗎？\n\n編號和玩家的存檔會保留。')) return;
    run(async function () {
      if (!(await teacherVet(r.html, g.title))) return;
      var packed = await A.pack(r.bytes);
      if (packed.parts.length > C.LIMITS.maxChunks) throw A.userError('檔案太大，放不進去。');
      await publish({
        parts: packed.parts, enc: packed.enc, size: packed.size, stored: packed.stored, gameId: g.id, sub: null,
        fields: { title: g.title, desc: g.desc, cls: g.cls, seat: g.seat, name: g.name, mode: g.mode, nick: g.nick, file: f.name.slice(0, C.LIMITS.file) }
      });
      renderAll();
      A.toast('已更新 No. ' + g.id + ' 的檔案');
    });
  });

  $('classMode').addEventListener('change', function () { $('classSeatsField').hidden = $('classMode').value !== 'person'; });
  $('classForm').addEventListener('submit', function (e) {
    e.preventDefault();
    var name = $('className').value.trim(), mode = $('classMode').value;
    var seats = mode === 'person' ? parseInt($('classSeats').value, 10) : 0;
    if (!name) { A.toast('請填班級名稱。'); return; }
    if (mode === 'person' && !(seats >= 1 && seats <= 99)) { A.toast('人數請填 1 到 99。'); return; }
    run(async function () {
      var id = await createClass(name, mode, seats);
      $('className').value = '';
      await refreshClass(id, true);
      renderAll();
      A.toast('已新增 ' + name);
    });
  });

  $('mask').addEventListener('change', function () {
    var prev = C.normalizeMask(site.mask), next = $('mask').value;
    if (next === prev) return;
    // 往「顯示更多」的方向改要先確認，避免投票期間不小心把作者公開
    var order = ['none', 'author', 'all'];
    if (order.indexOf(next) < order.indexOf(prev)) {
      var shownText = next === 'none' ? '作者與班級' : '班級';
      if (!confirm('要從「' + MASK_TEXT[prev] + '」改成「' + MASK_TEXT[next] + '」嗎？\n\n改了之後，大廳會顯示' + shownText + '。')) { $('mask').value = prev; return; }
    }
    run(async function () {
      try { await saveSite(function (s) { s.mask = next; }); } finally { renderAll(); }
      A.toast('作者顯示已改為「' + MASK_TEXT[next] + '」');
    });
  });

  $('sort').addEventListener('change', function () {
    var next = $('sort').value;
    run(async function () {
      try { await saveSite(function (s) { s.sort = next; }); } finally { renderAll(); }
      A.toast('大廳排序已改為「' + SORT_TEXT[next] + '」');
    });
  });

  $('voteToggle').addEventListener('click', function () {
    var open = !C.normalizeVoting(site.voting).open;
    run(async function () {
      try { await saveSite(function (s) { s.voting.open = open; }); } finally { renderSettings(); }
      A.toast(open ? '已開放投票' : '已關閉投票');
    });
  });

  $('voteMax').addEventListener('change', function () {
    var max = parseInt($('voteMax').value, 10);
    run(async function () {
      try { await saveSite(function (s) { s.voting.max = max; }); } finally { renderSettings(); }
      A.toast('每人可投 ' + max + ' 票');
    });
  });

  $('voteReset').addEventListener('click', function () {
    if (!confirm('要開始新的一輪投票嗎？\n\n目前所有的票都會清掉，已公布的結果也會收回，無法復原。')) return;
    run(async function () {
      var round = 'r' + Date.now().toString(36);
      await saveSite(function (s) { s.voting.round = round; s.voting.show = false; s.voting.results = {}; s.voting.voters = 0; });
      await clearVotes();
      lastTally = null;
      renderSettings();
      A.toast('已開始新的一輪，票數歸零');
    });
  });

  $('tally').addEventListener('click', function () {
    run(async function () { await tally(); renderTally(); });
  });

  $('publishResults').addEventListener('click', function () {
    var showing = C.normalizeVoting(site.voting).show;
    if (!showing && !confirm('要把票數公布到大廳嗎？\n\n公布後，每個作品會顯示得票數，大廳也會改成依票數排序。')) return;
    run(async function () {
      if (showing) {
        await saveSite(function (s) { s.voting.show = false; s.voting.results = {}; s.voting.voters = 0; });
      } else {
        await tally();
        var t = lastTally;
        await saveSite(function (s) { s.voting.show = true; s.voting.results = t.counts; s.voting.voters = t.voters; });
      }
      renderSettings();
      A.toast(showing ? '已收回公布的結果' : '已公布結果到大廳');
    });
  });

  // ───────── 登入與權限 ─────────

  function gate(title, text, opts) {
    opts = opts || {};
    $('loading').hidden = true;
    $('app').hidden = true;
    $('gate').hidden = false;
    $('gateTitle').textContent = title;
    $('gateText').textContent = text;
    $('gateErr').hidden = true;
    // 登出之後回到登入畫面時，提醒共用電腦的人：這裡登出不等於 Google 帳號也登出
    $('gateHint').hidden = !(opts.login && why);
    $('login').hidden = !opts.login;
    $('claim').hidden = !opts.claim;
    $('gateLogout').hidden = !opts.logout;
    $('who').hidden = true;
  }

  /**
   * 登入狀態只留在這個分頁：關掉分頁或瀏覽器就登出，不會留在這台電腦上。
   * 設定不成功的話不能當作沒事（那樣登入狀態會變成長期保留），要讓呼叫的地方知道
   */
  function sessionOnly() {
    return A.auth.setPersistence(firebase.auth.Auth.Persistence.SESSION).catch(function () {
      throw A.userError('這個瀏覽器沒辦法把登入限制在這個分頁，為了安全不能在這裡登入。請改用新版的 Chrome 或 Edge。');
    });
  }
  var sessionReady = null;

  async function enter() {
    // 這項設定上線前就登入的老師，登入狀態原本是長期保留的，這裡一併改過來
    try { await sessionOnly(); } catch (e) { await A.auth.signOut(); throw e; }
    why = '';
    lastActive = Date.now();
    $('gate').hidden = true;
    $('loading').hidden = false;
    $('whoText').textContent = me.email || '';
    $('who').hidden = false;
    await loadAll();
    $('loading').hidden = true;
    $('app').hidden = false;
  }

  var GATE_TEXT = {
    idle: '超過 30 分鐘沒有操作，已經自動登出。請重新登入。',
    reopened: '這個分頁關掉之後又被重新開啟。為了安全，要重新登入才能繼續。'
  };

  async function check(user) {
    me = user;
    if (user && !user.isAnonymous && reopened) {
      // 關掉的分頁被還原了：不沿用還原回來的登入狀態
      reopened = false;
      logout('reopened');
      return;
    }
    reopened = false;
    if (!user || user.isAnonymous) {
      // 還沒有人登入時就先把「只留在這個分頁」設好，按登入時才不用等
      if (!user) { sessionReady = sessionOnly(); sessionReady.catch(function () {}); }
      gate('老師登入', GATE_TEXT[why] || '請用學校的 Google 帳號登入。', { login: true });
      return;
    }
    var owner;
    try {
      owner = await db.doc('config/owner').get();
    } catch (e) {
      gate('這個帳號不能管理', '目前登入的是 ' + (user.email || '') + '。請改用學校的 Google 帳號（@mail.tncvs.tn.edu.tw）。', { logout: true });
      return;
    }
    if (!owner.exists) {
      gate('第一次設定', '這個系統還沒有管理者。要用 ' + user.email + ' 認領嗎？認領之後，只有這個帳號（和你之後加入的老師）能審核作品與管理設定。', { claim: true, logout: true });
      return;
    }
    var ok = owner.data().uid === user.uid;
    if (!ok) {
      var t = await db.doc('teachers/' + user.uid).get().catch(function () { return null; });
      ok = !!(t && t.exists);
    }
    if (!ok) { gate('這個帳號沒有管理權限', '目前登入的是 ' + user.email + '。如果你是協同的老師，請原本的管理者把你加進名單。', { logout: true }); return; }
    await enter();
  }

  function gateError(e) {
    $('gateErr').textContent = A.explain(e);
    $('gateErr').hidden = false;
  }

  $('login').addEventListener('click', async function () {
    try {
      await (sessionReady || sessionOnly());
      var provider = new firebase.auth.GoogleAuthProvider();
      // 先幫忙選到學校網域的帳號；真正的把關在資料庫規則，不是這裡
      provider.setCustomParameters({ hd: 'mail.tncvs.tn.edu.tw', prompt: 'select_account' });
      await A.auth.signInWithPopup(provider);
    } catch (e) { gateError(e); }
  });

  $('claim').addEventListener('click', async function () {
    try {
      await db.doc('config/owner').set({ uid: me.uid, at: FV.serverTimestamp() });
      await saveSite();
      await check(me);
      A.toast('認領完成');
    } catch (e) {
      // 認領平常是關著的（firestore.rules 的 claimOpen），只有全新建置時由架設的人暫時打開
      gateError(e && e.code === 'permission-denied' ? A.userError('認領沒有成功。可能是已經有人先認領了（請重新整理頁面），或是這個系統的認領功能是關著的：認領只在全新建置時開放，要由架設的人依 README「全新建置」的步驟暫時打開。') : e);
    }
  });

  /**
   * 登出，然後整頁重新載入。
   * 只把畫面藏起來是不夠的：剛才讀進來的學生姓名、座號和全部代碼都還留在這一頁裡，
   * 按 F12 把隱藏的區塊打開就看得到。重新載入之後，這些才真的不在了。
   */
  function logout(reason) {
    stash(WHY_KEY, reason || 'logout');
    var reload = function () { location.reload(); };
    A.auth.signOut().then(reload, reload);
  }
  $('logout').addEventListener('click', function () { logout('logout'); });
  $('gateLogout').addEventListener('click', function () { logout('logout'); });
  // 從瀏覽器的「上一頁」快取回來時不會重新載入，所以在這裡另外檢查離開了多久
  window.addEventListener('pageshow', function (e) {
    if (!e.persisted) return;
    var left = Number(unstash(LEFT_KEY)) || 0;
    if (me && !me.isAnonymous && left > 0 && Date.now() - left > REOPEN_MS) logout('reopened');
  });

  ['pointerdown', 'keydown', 'wheel', 'touchstart'].forEach(function (type) {
    window.addEventListener(type, function () { lastActive = Date.now(); }, { capture: true, passive: true });
  });
  setInterval(function () {
    if (!me || me.isAnonymous) return;
    var idle = Date.now() - lastActive;
    // 正在執行動作時先不登出，免得做到一半。但卡太久還是要登出：
    // 例如網路斷了，寫入一直不會結束，不能因此讓管理畫面無限期開著
    if (idle < IDLE_MS || (busy && idle < IDLE_MS * 2)) return;
    // 開著的對話框和預覽一起關掉
    Array.prototype.forEach.call(document.querySelectorAll('dialog[open]'), function (d) { d.close(); });
    logout('idle');
  }, 20000);

  A.auth.onAuthStateChanged(function (user) {
    check(user).catch(function (e) {
      $('loading').hidden = true;
      gate('載入失敗', A.explain(e), { logout: !!user });
    });
  });
})();
