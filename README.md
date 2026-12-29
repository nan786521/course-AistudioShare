# 遊戲大廳

同學用 AI Studio 製作的網頁遊戲集結，點進去就能試玩。

網址：https://tncvs-gamelevelup.web.app

舊網址 https://nan786521.github.io/course-AistudioShare/ 會自動轉到上面這個。

老師怎麼用，請看[使用說明](使用說明.md)。

## 線上版有什麼

| 頁面 | 給誰 | 做什麼 |
|------|------|--------|
| `/` | 所有人 | 大廳：看作品、搜尋、依班級篩選、投票（開放時） |
| `/play.html` | 所有人 | 試玩；每個遊戲關在隔離區裡執行 |
| `/submit.html` | 學生 | 輸入代碼後交作品（先經過自動檢查）、看審核結果、交更新版 |
| `/teacher.html` | 老師 | 審核、上下架、班級與代碼、作者遮蔽、排序、投票 |

學生沒有學校 Google 帳號，所以用老師發的代碼驗證；每個班可以各自選「全班共用一組」或「每人一組」。
老師用學校 Google 帳號登入。學生交的作品要老師核准才會出現在大廳。

## 架構

純靜態網頁（沒有建置步驟）加上 Firebase 免費方案：

- Hosting：放 `web/` 裡的頁面
- Authentication：老師用 Google 登入，學生端是匿名身分加上代碼換來的通行證
- Firestore：所有資料，包含遊戲檔本身（壓縮後切塊存放，單檔上限 5 MB）

沒有後端程式，誰能讀寫什麼全部寫在 `firestore.rules`。
Firebase 的連線設定由 Hosting 在 `/__/firebase/init.js` 提供，不放在這個 repo 裡。

### 學生的遊戲怎麼關住

學生的遊戲是別人寫的程式，要當成不可信任的內容。防護分兩段：

**收件時的自動檢查**（`core.js` 的 `scan`／`judge`，加上 `check.html` 的試跑）

- 規則式：內嵌金鑰、密碼輸入欄、`top.location`、WebRTC、挖礦程式、下載執行檔、編碼後才執行的程式 → 拒收
- 試跑約 8 秒：卡死或當掉、連到檔案裡沒有明寫的網站、想把畫面換成別的網頁 → 拒收
- 解壓縮時邊解邊量，超過 5 MB 就中止（壓縮炸彈）
- 學生端沒通過就不能送出；學生端的檢查可以被繞過，所以老師核准時會拿實際存放的內容再檢查一次，那一次才是把關的地方

**執行時的強制限制**（檢查漏掉也照樣生效）

1. `iframe sandbox`，不給同源權限：讀不到大廳的登入狀態與其他遊戲的存檔，不能開新視窗、不能下載、不能把整頁帶走
2. 連線白名單：包裝作品時在最前面加一段內容安全政策，只放行檔案裡明文出現的網站；執行時才拼出來的網址一律連不出去
3. 外層頁面設 `frame-src 'none'`：作品不能把自己的畫面換成外部網頁，也不能內嵌別的網頁
4. 守門程式（`core.js` 的 `guardMain`，貼在作品最前面）：每秒報平安，外層連續 8 秒沒收到就停掉作品；對話框太多就停用；WebRTC 拿掉；存檔改放記憶體，由外層代為保存

**已知限制**

- 卡死偵測靠的是作品在另一個程序裡執行，Chrome／Edge 才有；其他瀏覽器遇到卡死的作品，可能要自己關分頁
- 自動檢查看的是「做了什麼」，不是「內容好不好」：不當的文字或圖片、騙人的畫面，還是要老師預覽時看
- 連線白名單擋不住「檔案裡明寫的網站」，核准時會列給老師看
- 一組外流的班級代碼最多能塞進約 855 MB（免費空間 1 GB），發現時重設代碼、刪掉那批作品

```
web/              線上版的頁面（發布到 Firebase Hosting）
  check.html      試跑作品用的頁面（交作品頁與老師頁內嵌它）
  js/core.js      不碰網路的邏輯（檢查檔案、排序、代碼、切塊、計票、隔離包裝、守門程式）
  js/fb.js        和 Firebase 打交道的共用部分
firestore.rules   存取規則
tests/            測試
docs/             舊網址的轉址頁（GitHub Pages），以及舊版留下的範例作品檔
```

## 測試

```
cd tests && npm install && cd ..

# 核心邏輯
node --test tests/core.test.mjs

# 存取規則（會自動啟動本機模擬器）
firebase emulators:exec --only firestore --project demo-gamelevelup "node --test tests/rules.test.mjs"

# 整套操作流程：先啟動模擬器與一個開了遠端偵錯埠 9333 的瀏覽器，再執行
firebase emulators:start --only auth,firestore,hosting --project demo-gamelevelup
python tests/e2e.py
python tests/dialogs.py
python tests/reads.py
```

測試一律用 `demo-gamelevelup` 這個假專案在本機模擬器上跑，不會碰到正式資料。

`dialogs.py` 另外放，是因為自動化工具接著的時候，隔離區裡的作品一跳出真的對話框，Edge 會整個當掉
（不接自動化工具則正常）。它先用自動化工具上架測試作品，中斷連線後再只看分頁清單來判定。

`reads.py` 量老師頁每個動作讀了幾筆資料。免費方案一天只能讀 5 萬筆，所以老師頁平常只重讀有變動的那幾筆
（`teacher.js` 的 `saveSite`、`refreshSubs`、`refreshClass`），全部重讀只在開啟頁面和按「重新整理」時做。
這個測試先放進一批舊資料，確認讀取筆數不會跟著舊資料的數量成長。改老師頁時不要再加回「做完就全部重讀」。

測試檔裡的「壞東西」（挖礦程式的名稱、像金鑰的字串）都是拆開寫的，
完整寫出來會被防毒軟體當成真的而刪掉檔案，也會被 GitHub 的金鑰掃描擋下。

Windows 上的本機模擬器不會套用 `firebase.json` 裡的回應標頭（包含內容安全政策），
標頭要在正式站上確認：`curl -sI https://tncvs-gamelevelup.web.app/teacher.html`。

## 發布

```
firebase deploy --only hosting,firestore --project tncvs-gamelevelup
```

登入方式（Google、匿名）的設定檔含管理者信箱，只留在本機，不進版控。

## 全新建置

目前這個站已經有管理者，平常用不到這一段。只有把整套系統搬到一個全新的 Firebase 專案
（資料庫裡還沒有 `config/owner`）時才需要。

老師頁的「認領」平常是關著的：`firestore.rules` 裡的 `claimOpen()` 回傳 `false`。
開著的時候，任何學校 Google 帳號都能搶先認領成為管理者，所以只在認領的那幾分鐘打開：

1. 把 `claimOpen()` 改成 `return true;`，部署規則（`firebase deploy --only firestore:rules`）。
2. 用自己的學校帳號登入老師頁，按「認領」。
3. 改回 `return false;`，再部署一次。

`tests/rules.test.mjs` 會檢查 `claimOpen()` 是關著的，忘了改回來，測試就會失敗。
關著的時候，就算 `config/owner` 被人從主控台誤刪，也沒有人能從網頁把管理權拿走；
要換管理者，直接在主控台把那份文件的 `uid` 改成新管理者的即可。
