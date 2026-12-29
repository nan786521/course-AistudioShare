// 核心邏輯的測試（不需要模擬器）：node --test tests/core.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import C from '../web/js/core.js';

test('編號補零', () => {
  assert.equal(C.padId(7), '007');
  assert.equal(C.padId(123), '123');
  assert.equal(C.padId(1234), '1234');
});

test('從檔案取名稱與簡介', () => {
  const html = '<html><head><title> 恐龍 &amp; 跑酷\n</title><meta name="description" content="跳過仙人掌"></head></html>';
  assert.equal(C.extractTitle(html), '恐龍 & 跑酷');
  assert.equal(C.extractDescription(html), '跳過仙人掌');
  assert.equal(C.extractTitle('<p>x</p>'), '');
});

test('檢查作品：外部網站與是否像網頁', () => {
  const a = C.analyze('<html><script src="https://cdn.tailwindcss.com/x.js"></script><svg xmlns="http://www.w3.org/2000/svg"></svg></html>');
  assert.deepEqual(a.hosts, ['cdn.tailwindcss.com']);
  assert.equal(a.looksLikeHtml, true);
  assert.equal(C.analyze('只是一段文字').looksLikeHtml, false);
});

test('文字解碼：UTF-8 正常，Big5 的舊檔案不會變亂碼', () => {
  assert.equal(C.decodeHtml(new TextEncoder().encode('遊戲大廳')), '遊戲大廳');
  assert.equal(C.decodeHtml(new Uint8Array([0xB9, 0x43, 0xC0, 0xB8])), '遊戲');   // Big5 的「遊戲」
});

test('作者顯示：選暱稱只給暱稱，選本名才給姓名', () => {
  assert.equal(C.displayAuthor({ mode: 'real', name: '王小明', nick: '小明' }), '王小明');
  assert.equal(C.displayAuthor({ mode: 'nick', name: '王小明', nick: '小明' }), '小明');
  assert.equal(C.displayAuthor({ mode: 'nick', name: '王小明', nick: '' }), '');
});

test('資料檢查', () => {
  const ok = { title: '遊戲', desc: '', cls: '資一甲', seat: 5, name: '王小明', mode: 'nick', nick: '小明' };
  assert.deepEqual(C.checkEntry(ok), []);
  assert.deepEqual(C.checkEntry({ ...ok, mode: 'real', nick: '' }), []);
  assert.equal(C.checkEntry({ ...ok, title: ' ' }).length, 1);
  assert.equal(C.checkEntry({ ...ok, title: 'x'.repeat(61) }).length, 1);
  assert.equal(C.checkEntry({ ...ok, seat: 0 }).length, 1);
  assert.equal(C.checkEntry({ ...ok, seat: 1.5 }).length, 1);
  assert.equal(C.checkEntry({ ...ok, seat: '' }).length, 1);
  assert.equal(C.checkEntry({ ...ok, name: '' }).length, 1);
  assert.equal(C.checkEntry({ ...ok, nick: '' }).length, 1);
  assert.equal(C.checkEntry({ ...ok, mode: 'anon' }).length, 1);
  assert.equal(C.checkEntry({ ...ok, cls: '' }).length, 1);
});

const GAMES = [
  { id: '002', title: '乙', cls: '資一甲', seat: 4, name: '陳小華', mode: 'real', nick: '', online: true, size: 10, chunks: 1, enc: 'gzip', rev: 2 },
  { id: '001', title: '甲', cls: '資一乙', seat: 3, name: '王小明', mode: 'nick', nick: '小明', online: true, size: 20, chunks: 1, enc: 'raw', rev: 1 },
  { id: '003', title: '丙', cls: '資一甲', seat: 9, name: '林小美', mode: 'nick', nick: '小美', online: false },
];

