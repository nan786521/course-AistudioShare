# 補充測試：老師頁每做一個動作，要從資料庫讀幾筆資料。
#
# 為什麼要測：免費方案一天只能讀 5 萬筆。老師頁如果每個動作都把全部作品、全部交件、全部代碼重讀一遍，
# 作品累積到幾百個之後，一天核准幾十件就會把額度用完，整個網站停到隔天。
# 所以這裡先放進一批舊資料（60 個作品、60 筆交件、40 組代碼），再量每個動作讀了幾筆：
# 讀取數不能跟著舊資料的數量成長。同時檢查「只更新有變動的那一筆」之後，大廳看到的內容仍然正確。
#
# 量到的是「讀回來的文件數」。存取規則檢查老師身分時，每個請求還會再算 1 筆左右，這裡量不到。
#
# 先啟動模擬器和開了 9333 偵錯埠的 Edge（和 e2e.py 一樣），再執行：python tests/reads.py
import json, re, sys, urllib.request
from playwright.sync_api import sync_playwright
from claim import claim, claim_rules

BASE = 'http://127.0.0.1:8795'
PROJECT = 'demo-gamelevelup'
OLD = 60        # 事先放進去的舊作品數（舊交件也是這個數字）
SEATS = 40      # 班上人數（每人一組代碼）
CLS = '資一甲'
P = '.panel[data-cls="%s"]' % CLS

results = []
measured = []
logs = []


def doc(title, body):
    return '<!doctype html><html lang="zh-Hant"><head><meta charset="utf-8"><title>%s</title></head><body>%s</body></html>' % (title, body)


def game(title):
    return {'name': 'g.html', 'mimeType': 'text/html',
            'buffer': doc(title, '<p id="ver">%s</p><script>var n = 0; setInterval(function () { n++; }, 200);</script>' % title).encode('utf-8')}


def check(name, ok, detail=''):
    results.append((name, bool(ok)))
    print(('PASS ' if ok else 'FAIL ') + name + (('  -- ' + str(detail)[:400]) if (detail != '' and not ok) else ''), flush=True)


def http(method, url):
    with urllib.request.urlopen(urllib.request.Request(url, method=method), timeout=20) as r:
        return r.status


def admin(method, path, body=None):
    """用模擬器的管理權限讀寫資料庫（不受存取規則限制；只有本機模擬器有這個後門）"""
    req = urllib.request.Request('http://127.0.0.1:8796/v1/projects/%s/databases/(default)/%s' % (PROJECT, path), method=method,
                                 data=json.dumps(body).encode('utf-8') if body is not None else None,
                                 headers={'Authorization': 'Bearer owner', 'Content-Type': 'application/json'})
    with urllib.request.urlopen(req, timeout=30) as r:
        return json.loads(r.read().decode('utf-8'))


def open_page(ctx, label, url):
    page = ctx.new_page()
    page.on('pageerror', lambda e: logs.append(label + ' PAGEERROR ' + str(e)[:300]))
    page.on('console', lambda m: logs.append(label + ' CONSOLE ' + m.text[:300])
            if m.type == 'error' and 'favicon' not in (m.location or {}).get('url', '') else None)
    page.on('dialog', lambda d: d.accept(d.default_value) if d.type == 'prompt' else d.accept())
    page.goto(url)
    return page


def wait_toast(page, text, timeout=60000):
    page.wait_for_function(
        "t => { const e = document.getElementById('toast'); return !!e && !e.hidden && e.textContent.includes(t); }",
        arg=text, timeout=timeout)


def item(page, box, text):
    return page.locator(box + ' .item', has_text=text)


def site_doc(page):
    return json.loads(page.evaluate("firebase.firestore().doc('config/site').get().then(s => JSON.stringify(s.data()))"))


# 把這一頁之後的每一次讀取都記下來：查詢回來幾筆算幾筆（空的也算 1 筆），單筆讀取和交易裡的讀取各算 1 筆
COUNT = """() => {
  const fs = firebase.firestore;
  window.__reads = 0;
  const wrap = (proto, size) => {
    const real = proto.get;
    proto.get = function () { return real.apply(this, arguments).then(s => { window.__reads += size(s); return s; }); };
  };
  wrap(fs.Query.prototype, s => Math.max(1, s.size));
  wrap(fs.DocumentReference.prototype, () => 1);
  wrap(fs.Transaction.prototype, () => 1);
}"""


