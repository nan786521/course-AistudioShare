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
| `/submit.html` | 學生 | 輸入代碼後交作品、看審核結果、交更新版 |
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

學生的遊戲是別人寫的程式，一律放在沒有同源權限的 `iframe sandbox` 裡執行：
讀不到大廳的登入狀態與其他遊戲的存檔，也不能把頁面帶去別的網址。
遊戲的存檔由外層頁面代為保存，每個遊戲各自一份。

```
web/              線上版的頁面（發布到 Firebase Hosting）
  js/core.js      不碰網路的邏輯（檢查檔案、排序、代碼、切塊、計票、隔離包裝）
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
```

測試一律用 `demo-gamelevelup` 這個假專案在本機模擬器上跑，不會碰到正式資料。

Windows 上的本機模擬器不會套用 `firebase.json` 裡的回應標頭（包含內容安全政策），
標頭要在正式站上確認：`curl -sI https://tncvs-gamelevelup.web.app/teacher.html`。

## 發布

```
firebase deploy --only hosting,firestore --project tncvs-gamelevelup
```

登入方式（Google、匿名）的設定檔含管理者信箱，只留在本機，不進版控。