test('公開清單：只放上架中的作品，而且不含姓名座號', () => {
  const s = C.buildSite({}, GAMES, '2026-12-29');
  assert.deepEqual(s.ids, ['001', '002']);
  assert.deepEqual(s.games.map((g) => g.author), ['小明', '陳小華']);
  assert.deepEqual(s.games.map((g) => g.cls), ['資一乙', '資一甲']);
  const text = JSON.stringify(s);
  assert.ok(!text.includes('王小明'), '選暱稱的學生，本名不能出現在公開清單');
  assert.ok(!text.includes('林小美') && !text.includes('小美'), '下架的作品不能出現');
  assert.ok(!text.includes('seat') && !text.includes('"name"'), '座號與姓名欄位不能出現');
  assert.equal(s.mask, 'none');
  assert.equal(s.sort, 'random');
  assert.deepEqual(s.voting, { open: false, round: 'r1', max: 3, show: false, results: {}, voters: 0 });
});

test('公開清單：遮蔽時連資料都不放', () => {
  const a = C.buildSite({ mask: 'author' }, GAMES);
  assert.deepEqual(a.games.map((g) => g.author), ['', '']);
  assert.deepEqual(a.games.map((g) => g.cls), ['資一乙', '資一甲']);
  assert.ok(!JSON.stringify(a).includes('陳小華'));
  const b = C.buildSite({ mask: 'all' }, GAMES);
  assert.deepEqual(b.games.map((g) => g.cls), ['', '']);
  assert.ok(!JSON.stringify(b).includes('資一'));
  assert.equal(C.buildSite({ mask: '亂填', sort: '亂填' }, GAMES).mask, 'none');
});

test('公開清單：投票設定與公布的票數', () => {
  const s = C.buildSite({ voting: { open: true, round: 'r5', max: 99, show: true, results: { '001': 3, '003': 9 }, voters: 4 } }, GAMES);
  assert.equal(s.voting.open, true);
  assert.equal(s.voting.round, 'r5');
  assert.equal(s.voting.max, 10, '每人票數上限 10');
  assert.deepEqual(s.voting.results, { '001': 3 }, '下架作品的票數不公布');
  assert.equal(s.voting.voters, 4);
  const hidden = C.buildSite({ voting: { show: false, results: { '001': 3 }, voters: 4 } }, GAMES);
  assert.deepEqual(hidden.voting.results, {}, '沒公布時票數不能寫進公開清單');
  assert.equal(hidden.voting.voters, 0);
});

test('排序：亂數每個種子不同但固定，依名稱照筆畫，公布結果時依票數', () => {
  const list = Array.from({ length: 12 }, (_, i) => ({ id: C.padId(i + 1), title: '作品' + i }));
  const order = (seed, site = {}) => C.sortGames(list, site, seed).map((g) => g.id).join(',');
  assert.equal(order('a'), order('a'));
  const seen = new Set(Array.from({ length: 30 }, (_, i) => order('seed' + i)));
  assert.ok(seen.size > 25, '不同訪客看到的順序應該不同');
  // 中文依筆畫排：一（1 畫）、二（2 畫）、三（3 畫）
  const t = C.sortGames([{ id: '1', title: '三' }, { id: '2', title: '一' }, { id: '3', title: '二' }], { sort: 'title' }, 'x');
  assert.deepEqual(t.map((g) => g.title), ['一', '二', '三']);
  const v = C.sortGames([{ id: '1', title: '一' }, { id: '2', title: '二' }, { id: '3', title: '三' }],
    { sort: 'title', voting: { show: true, results: { '3': 5, '2': 5, '1': 1 } } }, 'x');
  assert.deepEqual(v.map((g) => g.id), ['2', '3', '1'], '票數相同時照老師設定的排序');
});