with sync_playwright() as pw:
    browser = pw.chromium.connect_over_cdp('http://127.0.0.1:9333')
    http('DELETE', 'http://127.0.0.1:8796/emulator/v1/projects/%s/databases/(default)/documents' % PROJECT)
    claim_rules(False)
    http('DELETE', 'http://127.0.0.1:8797/emulator/v1/projects/%s/accounts' % PROJECT)
    cT, cS, cS2, cV = [browser.new_context(viewport={'width': 1280, 'height': 900}) for _ in range(4)]

    # ───────── 準備：老師、班級、一個範例作品、三筆學生交件 ─────────
    t = open_page(cT, '老師', BASE + '/teacher.html')
    t.wait_for_selector('#gate:not([hidden])')
    t.evaluate("""() => firebase.auth().signInWithCredential(firebase.auth.GoogleAuthProvider.credential(
        JSON.stringify({ sub: 't1', email: 't1@mail.tncvs.tn.edu.tw', email_verified: true }))).then(() => true)""")
    t.wait_for_function("document.getElementById('gateTitle').textContent === '第一次設定'")
    claim(t)

    t.click('.tab[data-tab=classes]')
    t.fill('#className', CLS)
    t.select_option('#classMode', 'person')
    t.fill('#classSeats', str(SEATS))
    t.click('#classAdd')
    wait_toast(t, '已新增 ' + CLS)
    t.click(P + ' button:text-is("顯示代碼表")')
    codes = t.locator(P + ' table .code').all_inner_texts()

    def direct_add(title):
        t.click('.tab[data-tab=games]')
        t.click('#directAdd')
        t.wait_for_selector('#editDlg[open]')
        t.set_input_files('#editFile', files=[game(title)])
        t.wait_for_selector('#editFileInfo:not([hidden])')
        t.fill('#eTitle', title)
        t.fill('#eCls', CLS)
        t.fill('#eSeat', '30')
        t.fill('#eName', '測試員')
        t.fill('#eNick', '測試')
        t.click('#editSave')
        wait_toast(t, '《' + title + '》')
        return re.search(r'No\. (\d+)', t.inner_text('#toast')).group(1)

    g_demo = direct_add('範例')

    def student(ctx, label, code, titles):
        s = open_page(ctx, label, BASE + '/submit.html')
        s.wait_for_selector('#gate:not([hidden])')
        s.fill('#code', code)
        s.click('#joinBtn')
        s.wait_for_selector('#app:not([hidden])')
        for title in titles:
            s.evaluate("() => { const e = document.getElementById('toast'); if (e) { e.hidden = true; e.textContent = ''; } }")
            s.set_input_files('#file', files=[game(title)])
            s.wait_for_function("document.getElementById('fileInfo').textContent.includes('已通過自動檢查')", timeout=45000)
            s.fill('#name', label)
            s.fill('#nick', label)
            s.fill('#title', title)
            s.click('#send')
            wait_toast(s, '已送出')
        return s

    s1 = student(cS, '同學一', codes[0], ['作品一', '作品二', '作品三'])

    # ───────── 放進一批舊資料（用模擬器的管理權限直接寫進資料庫，公開清單故意不更新） ─────────
    g = admin('GET', 'documents/games/' + g_demo)['fields']
    sub = admin('GET', 'documents/submissions?pageSize=1')['documents'][0]['fields']
    root = 'projects/%s/databases/(default)/documents/' % PROJECT
    writes = []
    for i in range(OLD):
        gid = str(500 + i)
        writes.append({'update': {'name': root + 'games/' + gid, 'fields': dict(
            g, id={'stringValue': gid}, title={'stringValue': '舊作品 ' + gid}, subId={'stringValue': ''}, online={'booleanValue': True})}})
        writes.append({'update': {'name': root + 'submissions/seed_%d' % i, 'fields': dict(
            sub, title={'stringValue': '舊交件 %d' % i}, status={'stringValue': 'approved'}, gameId={'stringValue': gid}, key={'stringValue': 'seed'})}})
    admin('POST', 'documents:commit', {'writes': writes})
    t.reload()
    t.wait_for_selector('#app:not([hidden])')
    check('公開清單少了作品時（上次做到一半就關掉），開啟老師頁會自動補回', len(site_doc(t)['ids']) == OLD + 1, len(site_doc(t)['ids']))

    t.evaluate(COUNT)
    t.evaluate("firebase.firestore().collection('classes').get()")
    check('量測工具正常：讀一個班級算 1 筆', t.evaluate('window.__reads') == 1, t.evaluate('window.__reads'))

    def act(name, limit, toast, fn):
        """做一個動作，回報它讀了幾筆。limit 是允許的上限"""
        t.evaluate("() => { const e = document.getElementById('toast'); if (e) { e.hidden = true; e.textContent = ''; } window.__reads = 0; }")
        fn()
        wait_toast(t, toast)
        t.wait_for_function("!document.body.hasAttribute('aria-busy')")
        n = t.evaluate('window.__reads')
        measured.append((name, n))
        check('%s：讀 %d 筆（上限 %d）' % (name, n, limit), n <= limit, n)

    v = open_page(cV, '訪客', BASE + '/index.html')

    def lobby_titles(n):
        v.goto(BASE + '/index.html')
        v.wait_for_function("n => document.querySelectorAll('.card').length === n", arg=n, timeout=20000)
        return v.locator('.card .title').all_inner_texts()

    # ───────── 顯示設定 ─────────
    t.click('.tab[data-tab=settings]')
    act('改大廳排序', 5, '大廳排序已改為', lambda: t.select_option('#sort', 'title'))
    check('改排序後，大廳清單裡的作品沒有變', len(site_doc(t)['ids']) == OLD + 1 and site_doc(t)['sort'] == 'title')

    # ───────── 待審作品 ─────────
    t.click('.tab[data-tab=review]')
    act('核准一件', 20, '已上架 No.', lambda: item(t, '#subs', '作品一').locator('button:text-is("核准上架")').click())
    g_new = re.search(r'No\. (\d+)', t.inner_text('#toast')).group(1)
    titles = lobby_titles(OLD + 2)
    check('核准後大廳多一個，舊作品都還在', '作品一' in titles and '舊作品 500' in titles and '範例' in titles, titles[:5])
    check('核准後待審清單少一件', item(t, '#subs', '作品一').count() == 0 and t.locator('#subs .item').count() == 2)

    # 老師頁開著的時候，另一位學生交了新作品
    s2 = student(cS2, '同學二', codes[1], ['作品四'])

    def do_reject():
        item(t, '#subs', '作品二').locator('button:text-is("退回")').click()
        t.wait_for_selector('#rejectDlg[open]')
        t.fill('#rejectNote', '請加上說明')
        t.click('#rejectForm button[type=submit]')
    act('退回一件', 20, '已退回《作品二》', do_reject)
    check('學生剛交的新作品，老師做下一個動作時就會出現（不用按重新整理）', item(t, '#subs', '作品四').count() == 1, t.locator('#subs .name').all_inner_texts())
    s1.reload()
    s1.wait_for_selector('#app:not([hidden])')
    check('學生看得到退回原因', '請加上說明' in s1.inner_text('#mine'))

    act('刪除一筆學生交件', 20, '已刪除', lambda: item(t, '#subs', '作品三').locator('button:text-is("刪除")').click())
    check('刪除後清單只剩新交的那一件', t.locator('#subs .name').all_inner_texts() == ['作品四'], t.locator('#subs .name').all_inner_texts())
    t.select_option('#subFilter', 'all')
    check('「全部」清單：舊交件都在，剛處理的三件狀態正確', t.locator('#subs .item').count() == OLD + 3
          and '已上架' in item(t, '#subs', '作品一').inner_text() and '已退回' in item(t, '#subs', '作品二').inner_text(),
          t.locator('#subs .item').count())

    # ───────── 已上架作品 ─────────
    t.click('.tab[data-tab=games]')
    row = lambda: item(t, '#games', 'No. ' + g_new)
    act('下架', 20, '已下架 No. ' + g_new, lambda: row().locator('button:text-is("下架")').click())
    check('下架後大廳少一個', '作品一' not in lobby_titles(OLD + 1) and '已下架' in row().inner_text())
    act('重新上架', 20, '已重新上架 No. ' + g_new, lambda: row().locator('button:text-is("重新上架")').click())
    check('重新上架後大廳又看得到', '作品一' in lobby_titles(OLD + 2))

    def do_edit():
        row().locator('button:text-is("編輯")').click()
        t.wait_for_selector('#editDlg[open]')
        t.fill('#eTitle', '作品一改')
        t.click('#editSave')
    act('編輯作品資料', 20, '已儲存 No. ' + g_new, do_edit)
    check('改名後大廳顯示新名稱', '作品一改' in lobby_titles(OLD + 2))
    t.click('.tab[data-tab=review]')
    check('改名後，學生交的那一筆也跟著顯示新名稱', item(t, '#subs', '作品一改').count() == 1, t.locator('#subs .name').all_inner_texts()[-4:])

    t.click('.tab[data-tab=games]')
    act('直接上架一個檔案', 20, '《老師的作品》', lambda: (
        t.click('#directAdd'), t.wait_for_selector('#editDlg[open]'), t.set_input_files('#editFile', files=[game('老師的作品')]),
        t.wait_for_selector('#editFileInfo:not([hidden])'), t.fill('#eTitle', '老師的作品'), t.fill('#eCls', CLS), t.fill('#eSeat', '30'),
        t.fill('#eName', '測試員'), t.fill('#eNick', '測試'), t.click('#editSave')))
    check('直接上架後大廳多一個', '老師的作品' in lobby_titles(OLD + 3))

    act('刪除已上架的作品', 20, '已刪除 No. ' + g_new, lambda: row().locator('button:text-is("刪除")').click())
    check('刪除後大廳少一個', '作品一改' not in lobby_titles(OLD + 2) and row().count() == 0)
    t.click('.tab[data-tab=review]')
    check('刪除已上架的作品後，學生交的那一筆顯示「已退回」和原因',
          '已退回' in item(t, '#subs', '作品一改').inner_text() and '從大廳移除' in item(t, '#subs', '作品一改').inner_text(), item(t, '#subs', '作品一改').inner_text())

    # ───────── 班級與代碼 ─────────
    t.click('.tab[data-tab=classes]')
    act('關閉收件', 5, CLS + ' 已關閉收件', lambda: t.click(P + ' button:text-is("關閉收件")'))
    check('關閉收件後畫面顯示已關閉', '收件已關閉' in t.inner_text(P))
    act('開放收件', 5, CLS + ' 已開放收件', lambda: t.click(P + ' button:text-is("開放收件")'))
    check('這個班的收件數有算進學生新交的', '已收 %d 件' % (OLD + 3) in t.inner_text(P), t.inner_text(P)[:80])
    if t.locator(P + ' table').count() == 0:
        t.click(P + ' button:text-is("顯示代碼表")')
    act('重設一位學生的代碼', SEATS + 10, '已重設 3 號的代碼', lambda: t.locator(P + ' tbody tr').nth(2).locator('button:text-is("重設")').click())
    now = t.locator(P + ' table .code').all_inner_texts()
    check('重設後只有那一位的代碼換掉', len(now) == SEATS and now[2] != codes[2] and now[:2] == codes[:2] and now[3:] == codes[3:], now[:4])
    act('增加一位學生', SEATS + 10, '已增加 1 組代碼', lambda: t.click(P + ' button:text-is("增加人數")'))
    check('增加後多一組代碼', t.locator(P + ' tbody tr').count() == SEATS + 1)

    # ───────── 投票與遮蔽 ─────────
    t.click('.tab[data-tab=settings]')
    act('開放投票', 5, '已開放投票', lambda: t.click('#voteToggle'))
    # 改遮蔽方式時每一筆都要重算，這一個動作本來就要重讀全部作品
    act('改成遮蔽作者', OLD + 10, '作者顯示已改為', lambda: t.select_option('#mask', 'author'))
    v.goto(BASE + '/index.html')
    v.wait_for_function("n => document.querySelectorAll('.card').length === n", arg=OLD + 2)
    check('遮蔽後公開清單裡每一筆都沒有作者', all(g['author'] == '' for g in site_doc(t)['games']))
    act('改回正常顯示', OLD + 10, '作者顯示已改為', lambda: t.select_option('#mask', 'none'))
    check('取消遮蔽後作者都回來了', all(g['author'] != '' for g in site_doc(t)['games']), [g['id'] for g in site_doc(t)['games'] if g['author'] == ''][:5])

    # ───────── 最後對一次帳 ─────────
    before = site_doc(t)
    t.reload()
    t.wait_for_selector('#app:not([hidden])')
    after = site_doc(t)
    check('一路只更新有變動的那一筆，最後的公開清單和整份重算的結果一樣（重新開啟時不需要修正）',
          before['updated'] == after['updated'] and len(after['ids']) == OLD + 2, [before['updated'], after['updated'], len(after['ids'])])

    expected = ['permission', 'Content Security Policy', 'Refused to', 'ERR_']
    noise = [l for l in logs if not any(e.lower() in l.lower() for e in expected)]
    check('過程中沒有非預期的錯誤訊息', not noise, noise)
    for c in [cT, cS, cS2, cV]:
        c.close()

print('\n每個動作讀取的筆數（舊資料：%d 個作品、%d 筆交件、%d 組代碼）' % (OLD, OLD, SEATS))
for name, n in measured:
    print('  %-12s %4d' % (name, n))
bad = [n for n, ok in results if not ok]
print('\n總計 %d 項，通過 %d，失敗 %d' % (len(results), len(results) - len(bad), len(bad)))
sys.exit(1 if bad else 0)
