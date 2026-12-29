# 測試共用：暫時把本機模擬器裡的「認領」開關打開或關回去。
#
# 正式用的規則裡，認領是關著的（firestore.rules 的 claimOpen）。但每支測試都從空的資料庫開始，
# 要先有人認領才有老師，所以認領那一步改用「開關打開」的規則，認領完立刻換回原本的規則。
# 其餘的測試跑的都是和正式站一樣的規則。
#
# 只對本機模擬器有效：換規則用的是模擬器專用的網址，正式站沒有這個入口。
import json, os, re, urllib.request

RULES_FILE = os.path.join(os.path.dirname(os.path.abspath(__file__)), '..', 'firestore.rules')
CLOSED = re.compile(r'function claimOpen\(\) \{\s*return false;\s*\}')


def claim_rules(opened, project='demo-gamelevelup', host='127.0.0.1:8796'):
    """opened=True：換上認領打開的規則；False：換回 firestore.rules 原本的內容（認領關閉）"""
    with open(RULES_FILE, encoding='utf-8') as f:
        text = f.read()
    if not CLOSED.search(text):
        raise RuntimeError('firestore.rules 的 claimOpen 不是 return false：認領完要關回來')
    if opened:
        text = CLOSED.sub('function claimOpen() { return true; }', text)
    body = json.dumps({'rules': {'files': [{'name': 'firestore.rules', 'content': text}]}}).encode('utf-8')
    req = urllib.request.Request('http://%s/emulator/v1/projects/%s:securityRules' % (host, project), data=body, method='PUT',
                                 headers={'Content-Type': 'application/json'})
    with urllib.request.urlopen(req, timeout=20) as r:
        if r.status != 200:
            raise RuntimeError('換規則失敗：%s' % r.status)


def claim(page):
    """在老師頁的「第一次設定」畫面按認領。只在這一步把認領打開"""
    claim_rules(True)
    try:
        page.click('#claim')
        page.wait_for_selector('#app:not([hidden])')
    finally:
        claim_rules(False)
