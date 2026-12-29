/* 交作品頁：輸入代碼 → 填資料、選檔案 → 送出等老師審核；也可以看自己交過的作品狀態、重新上傳 */
(function () {
  'use strict';
  var C = window.ArcadeCore, A = window.Arcade;
  var $ = A.$, el = A.el, db = A.db;

  var session = null;
  var open = false;         // 這個班有沒有開放收件
  var mine = [];            // 我交過的作品
  var editing = null;       // 正在重新上傳哪一份（null 代表交新的）
  var picked = null;        // 選好、而且通過自動檢查的檔案：{ file, bytes }
  var busy = false;
  var checking = false;     // 選好的檔案還在自動檢查
  var checkSeq = 0;         // 檢查到一半又換檔案時，用來認出哪一次的結果已經過期

  var STATUS = {
    uploading: ['上傳未完成', 'warn'],
    pending: ['審核中', ''],
    approved: ['已上架', 'ok'],
    rejected: ['老師退回', 'bad']
  };

  // 座號、姓名記在這台裝置，下次不用重打（只存在瀏覽器裡，不會送到別的地方）。
  // 記的時候連「是誰的」一起記（通行證的 key），拿出來用之前先對一次：
  // 電腦教室的電腦是共用的，不是同一個人就不帶入，免得把上一個人的座號、姓名顯示給下一個人
  function remembered() {
    try {
      var me = JSON.parse(localStorage.getItem('arcade:me') || '{}') || {};
      return session && me.key === session.key ? me : {};
    } catch (e) { return {}; }
  }
  function remember(v) {
    v.key = session.key;
    try { localStorage.setItem('arcade:me', JSON.stringify(v)); } catch (e) {}
  }

  // 上傳中、或檔案還在檢查時，不能按送出
  function syncSend() {
    $('send').disabled = busy || checking;
  }

  /** 檔案資訊：第一行是檔名與狀態，後面每個提醒各一行 */
  function showFileInfo(head, warns) {
    var box = $('fileInfo');
    box.textContent = '';
    box.appendChild(el('span', 'line', head));
    (warns || []).forEach(function (t) { box.appendChild(el('span', 'line warn', t)); });
    box.hidden = false;
  }

  function mode() {
    var r = document.querySelector('input[name=mode]:checked');
    return r ? r.value : 'nick';
  }
  function setMode(m) {
    Array.prototype.forEach.call(document.querySelectorAll('input[name=mode]'), function (r) { r.checked = r.value === m; });
    syncMode();
  }
  function syncMode() {
    var real = mode() === 'real';
    $('nickField').hidden = real;
    $('realNote').hidden = !real;
  }

  function progress(pct, text) {
    $('bar').hidden = pct == null;
    $('barText').hidden = pct == null;
    if (pct == null) return;
    $('barIn').className = 'p' + pct;
    $('barText').textContent = text || '';
  }

  function showErrors(list) {
    var box = $('errs');
    box.textContent = '';
    list.forEach(function (t) { box.appendChild(el('p', 'err', t)); });
  }

  // ───────── 畫面 ─────────

  function renderMine() {
    var ul = $('mine');
    ul.textContent = '';
    mine.forEach(function (s) {
      var li = el('li', 'item');
      var info = el('div', 'grow');
      info.appendChild(el('div', 'name', s.title));
      var st = STATUS[s.status] || [s.status, ''];
      var line = el('div', 'small');
      var badge = el('span', 'badge ' + st[1], st[0] + (s.status === 'approved' && s.gameId ? '　No. ' + s.gameId : ''));
      line.appendChild(badge);
      line.appendChild(document.createTextNode('　' + C.formatSize(s.size) + '　第 ' + s.rev + ' 版'));
      info.appendChild(line);
      if (s.status === 'rejected' && s.note) info.appendChild(el('div', 'small', '退回原因：' + s.note));
      if (s.status === 'uploading') info.appendChild(el('div', 'small', '上次沒有傳完，請重新上傳。'));
      li.appendChild(info);

      var acts = el('div', 'acts');
      if (s.status === 'approved' && s.gameId) {
        var play = el('a', 'btn small', '去大廳玩');
        play.href = 'play.html?id=' + encodeURIComponent(s.gameId);
        acts.appendChild(play);
      }
      if (s.status === 'pending' || s.status === 'rejected') {
        var pv = el('a', 'btn small', '預覽');
        pv.href = 'play.html?sub=' + encodeURIComponent(s.id);
        pv.target = '_blank';
        pv.rel = 'noopener';
        acts.appendChild(pv);
      }
      if (open) {
        var re = el('button', 'btn small', s.status === 'approved' ? '交更新版' : '重新上傳');
        re.type = 'button';
        re.addEventListener('click', function () { startEdit(s); });
        acts.appendChild(re);
      }
      li.appendChild(acts);
      ul.appendChild(li);
    });
    $('mineEmpty').hidden = mine.length > 0;
    $('deviceHint').hidden = !(session && session.kind === 'class');
  }

  function renderForm() {
    var full = !editing && mine.length >= C.LIMITS.slots;
    $('formPanel').hidden = !open || full;
    $('closedNote').hidden = open;
    $('formTitle').textContent = editing ? '重新上傳《' + editing.title + '》' : '交新作品';
    $('cancelEdit').hidden = !editing;
    $('send').textContent = editing ? '送出新版' : '送出';
    var seat = $('seat');
    if (session.kind === 'person') { seat.value = session.seat; seat.readOnly = true; }
    else seat.readOnly = false;
  }

  function fillForm(v) {
    if (session.kind !== 'person') $('seat').value = v.seat || '';
    $('name').value = v.name || '';
    $('nick').value = v.nick || '';
    setMode(v.mode === 'real' ? 'real' : 'nick');
    $('title').value = v.title || '';
    $('desc').value = v.desc || '';
  }

  function resetForm() {
    editing = null;
    picked = null;
    checkSeq++;
    checking = false;
    syncSend();
    $('file').value = '';
    $('fileInfo').hidden = true;
    showErrors([]);
    progress(null);
    var me = remembered();
    fillForm({ seat: me.seat, name: me.name, nick: me.nick, mode: me.mode });
    renderForm();
  }

  function startEdit(s) {
    editing = s;
    picked = null;
    checkSeq++;
    checking = false;
    syncSend();
    $('file').value = '';
    $('fileInfo').hidden = true;
    showErrors([]);
    fillForm(s);
    renderForm();
    $('formPanel').scrollIntoView({ behavior: 'smooth', block: 'start' });
  }

  // ───────── 資料 ─────────

  async function loadMine() {
    var q = await db.collection('submissions').where('key', '==', session.key).get();
    mine = q.docs.map(function (d) { var v = d.data(); v.id = d.id; return v; });
    mine.sort(function (a, b) { return a.id < b.id ? -1 : 1; });
  }

  // 資料都讀到了才顯示畫面，不讓學生先看到一個空的清單
  async function enter() {
    $('gate').hidden = true;
    $('app').hidden = true;
    $('loading').hidden = false;
    $('who').textContent = session.cls + (session.kind === 'person' ? '　' + session.seat + ' 號' : '');
    var cls = await db.doc('classes/' + session.classId).get();
    open = cls.exists && cls.data().submitOpen === true;
    await loadMine();
    // 全班共用代碼時，這台電腦上一次是誰交的看得出來；坐下來的不是同一個人就該先按「離開」
    if (session.kind === 'class' && mine.length) {
      $('who').textContent = session.cls + '　' + mine[0].seat + ' 號 ' + mine[0].name + '（不是你的話，請先按「離開」）';
    }
    renderMine();
    resetForm();
    $('loading').hidden = true;
    $('app').hidden = false;
  }

  function showGate() {
    session = null;
    $('loading').hidden = true;
    $('app').hidden = true;
    $('gate').hidden = false;
    $('code').focus();
  }

  function freeSlot() {
    for (var i = 0; i < C.LIMITS.slots; i++) {
      var id = session.key + '_' + i;
      if (!mine.some(function (s) { return s.id === id; })) return i;
    }
    return -1;
  }

  async function upload(fields) {
    progress(10, '整理檔案中…');
    var packed = await A.pack(picked.bytes);
    if (packed.parts.length > C.LIMITS.maxChunks) throw A.userError('檔案太大，放不進去。請把圖片或音效縮小後再試。');
    var stamp = A.FV.serverTimestamp();
    var data = {
      key: session.key, uid: A.auth.currentUser.uid, classId: session.classId, cls: session.cls,
      seat: fields.seat, name: fields.name, mode: fields.mode, nick: fields.nick,
      title: fields.title, desc: fields.desc, file: picked.file.name.slice(0, C.LIMITS.file),
      size: packed.size, stored: packed.stored, chunks: packed.parts.length, enc: packed.enc,
      status: 'uploading', updated: stamp
    };
    var ref;
    progress(25, '建立資料中…');
    if (editing) {
      ref = db.doc('submissions/' + editing.id);
      // 老師填的欄位（退回原因、作品編號）和第一次交的時間要原樣帶回去
      data.rev = editing.rev + 1; data.note = editing.note; data.gameId = editing.gameId; data.created = editing.created;
      await ref.set(data);
    } else {
      var slot = freeSlot();
      if (slot < 0) throw A.userError('每人最多交 ' + C.LIMITS.slots + ' 個作品。要換作品請用「重新上傳」。');
      var id = session.key + '_' + slot;
      ref = db.doc('submissions/' + id);
      data.rev = 1; data.note = ''; data.gameId = ''; data.created = stamp;
      // 作品和班級的收件計數要一起寫入，少一個都會被擋下
      var batch = db.batch();
      batch.set(ref, data);
      batch.update(db.doc('quota/' + session.classId), { n: A.FV.increment(1), last: id });
      await batch.commit();
    }
    var steps = [40, 55, 70, 85, 85, 85];
    for (var i = 0; i < packed.parts.length; i++) {
      progress(steps[i], '上傳中（' + (i + 1) + ' / ' + packed.parts.length + '）…');
      await ref.collection('chunks').doc(String(i)).set({ data: A.FBlob.fromUint8Array(packed.parts[i]) });
    }
    await ref.update({ status: 'pending', updated: A.FV.serverTimestamp() });
    progress(100, '完成');
  }

  // ───────── 事件 ─────────

  $('joinForm').addEventListener('submit', async function (e) {
    e.preventDefault();
    var btn = $('joinBtn');
    btn.disabled = true;
    $('joinErr').hidden = true;
    try {
      session = await A.join($('code').value);
      await enter();
    } catch (err) {
      showGate();
      $('joinErr').textContent = A.explain(err);
      $('joinErr').hidden = false;
    }
    btn.disabled = false;
  });

  $('leave').addEventListener('click', async function () {
    var ask = session && session.kind === 'person'
      ? '要離開嗎？\n\n下次用你自己的代碼進來，交過的作品都還在。'
      : '要離開嗎？\n\n離開之後，這台電腦就不再認得你交的作品（老師那邊還在，不會不見）。';
    if (!confirm(ask)) return;
    // 這台電腦記住的座號、姓名會一起清掉（A.leave 裡做）。
    // 然後整頁重新載入：只把畫面藏起來的話，剛才的作品清單和姓名都還留在這一頁裡
    try { await A.leave(); } catch (e) { A.forgetMe(); }
    location.reload();
  });

  Array.prototype.forEach.call(document.querySelectorAll('input[name=mode]'), function (r) {
    r.addEventListener('change', syncMode);
  });

  $('file').addEventListener('change', async function () {
    var f = $('file').files[0];
    var seq = ++checkSeq;
    picked = null;
    checking = false;
    syncSend();
    $('fileInfo').hidden = true;
    showErrors([]);
    if (!f) return;
    var label = f.name + '　' + C.formatSize(f.size);
    try {
      var r = await A.inspectFile(f);
      if (seq !== checkSeq) return;
      checking = true;
      syncSend();
      showFileInfo(label + '　自動檢查中，大約 8 秒…');
      // 名稱、簡介空著的話，先用檔案裡寫的帶入，學生可以再改
      if (!$('title').value.trim()) $('title').value = C.extractTitle(r.html).slice(0, C.LIMITS.title);
      if (!$('desc').value.trim()) $('desc').value = C.extractDescription(r.html).slice(0, C.LIMITS.desc);
      // 自動檢查：規則式檢查加上實際試跑。沒通過就不能送出，並告訴學生原因
      var v = await A.vet(r.html);
      if (seq !== checkSeq) return;
      checking = false;
      syncSend();
      if (!v.ok) {
        $('file').value = '';
        $('fileInfo').hidden = true;
        showErrors(['這個檔案沒有通過自動檢查，不能送出：'].concat(v.block.map(function (t) { return '・' + t; }))
          .concat(['改好之後再選一次檔案。覺得是誤判的話，請把檔案拿給老師看。']));
        return;
      }
      picked = { file: f, bytes: r.bytes };
      showFileInfo(label + '　已通過自動檢查', v.warn.concat(v.net ? [v.net] : []));
    } catch (err) {
      if (seq !== checkSeq) return;
      checking = false;
      syncSend();
      $('file').value = '';
      $('fileInfo').hidden = true;
      showErrors([A.explain(err)]);
    }
  });

  $('cancelEdit').addEventListener('click', resetForm);

  $('subForm').addEventListener('submit', async function (e) {
    e.preventDefault();
    if (busy) return;
    var m = mode();
    var fields = {
      cls: session.cls,
      seat: session.kind === 'person' ? session.seat : Number($('seat').value),
      name: $('name').value.trim(),
      mode: m,
      nick: m === 'real' ? '' : $('nick').value.trim(),
      title: $('title').value.trim(),
      desc: $('desc').value.trim()
    };
    var errs = C.checkEntry(fields);
    if (!picked) errs.unshift(checking ? '檔案還在自動檢查，請等幾秒再送出' : '請選擇遊戲檔');
    showErrors(errs);
    if (errs.length) return;

    busy = true;
    syncSend();
    try {
      var wasEdit = !!editing;
      await upload(fields);
      remember({ seat: fields.seat, name: fields.name, nick: $('nick').value.trim(), mode: fields.mode });
      await loadMine();
      renderMine();
      resetForm();
      A.toast(wasEdit ? '新版已送出，等老師審核。' : '已送出，等老師審核。');
      $('mine').scrollIntoView({ behavior: 'smooth', block: 'center' });
    } catch (err) {
      progress(null);
      showErrors([err && err.code === 'permission-denied'
        ? '送出沒有成功。可能的原因：老師關閉了收件、這個班的收件數已滿、代碼已經更換，或距離上次輸入代碼超過 12 小時。請重新整理頁面後再試，或問老師。'
        : A.explain(err)]);
      // 可能已經建立了一筆「上傳未完成」，重新讀一次讓畫面跟實際狀況一致
      try { await loadMine(); renderMine(); } catch (e2) {}
    }
    busy = false;
    syncSend();
  });

  // ───────── 載入 ─────────

  (async function () {
    try {
      session = await A.getSession();
      if (session) await enter(); else showGate();
    } catch (e) {
      $('loading').textContent = A.explain(e);
    }
  })();
})();
