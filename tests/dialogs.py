# 補充測試：作品跳出真的對話框時，試玩頁不能把「玩家還在看對話框」誤判成作品卡死。
#
# 為什麼不放在 e2e.py：自動化工具接著的時候，隔離區裡的作品一跳出真的對話框，Edge 就整個當掉
# （不接自動化工具則完全正常）。所以這裡分兩段：
#   第一段  用自動化工具登入老師、把三個測試作品上架，然後中斷連線
#   第二段  不接自動化工具，只用偵錯埠的網頁介面開分頁、看分頁清單：
#           作品的畫面在清單裡是一個獨立的項目，被試玩頁停掉時就會從清單消失
#
# 先啟動模擬器和開了 9333 偵錯埠的 Edge（和 e2e.py 一樣），再執行：python tests/dialogs.py
import json, sys, time, urllib.parse, urllib.request
from playwright.sync_api import sync_playwright
from claim import claim, claim_rules

BASE = 'http://127.0.0.1:8795'
CDP = 'http://127.0.0.1:9333'
PROJECT = 'demo-gamelevelup'
WATCH = 18      # 每個作品觀察幾秒（試玩頁判定卡死是 8 秒，一開始還沒連上時是 15 秒）


def doc(title, body):
    return '<!doctype html><html lang="zh-Hant"><head><meta charset="utf-8"><title>%s</title></head><body>%s</body></html>' % (title, body)


GAMES = [
    # 名稱、內容、預期作品的畫面是不是一直都在
    ('玩到一半跳對話框', doc('玩到一半跳對話框', "<p>三秒後跳出對話框</p><script>setTimeout(function () { alert('請慢慢看'); }, 3000);</script>"), True),
    ('一開始就跳對話框', doc('一開始就跳對話框', "<script>alert('歡迎來玩');</script><p>開始</p>"), True),
    ('玩到一半卡死', doc('玩到一半卡死', '<p>三秒後卡死</p><script>setTimeout(function () { for (;;) {} }, 3000);</script>'), False),
]

results = []


def check(name, ok, detail=''):
    results.append((name, bool(ok)))
    print(('PASS ' if ok else 'FAIL ') + name + (('  -- ' + str(detail)[:300]) if (detail != '' and not ok) else ''), flush=True)


def http(method, url):
    with urllib.request.urlopen(urllib.request.Request(url, method=method), timeout=20) as r:
        return r.read().decode('utf-8', 'replace')


def targets():
    return json.loads(http('GET', CDP + '/json/list'))


# ───────── 第一段：上架測試作品 ─────────
http('DELETE', 'http://127.0.0.1:8796/emulator/v1/projects/%s/databases/(default)/documents' % PROJECT)
claim_rules(False)
http('DELETE', 'http://127.0.0.1:8797/emulator/v1/projects/%s/accounts' % PROJECT)
ids = []
with sync_playwright() as pw:
    browser = pw.chromium.connect_over_cdp(CDP)
    ctx = browser.new_context(viewport={'width': 1280, 'height': 900})
    t = ctx.new_page()
    t.on('dialog', lambda d: d.accept())
    t.goto(BASE + '/teacher.html')
    t.wait_for_selector('#gate:not([hidden])')
    t.evaluate("""() => firebase.auth().signInWithCredential(firebase.auth.GoogleAuthProvider.credential(
        JSON.stringify({ sub: 't1', email: 't1@mail.tncvs.tn.edu.tw', email_verified: true }))).then(() => true)""")
    t.wait_for_function("document.getElementById('gateTitle').textContent === '第一次設定'")
    claim(t)
    t.click('.tab[data-tab=games]')
    for title, html, _ in GAMES:
        t.click('#directAdd')
        t.wait_for_selector('#editDlg[open]')
        t.set_input_files('#editFile', files=[{'name': 'g.html', 'mimeType': 'text/html', 'buffer': html.encode('utf-8')}])
        t.wait_for_selector('#editFileInfo:not([hidden])')
        t.fill('#eTitle', title)
        t.fill('#eCls', '測試')
        t.fill('#eSeat', '1')
        t.fill('#eName', '測試員')
        t.fill('#eNick', '測試')
        t.click('#editSave')
        t.wait_for_function("t => { const e = document.getElementById('toast'); return !!e && !e.hidden && e.textContent.includes('《' + t + '》'); }", arg=title, timeout=60000)
        ids.append(t.inner_text('#toast').split('No. ')[1][:3])
    print('已上架：', ids, flush=True)
    ctx.close()
# 離開上面那一段之後，自動化工具已經中斷連線

# ───────── 第二段：不接自動化工具，直接看 ─────────
time.sleep(1)
for (title, _, stays), gid in zip(GAMES, ids):
    url = BASE + '/play.html?id=' + gid
    tab = json.loads(http('PUT', CDP + '/json/new?' + urllib.parse.quote(url, safe=':/?=&')))
    seen = []
    for _ in range(WATCH):
        time.sleep(1)
        # 作品的畫面在另一個程序裡，清單上是類型為 iframe、上層是這個分頁的項目
        seen.append(any(x.get('type') == 'iframe' and x.get('parentId') == tab['id'] for x in targets()))
    line = ''.join('■' if s else '□' for s in seen)
    print('   %s  每秒一格，■ 表示作品的畫面還在：%s' % (title, line), flush=True)
    check('分頁有開起來，作品有開始執行：' + title, any(seen[:6]), line)
    if stays:
        check('對話框開著 %d 秒沒有人按，作品沒有被當成卡死：%s' % (WATCH, title), all(seen[5:]), line)
    else:
        check('真的卡死的作品在 %d 秒內被停掉：%s' % (WATCH, title), any(seen[:6]) and not any(seen[-3:]), line)
    try:
        http('GET', CDP + '/json/close/' + tab['id'])
    except Exception as e:      # 對話框開著時有的版本關不掉分頁，不影響判定
        print('   （分頁沒有關掉：%s）' % e)
    time.sleep(1)

bad = [n for n, ok in results if not ok]
print('\n總計 %d 項，通過 %d，失敗 %d' % (len(results), len(results) - len(bad), len(bad)))
sys.exit(1 if bad else 0)