test('代碼：只用不易看錯的字元，而且每個字元機率一樣', () => {
  assert.equal(C.CODE_ALPHABET.length, 31);
  for (const ch of '01ILO') assert.ok(!C.CODE_ALPHABET.includes(ch));
  let i = 0;
  const seq = [255, 250, 248, 0, 30, 31, 247, 5, 100];           // 248 以上要丟掉；其餘取除以 31 的餘數
  const code = C.generateCode(6, () => seq[i++]);
  assert.equal(code, '2Z2Z79');
  assert.equal(i, 9);
  const counts = {};
  let n = 0;
  const rnd = () => (n = (n * 1103515245 + 12345) >>> 0, (n >>> 16) & 255);
  const many = C.generateCode(31000, rnd);
  for (const ch of many) counts[ch] = (counts[ch] || 0) + 1;
  assert.equal(Object.keys(counts).length, 31);
  for (const ch of Object.keys(counts)) assert.ok(counts[ch] > 800 && counts[ch] < 1200, ch + ' 出現 ' + counts[ch] + ' 次');
});

test('代碼：輸入時不分大小寫，空白與連字號都可以', () => {
  assert.equal(C.normalizeCode(' k7m-2xq '), 'K7M2XQ');
  assert.equal(C.normalizeCode('K7M 2XQ'), 'K7M2XQ');
  assert.equal(C.normalizeCode(null), '');
  assert.equal(C.normalizeCode('../x/y'), 'XY');
  assert.equal(C.formatCode('K7M2XQ'), 'K7M-2XQ');
  assert.equal(C.formatCode('ABCDEFGH'), 'ABCD-EFGH');
  assert.equal(C.normalizeCode(C.formatCode('ABCDEFGH')), 'ABCDEFGH');
});

test('切塊與接回', () => {
  const u8 = new Uint8Array(2500).map((_, i) => i % 251);
  const parts = C.splitChunks(u8, 1000);
  assert.deepEqual(parts.map((p) => p.length), [1000, 1000, 500]);
  assert.deepEqual(C.joinChunks(parts), u8);
  assert.equal(C.splitChunks(new Uint8Array(1000), 1000).length, 1);
  assert.equal(C.splitChunks(new Uint8Array(0), 1000).length, 1);
  assert.equal(Math.ceil(C.LIMITS.fileBytes / C.LIMITS.chunkBytes), C.LIMITS.maxChunks, '5 MB 的檔案要剛好放得進塊數上限');
});

test('計票：只算這一輪、上架中的作品，同一張票重複的不重算', () => {
  const ballots = [
    { round: 'r2', games: ['001', '002'] },
    { round: 'r2', games: ['001', '001'] },
    { round: 'r2', games: [] },
    { round: 'r1', games: ['002'] },
    { round: 'r2', games: ['999'] },
    null, { round: 'r2' },
  ];
  assert.deepEqual(C.tallyVotes(ballots, 'r2', ['001', '002']), { counts: { '001': 2, '002': 1 }, voters: 2 });
  assert.deepEqual(C.tallyVotes([], 'r2', ['001']), { counts: {}, voters: 0 });
});

// 用假的視窗物件執行存檔程式，確認它給遊戲的 localStorage 行為正確
function runShim(saved) {
  const sent = [];
  const win = {};
  const sandbox = { window: win, parent: { postMessage: (m, o) => sent.push({ m: JSON.parse(JSON.stringify(m)), o }) }, Promise, Object, String, JSON };
  vm.runInNewContext(C.saveShim('007', saved, 'https://example.test'), sandbox);
  return { ls: win.localStorage, ss: win.sessionStorage, sent };
}

test('存檔程式：行為和真正的 localStorage 一樣', async () => {
  const { ls, ss, sent } = runShim({ best: '12' });
  assert.equal(ls.getItem('best'), '12', '之前的存檔要放得回來');
  assert.equal(ls.getItem('none'), null);
  ls.setItem('score', 5);
  ls.level = 3;
  assert.equal(ls.getItem('score'), '5');
  assert.equal(ls.level, '3');
  assert.equal(ls.length, 3);
  assert.deepEqual(Object.keys(ls).sort(), ['best', 'level', 'score']);
  assert.ok('score' in ls);
  assert.equal(ls.key(0), 'best');
  assert.equal(ls.key(9), null);
  delete ls.level;
  ls.removeItem('best');
  assert.equal(ls.length, 1);
  await Promise.resolve();
  assert.equal(sent.length, 1, '同一段程式裡連續寫好幾次只送一次');
  assert.deepEqual(sent[0].m, { arcade: 'save', id: '007', data: { score: '5' } });
  assert.equal(sent[0].o, 'https://example.test', '只送給大廳自己的網址');
  ls.clear();
  await Promise.resolve();
  assert.deepEqual(sent[1].m.data, {});
  ss.setItem('tmp', '1');
  assert.equal(ss.getItem('tmp'), '1');
  await Promise.resolve();
  assert.equal(sent.length, 2, 'sessionStorage 不保存');
});

test('存檔程式：插在最前面，存檔內容不會破壞網頁', () => {
  const html = '<!doctype html><html><head><meta charset="utf-8"><script>var a=1;</script></head><body></body></html>';
  const out = C.wrapGame(html, '007', { k: '</script><script>alert(1)</script>' }, 'https://example.test');
  assert.ok(out.indexOf('<head><script>') > 0);
  assert.equal(out.split('</script>').length, 3, '存檔裡的 </script> 不能提早結束程式');
  assert.ok(out.endsWith('<meta charset="utf-8"><script>var a=1;</script></head><body></body></html>'));
  assert.ok(C.wrapGame('<p>沒有 head</p>', '1', {}, '*').startsWith('<script>'));
});

test('收存檔：格式不對或太大都不收', () => {
  assert.equal(C.acceptSave({ arcade: 'save', id: '007', data: { a: '1' } }, '007'), '{"a":"1"}');
  assert.equal(C.acceptSave({ arcade: 'save', id: '008', data: { a: '1' } }, '007'), null, '別的遊戲的存檔');
  assert.equal(C.acceptSave({ arcade: 'other', id: '007', data: {} }, '007'), null);
  assert.equal(C.acceptSave({ arcade: 'save', id: '007', data: { a: 1 } }, '007'), null, '值必須是文字');
  assert.equal(C.acceptSave({ arcade: 'save', id: '007', data: ['a'] }, '007'), null);
  assert.equal(C.acceptSave({ arcade: 'save', id: '007', data: null }, '007'), null);
  assert.equal(C.acceptSave(null, '007'), null);
  assert.equal(C.acceptSave({ arcade: 'save', id: '007', data: { a: 'x'.repeat(C.LIMITS.saveBytes) } }, '007'), null, '超過大小上限');
});

test('上限數字和安全規則一致', () => {
  const rules = readFileSync(new URL('../firestore.rules', import.meta.url), 'utf8');
  assert.ok(rules.includes('d.size <= ' + C.LIMITS.fileBytes));
  assert.ok(rules.includes('d.chunks <= ' + C.LIMITS.maxChunks));
  assert.ok(rules.includes('d.title.size() <= ' + C.LIMITS.title));
  assert.ok(rules.includes('d.desc.size() <= ' + C.LIMITS.desc));
  assert.ok(rules.includes('d.name.size() <= ' + C.LIMITS.name));
  assert.ok(rules.includes('d.nick.size() <= ' + C.LIMITS.nick));
  assert.ok(rules.includes('d.file.size() <= ' + C.LIMITS.file));
  assert.ok(C.LIMITS.chunkBytes <= 950000, '每塊大小不能超過規則允許的 950000');
  const slots = (rules.match(/session\(\)\.key \+ '_\d'/g) || []).length;
  assert.equal(slots, C.LIMITS.slots);
});

test('大小顯示', () => {
  assert.equal(C.formatSize(551340), '538 KB');
  assert.equal(C.formatSize(5 * 1024 * 1024), '5.0 MB');
  assert.equal(C.formatSize(10), '1 KB');
});
