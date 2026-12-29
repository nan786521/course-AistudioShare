// 資料庫安全規則的測試。在本機模擬器上跑，不會碰到正式資料：
//   firebase emulators:exec --only firestore --project demo-gamelevelup "node --test tests/rules.test.mjs"
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { initializeTestEnvironment, assertSucceeds, assertFails } from '@firebase/rules-unit-testing';
import firebase from 'firebase/compat/app';
import 'firebase/compat/firestore';

const now = () => firebase.firestore.FieldValue.serverTimestamp();
const bytes = (n) => firebase.firestore.Blob.fromUint8Array(new Uint8Array(n));

const GOOGLE = (email) => ({ email, email_verified: true, firebase: { sign_in_provider: 'google.com' } });
const ANON = { firebase: { sign_in_provider: 'anonymous' } };

const PROJECT = 'demo-gamelevelup';
const RULES = readFileSync(new URL('../firestore.rules', import.meta.url), 'utf8');
// 認領平常是關著的（firestore.rules 的 claimOpen）。全新建置時要暫時打開，
// 所以另外準備一份「打開」的規則，只在測認領本身的時候換上去，測完換回來
const CLAIM_CLOSED = /function claimOpen\(\) \{\s*return false;\s*\}/;
const OPEN_RULES = RULES.replace(CLAIM_CLOSED, 'function claimOpen() { return true; }');

async function loadRules(text) {
  const r = await fetch('http://' + process.env.FIRESTORE_EMULATOR_HOST + '/emulator/v1/projects/' + PROJECT + ':securityRules', {
    method: 'PUT',
    body: JSON.stringify({ rules: { files: [{ name: 'firestore.rules', content: text }] } }),
  });
  if (!r.ok) throw new Error('換規則失敗：' + r.status + ' ' + (await r.text()));
}
async function withClaimOpen(fn) {
  await loadRules(OPEN_RULES);
  try { await fn(); } finally { await loadRules(RULES); }
}

let env;
let owner, coTeacher, staff, gmail, visitor;

before(async () => {
  env = await initializeTestEnvironment({ projectId: PROJECT, firestore: { rules: RULES } });
});
after(async () => { await env.cleanup(); });

// 每個測試都從同一份乾淨資料開始
beforeEach(async () => {
  await env.clearFirestore();
  await env.withSecurityRulesDisabled(async (ctx) => {
    const db = ctx.firestore();
    await db.doc('config/owner').set({ uid: 'T1', at: new Date() });
    await db.doc('teachers/T2').set({ at: new Date() });
    await db.doc('teachers/G1').set({ at: new Date() });           // 不是學校帳號，放進名單也不該有權限
    await db.doc('config/state').set({ nextId: 4 });
    await db.doc('config/site').set({
      v: 1, mask: 'none', sort: 'random',
      voting: { open: false, round: 'r1', max: 2 },
      ids: ['001', '002', '003'],
      games: [{ id: '001', title: '甲' }, { id: '002', title: '乙' }, { id: '003', title: '丙' }],
    });
    await db.doc('classes/c1').set({ name: '資一甲', mode: 'class', submitOpen: true, cap: 3 });
    await db.doc('quota/c1').set({ n: 0, last: '' });
    await db.doc('codes/ABC234').set({ classId: 'c1', cls: '資一甲', kind: 'class', seat: 0 });
    await db.doc('classes/c2').set({ name: '資一乙', mode: 'person', submitOpen: true, cap: 100 });
    await db.doc('quota/c2').set({ n: 0, last: '' });
    await db.doc('codes/PERS0005').set({ classId: 'c2', cls: '資一乙', kind: 'person', seat: 5 });
    await db.doc('games/001').set({ title: '甲', cls: '資一甲', seat: 3, name: '王小明', online: true });
    await db.doc('games/001/chunks/1_0').set({ data: bytes(10), pub: true });
    await db.doc('games/002').set({ title: '乙', cls: '資一甲', seat: 4, name: '陳小華', online: false });
    await db.doc('games/002/chunks/1_0').set({ data: bytes(10), pub: false });
  });
  owner = env.authenticatedContext('T1', GOOGLE('t1@mail.tncvs.tn.edu.tw')).firestore();
  coTeacher = env.authenticatedContext('T2', GOOGLE('t2@mail.tncvs.tn.edu.tw')).firestore();
  staff = env.authenticatedContext('T3', GOOGLE('t3@mail.tncvs.tn.edu.tw')).firestore();   // 學校帳號但不在名單
  gmail = env.authenticatedContext('G1', GOOGLE('someone@gmail.com')).firestore();
  visitor = env.unauthenticatedContext().firestore();
});

const anon = (uid) => env.authenticatedContext(uid, ANON).firestore();

// ── 輔助：產生合法資料 ──
const classSession = (uid) => ({ code: 'ABC234', classId: 'c1', cls: '資一甲', kind: 'class', seat: 0, key: 'u_' + uid + '_c1', at: now() });
const personSession = (code = 'PERS0005') => ({ code, classId: 'c2', cls: '資一乙', kind: 'person', seat: 5, key: 'p_c2_5', at: now() });

// 通行證是兩份文件：sessions/{uid}（本人讀得到）和 sessions/{uid}/secret/code（代碼存根，誰都讀不到）。
// 上面兩個函式為了好寫，把代碼和通行證內容放在同一個物件裡；這裡拆成兩份。
const secretOf = (db, uid) => db.doc('sessions/' + uid + '/secret/code');
/** 把兩份都刪掉 */
function quit(db, uid) {
  const b = db.batch();
  b.delete(db.doc('sessions/' + uid));
  b.delete(secretOf(db, uid));
  return b.commit();
}
/** 只做「一起建立」這一步 */
function issue(db, uid, { code, ...sess }) {
  const b = db.batch();
  b.set(db.doc('sessions/' + uid), sess);
  b.set(secretOf(db, uid), { code });
  return b.commit();
}
/** 和網頁的 join 一樣：先把舊的交出去，再一起建立 */
async function enter(db, uid, data) {
  // 這一步本人一定做得到。被拒絕的話丟一個不一樣的錯誤，免得 assertFails(enter(…)) 因為別的原因而通過
  try { await quit(db, uid); } catch (e) { throw new Error('交出舊通行證這一步就被拒絕了（測試寫錯了？）：' + e.message); }
  return issue(db, uid, data);
}

async function joinClass(uid) {
  const db = anon(uid);
  await assertSucceeds(enter(db, uid, classSession(uid)));
  return db;
}
async function joinPerson(uid) {
  const db = anon(uid);
  await assertSucceeds(enter(db, uid, personSession()));
  return db;
}

const subData = (uid, over = {}) => ({
  key: 'u_' + uid + '_c1', uid, classId: 'c1', cls: '資一甲', seat: 7, name: '林同學', mode: 'nick', nick: '小林',
  title: '我的遊戲', desc: '簡介', file: 'game.html', size: 1000, stored: 400, chunks: 2, enc: 'gzip',
  status: 'uploading', rev: 1, note: '', gameId: '', created: now(), updated: now(), ...over,
});

// 新交作品：作品文件和班級計數要在同一次寫入
function createSub(db, uid, slot = 0, over = {}, quota = {}) {
  const id = (over.key || 'u_' + uid + '_c1') + '_' + slot;
  const b = db.batch();
  b.set(db.doc('submissions/' + id), subData(uid, over));
  b.update(db.doc('quota/' + (quota.classId || over.classId || 'c1')), {
    n: firebase.firestore.FieldValue.increment(quota.by ?? 1), last: quota.last ?? id,
  });
  return b.commit();
}

// ═════════════ 訪客（沒有登入） ═════════════

test('訪客：讀得到公開清單，但不能改', async () => {
  await assertSucceeds(visitor.doc('config/site').get());
  await assertFails(visitor.doc('config/site').set({ games: [] }));
  await assertFails(visitor.doc('config/site').update({ mask: 'none' }));
});

test('訪客：上架中的遊戲內容讀得到，下架的讀不到，也不能列出或寫入', async () => {
  await assertSucceeds(visitor.doc('games/001/chunks/1_0').get());
  await assertFails(visitor.doc('games/002/chunks/1_0').get());
  await assertFails(visitor.collection('games/001/chunks').get());
  await assertFails(visitor.doc('games/001/chunks/1_0').set({ data: bytes(5), pub: true }));
  await assertFails(visitor.doc('games/001/chunks/9_0').set({ data: bytes(5), pub: true }));
});

test('訪客：其他資料一律讀不到', async () => {
  for (const p of ['games/001', 'classes/c1', 'codes/ABC234', 'quota/c1', 'config/owner', 'config/state',
    'teachers/T2', 'sessions/x', 'submissions/u_x_c1_0', 'votes/u_x_c1']) {
    await assertFails(visitor.doc(p).get());
  }
  for (const c of ['games', 'classes', 'codes', 'submissions', 'votes', 'sessions', 'teachers', 'quota']) {
    await assertFails(visitor.collection(c).get());
  }
});

// ═════════════ 老師身分 ═════════════

test('認領：這份規則裡是關著的；就算認領者文件不見了，也沒有人能從網頁認領', async () => {
  assert.match(RULES, CLAIM_CLOSED, 'firestore.rules 的 claimOpen 必須是 return false（認領完要關回來）');
  assert.notEqual(OPEN_RULES, RULES);
  await env.withSecurityRulesDisabled((ctx) => ctx.firestore().doc('config/owner').delete());
  await assertFails(staff.doc('config/owner').set({ uid: 'T3', at: now() }));               // 格式完全正確的學校帳號
  await assertFails(owner.doc('config/owner').set({ uid: 'T1', at: now() }));               // 原本的認領者也一樣
  await assertFails(coTeacher.doc('config/owner').set({ uid: 'T2', at: now() }));
  await assertFails(gmail.doc('config/owner').set({ uid: 'G1', at: now() }));
  await assertFails(anon('A1').doc('config/owner').set({ uid: 'A1', at: now() }));
  await assertFails(visitor.doc('config/owner').set({ uid: 'x', at: now() }));
  // 沒有認領者時，名單上的老師仍然能管理，但沒有人是認領者（不能動老師名單）
  await assertSucceeds(coTeacher.doc('config/site').update({ sort: 'title' }));
  await assertFails(coTeacher.doc('teachers/T9').set({ at: now() }));
  await assertFails(owner.doc('config/site').update({ sort: 'title' }));
});

test('認領（全新建置時暫時打開）：還沒有人認領時，學校 Google 帳號可以認領自己', async () => {
  await env.withSecurityRulesDisabled((ctx) => ctx.firestore().doc('config/owner').delete());
  await withClaimOpen(async () => {
    await assertFails(gmail.doc('config/owner').set({ uid: 'G1', at: now() }));             // 不是學校帳號
    await assertFails(anon('A1').doc('config/owner').set({ uid: 'A1', at: now() }));        // 匿名登入
    await assertFails(visitor.doc('config/owner').set({ uid: 'x', at: now() }));
    await assertFails(staff.doc('config/owner').set({ uid: 'T1', at: now() }));             // 幫別人認領
    await assertFails(staff.doc('config/owner').set({ uid: 'T3', at: now(), role: 'x' }));  // 多塞欄位
    await assertFails(staff.doc('config/owner').set({ uid: 'T3' }));                        // 少了時間
    await assertFails(staff.doc('config/owner').set({ at: now() }));                        // 少了是誰
    await assertFails(staff.doc('config/owner').set({ uid: 'T3', at: new Date(2020, 0, 1) }));
    await assertSucceeds(staff.doc('config/owner').set({ uid: 'T3', at: now() }));
    await assertSucceeds(staff.doc('config/site').update({ sort: 'title' }));                // 認領後就是老師
    // 開著的期間，已經有人認領就不能再搶
    await assertFails(coTeacher.doc('config/owner').set({ uid: 'T2', at: now() }));
    await assertFails(staff.doc('config/owner').delete());
  });
  // 關回來之後，剛才認領的人照樣是老師
  await assertSucceeds(staff.doc('config/site').update({ sort: 'random' }));
  await assertFails(owner.doc('config/site').update({ sort: 'title' }));                     // T1 不再是認領者
});

test('認領：已經有人認領後，誰都不能再改或刪', async () => {
  await assertFails(staff.doc('config/owner').set({ uid: 'T3', at: now() }));
  await assertFails(coTeacher.doc('config/owner').set({ uid: 'T2', at: now() }));
  await assertFails(owner.doc('config/owner').update({ uid: 'T2' }));
  await assertFails(owner.doc('config/owner').delete());
});

test('老師：認領者與名單內的學校帳號可以管理，其他人不行', async () => {
  await assertSucceeds(owner.doc('config/site').update({ mask: 'author' }));
  await assertSucceeds(coTeacher.doc('config/site').update({ mask: 'all' }));
  await assertFails(staff.doc('config/site').update({ mask: 'none' }));       // 學校帳號但不在名單
  await assertFails(gmail.doc('config/site').update({ mask: 'none' }));       // 在名單但不是學校帳號
  await assertFails(anon('A1').doc('config/site').update({ mask: 'none' }));
  await assertFails(staff.collection('submissions').get());
  await assertFails(staff.doc('games/001').get());
});

test('老師：登入方式不是 Google、或信箱未驗證，即使信箱是學校的也不算', async () => {
  const pw = env.authenticatedContext('T1', { email: 't1@mail.tncvs.tn.edu.tw', email_verified: true, firebase: { sign_in_provider: 'password' } }).firestore();
  const unverified = env.authenticatedContext('T1', { email: 't1@mail.tncvs.tn.edu.tw', email_verified: false, firebase: { sign_in_provider: 'google.com' } }).firestore();
  const lookalike = env.authenticatedContext('T1', GOOGLE('t1@mail.tncvs.tn.edu.tw.evil.com')).firestore();
  const lookalike2 = env.authenticatedContext('T1', GOOGLE('t1@evilmail.tncvs.tn.edu.tw')).firestore();
  for (const db of [pw, unverified, lookalike, lookalike2]) {
    await assertFails(db.doc('config/site').update({ mask: 'none' }));
    await assertFails(db.doc('games/001').get());
  }
});

test('老師名單：只有認領者能增減', async () => {
  await assertSucceeds(owner.doc('teachers/T3').set({ at: now() }));
  await assertSucceeds(staff.doc('config/site').update({ mask: 'none' }));    // 被加入後就有權限
  await assertFails(coTeacher.doc('teachers/T9').set({ at: now() }));
  await assertFails(coTeacher.doc('teachers/T3').delete());
  await assertFails(staff.doc('teachers/T9').set({ at: now() }));
  await assertSucceeds(owner.doc('teachers/T3').delete());
  await assertFails(staff.doc('config/site').update({ mask: 'none' }));
  await assertSucceeds(coTeacher.doc('teachers/T2').get());                    // 看得到自己在不在名單
  await assertFails(coTeacher.doc('teachers/T3').get());
});

test('老師：可以管理班級、代碼、作品與投票資料', async () => {
  await assertSucceeds(owner.doc('classes/c3').set({ name: '資一丙', mode: 'class', submitOpen: false, cap: 100 }));
  await assertSucceeds(owner.doc('quota/c3').set({ n: 0, last: '' }));
  await assertSucceeds(owner.doc('codes/NEWCODE2').set({ classId: 'c3', cls: '資一丙', kind: 'class', seat: 0 }));
  await assertSucceeds(owner.collection('codes').where('classId', '==', 'c1').get());
  await assertSucceeds(owner.collection('classes').get());
  await assertSucceeds(owner.doc('games/004').set({ title: '丁' }));
  await assertSucceeds(owner.doc('games/004/chunks/1_0').set({ data: bytes(5), pub: true }));
  await assertSucceeds(owner.collection('games').get());
  await assertSucceeds(owner.doc('games/002/chunks/1_0').get());               // 下架的老師仍讀得到
  await assertSucceeds(owner.collection('submissions').where('status', '==', 'pending').get());
  await assertSucceeds(owner.collection('votes').where('round', '==', 'r1').get());
  await assertSucceeds(owner.doc('config/state').set({ nextId: 5 }));
});

// ═════════════ 代碼與通行證 ═════════════

test('代碼：登入後知道代碼才查得到，不能列出', async () => {
  const db = anon('A1');
  await assertSucceeds(db.doc('codes/ABC234').get());
  await assertSucceeds(db.doc('codes/NOPE99').get());          // 查無此代碼（回傳不存在，不是錯誤）
  await assertFails(db.collection('codes').get());
  await assertFails(db.collection('codes').where('classId', '==', 'c1').get());
  await assertFails(db.doc('codes/MINE01').set({ classId: 'c1', cls: '資一甲', kind: 'class', seat: 0 }));
  await assertFails(db.doc('codes/ABC234').delete());
});

test('通行證：內容要和代碼文件一致才建得起來', async () => {
  const db = anon('A1');
  const good = classSession('A1');
  await assertFails(enter(db, 'A1', { ...good, code: 'NOPE99' }));               // 代碼不存在
  await assertFails(enter(db, 'A1', { ...good, classId: 'c2' }));                // 換成別班
  await assertFails(enter(db, 'A1', { ...good, cls: '資一乙' }));
  await assertFails(enter(db, 'A1', { ...good, kind: 'person' }));
  await assertFails(enter(db, 'A1', { ...good, seat: 5 }));
  await assertFails(enter(db, 'A1', { ...good, key: 'u_A2_c1' }));                  // 冒用別人的 key
  await assertFails(enter(db, 'A1', { ...good, key: 'p_ABC234' }));
  await assertFails(enter(db, 'A1', { ...good, extra: 1 }));
  await assertFails(enter(db, 'A1', { ...good, at: new Date(2020, 0, 1) }));
  await assertFails(issue(db, 'A2', classSession('A2')));                        // 寫到別人的位置
  await assertFails(quit(db, 'A2'));
  await assertFails(enter(db, 'A1', { ...good, code: 'abc/234' }));
  await assertSucceeds(enter(db, 'A1', good));
  const mine = await assertSucceeds(db.doc('sessions/A1').get());
  assert.deepEqual(Object.keys(mine.data()).sort(), ['at', 'classId', 'cls', 'key', 'kind', 'seat'], '通行證裡沒有代碼');
  await assertFails(anon('A2').doc('sessions/A1').get());
  await assertFails(visitor.doc('sessions/A1').get());
});

test('通行證：代碼寫進存根之後，本人、別人、老師都讀不回來', async () => {
  const a = await joinPerson('P1');
  for (const db of [a, anon('P2'), visitor, staff, coTeacher, owner]) {
    await assertFails(secretOf(db, 'P1').get());
    await assertFails(db.collection('sessions/P1/secret').get());
    await assertFails(db.collectionGroup('secret').get());
  }
  // 代碼也不能塞回通行證裡（多一個欄位就建不起來）
  await assertSucceeds(quit(a, 'P1'));
  const { code, ...sess } = personSession();
  const both = a.batch();
  both.set(a.doc('sessions/P1'), { ...sess, code });
  both.set(secretOf(a, 'P1'), { code });
  await assertFails(both.commit());
});

test('通行證：兩份要一起建立，建立之後都不能改', async () => {
  const db = anon('A1');
  const { code, ...sess } = classSession('A1');
  // 只建其中一份
  await assertFails(db.doc('sessions/A1').set(sess));
  await assertFails(db.doc('sessions/A1').set({ ...sess, code }));               // 舊格式（代碼放在通行證裡）
  await assertFails(secretOf(db, 'A1').set({ code }));
  // 存根的格式
  const withSecret = (data, name = 'code') => {
    const b = db.batch();
    b.set(db.doc('sessions/A1'), sess);
    b.set(db.doc('sessions/A1/secret/' + name), data);
    return b.commit();
  };
  await assertFails(withSecret({ code, extra: 1 }));
  await assertFails(withSecret({}));
  await assertFails(withSecret({ code }, 'other'));                              // 存根只能叫 code
  await assertFails(withSecret({ code: 'PERS0005' }));                           // 存根的代碼和通行證內容對不上
  await assertSucceeds(withSecret({ code }));
  await assertSucceeds(db.doc('classes/c1').get());
  // 建立之後：不能改時間、不能整份重寫、不能換存根
  await assertFails(db.doc('sessions/A1').update({ at: now() }));
  await assertFails(db.doc('sessions/A1').set({ ...sess, at: now() }));
  await assertFails(secretOf(db, 'A1').set({ code }));
  await assertFails(secretOf(db, 'A1').update({ code: 'PERS0005' }));
  await assertFails(issue(db, 'A1', classSession('A1')));                        // 沒先交出舊的，不能直接再建
  // 別人不能動、也不能幫忙建
  const other = anon('A2');
  await assertFails(secretOf(other, 'A1').delete());
  await assertFails(issue(other, 'A1', classSession('A1')));
  // 只刪存根：通行證立刻失效，也補不回去；只能整組重來
  await assertSucceeds(secretOf(db, 'A1').delete());
  await assertFails(db.doc('classes/c1').get());
  await assertFails(secretOf(db, 'A1').set({ code }));
  await assertFails(issue(db, 'A1', classSession('A1')));
  await assertSucceeds(enter(db, 'A1', classSession('A1')));
  await assertSucceeds(db.doc('classes/c1').get());
  // 只刪通行證、存根還在：也要整組重來
  await assertSucceeds(db.doc('sessions/A1').delete());
  await assertFails(issue(db, 'A1', classSession('A1')));
  await assertSucceeds(enter(db, 'A1', classSession('A1')));
});

test('通行證：每人一組的代碼，身分是「班級＋座號」；可以換成另一個代碼', async () => {
  const db = anon('A1');
  await assertFails(enter(db, 'A1', { ...personSession(), key: 'u_A1_c1' }));
  await assertFails(enter(db, 'A1', { ...personSession(), key: 'p_PERS0005' }));
  await assertFails(enter(db, 'A1', { ...personSession(), key: 'p_c2_6' }));     // 冒用別的座號
  await assertFails(enter(db, 'A1', { ...personSession(), key: 'p_c1_5' }));     // 冒用別班
  await assertFails(enter(db, 'A1', { ...personSession(), seat: 6 }));
  await assertSucceeds(enter(db, 'A1', personSession()));
  await assertSucceeds(enter(db, 'A1', classSession('A1')));       // 改用班級代碼
  await assertSucceeds(db.doc('sessions/A1').delete());
});

test('班級資料：有該班通行證才讀得到，別班讀不到', async () => {
  const a = await joinClass('A1');
  await assertSucceeds(a.doc('classes/c1').get());
  await assertFails(a.doc('classes/c2').get());
  await assertFails(a.collection('classes').get());
  await assertFails(a.doc('classes/c1').update({ submitOpen: false }));
  await assertFails(anon('A9').doc('classes/c1').get());                      // 沒有通行證
});

// ═════════════ 交作品 ═════════════

test('交作品：正常流程（建立 → 上傳內容 → 送審）', async () => {
  const a = await joinClass('A1');
  await assertSucceeds(createSub(a, 'A1'));
  await assertSucceeds(a.doc('submissions/u_A1_c1_0/chunks/0').set({ data: bytes(950000) }));
  await assertSucceeds(a.doc('submissions/u_A1_c1_0/chunks/1').set({ data: bytes(100) }));
  await assertSucceeds(a.doc('submissions/u_A1_c1_0').update({ status: 'pending', updated: now() }));
  await assertSucceeds(a.doc('submissions/u_A1_c1_0').get());
  await assertSucceeds(a.collection('submissions').where('key', '==', 'u_A1_c1').get());
  await assertSucceeds(a.collection('submissions/u_A1_c1_0/chunks').get());
});

test('交作品：沒有通行證、或沒有同時加計數，都不能交', async () => {
  const none = anon('A9');
  await assertFails(createSub(none, 'A9'));
  const a = await joinClass('A1');
  await assertFails(a.doc('submissions/u_A1_c1_0').set(subData('A1')));                       // 沒加計數
  await assertFails(createSub(a, 'A1', 0, {}, { by: 2 }));                                 // 計數一次加二
  await assertFails(createSub(a, 'A1', 0, {}, { by: 0 }));
  await assertFails(createSub(a, 'A1', 0, {}, { last: 'u_A1_c1_1' }));                        // 計數指向別的文件
  await assertFails(createSub(a, 'A1', 0, {}, { classId: 'c2' }));                         // 加到別班的計數
  await assertFails(a.doc('quota/c1').update({ n: 1, last: 'u_A1_c1_0' }));                   // 只加計數、沒交作品
  await assertFails(a.doc('quota/c1').set({ n: 0, last: '' }));                            // 把計數歸零
  await assertFails(a.doc('quota/c1').get());
});

test('交作品：欄位不合規定就擋下', async () => {
  const a = await joinClass('A1');
  const bad = [
    { status: 'pending' }, { status: 'approved' }, { rev: 2 }, { note: '通過' }, { gameId: '001' },
    { size: 5242881 }, { size: 0 }, { stored: 5242881 }, { chunks: 7 }, { chunks: 0 }, { enc: 'zip' },
    { title: '' }, { title: 'x'.repeat(61) }, { desc: 'x'.repeat(201) }, { name: '' }, { name: 'x'.repeat(21) },
    { seat: 0 }, { seat: 100 }, { seat: '7' }, { mode: 'anon' }, { mode: 'nick', nick: '' }, { nick: 'x'.repeat(21) },
    { classId: 'c2' }, { cls: '資一乙' }, { uid: 'A2' }, { file: 'x'.repeat(121) },
    { created: new Date(2020, 0, 1) }, { updated: new Date(2020, 0, 1) }, { extra: 1 },
  ];
  for (const over of bad) await assertFails(createSub(a, 'A1', 0, over));
  await assertFails(createSub(a, 'A1', 3));                                                // 超出每人 3 個位置
  await assertFails(createSub(a, 'A1', 0, { key: 'u_A2_c1' }));                               // 寫到別人的位置
  await assertSucceeds(createSub(a, 'A1', 0, { mode: 'real', nick: '' }));                 // 顯示本名時暱稱可以空白
});

test('交作品：每班有收件上限，滿了就不能再交', async () => {
  const a = await joinClass('A1');
  await assertSucceeds(createSub(a, 'A1', 0));
  await assertSucceeds(createSub(a, 'A1', 1));
  await assertSucceeds(createSub(a, 'A1', 2));
  const b = await joinClass('A2');
  await assertFails(createSub(b, 'A2', 0));                                                // c1 的上限是 3
  await assertSucceeds(owner.doc('classes/c1').update({ cap: 4 }));
  await assertSucceeds(createSub(b, 'A2', 0));
});

test('交作品：同一個位置不能重複建立來灌計數', async () => {
  const a = await joinClass('A1');
  await assertSucceeds(createSub(a, 'A1', 0));
  await assertFails(createSub(a, 'A1', 0));
});

test('交作品：班級關閉收件後不能交、也不能重交', async () => {
  const a = await joinClass('A1');
  await assertSucceeds(createSub(a, 'A1', 0));
  const d = a.doc('submissions/u_A1_c1_0');
  const snap = (await d.get()).data();
  const again = { ...snap, status: 'uploading', rev: snap.rev + 1, updated: now() };
  await assertSucceeds(owner.doc('classes/c1').update({ submitOpen: false }));
  await assertFails(createSub(a, 'A1', 1));
  await assertFails(d.set(again));
  await assertSucceeds(d.update({ status: 'pending', updated: now() }));                   // 已經在傳的可以傳完送審
  await assertSucceeds(owner.doc('classes/c1').update({ submitOpen: true }));
  await assertSucceeds(d.set(again));                                                      // 重新開放後就能重交
});

test('交作品：每人一組的代碼，座號必須和代碼綁定的一致', async () => {
  const p = await joinPerson('P1');
  const base = { key: 'p_c2_5', classId: 'c2', cls: '資一乙' };
  await assertFails(createSub(p, 'P1', 0, { ...base, seat: 6 }));
  await assertSucceeds(createSub(p, 'P1', 0, { ...base, seat: 5 }));
  // 同一個代碼在另一台裝置登入，看得到也改得到同一份作品
  const p2 = await joinPerson('P2');
  await assertSucceeds(p2.doc('submissions/p_c2_5_0').get());
  await assertSucceeds(p2.doc('submissions/p_c2_5_0/chunks/0').set({ data: bytes(10) }));
});

test('老師重設某位學生的代碼：舊代碼什麼都做不了，新代碼進來還是同一個人', async () => {
  const old = await joinPerson('P1');
  const base = { key: 'p_c2_5', classId: 'c2', cls: '資一乙', seat: 5 };
  await assertSucceeds(createSub(old, 'P1', 0, base));
  await assertSucceeds(old.doc('submissions/p_c2_5_0/chunks/0').set({ data: bytes(10) }));
  await assertSucceeds(owner.doc('config/site').update({ 'voting.open': true }));
  const pick = (games) => ({ round: 'r1', games, classId: 'c2', at: now() });
  await assertSucceeds(old.doc('votes/p_c2_5').set(pick(['001'])));
  // 老師重設：舊代碼刪掉，同一個座號換一組新的
  await assertSucceeds(owner.doc('codes/PERS0005').delete());
  await assertSucceeds(owner.doc('codes/NEWC0005').set({ classId: 'c2', cls: '資一乙', kind: 'person', seat: 5 }));
  // 還拿著舊代碼的人：讀不到作品、內容、票，也不能再寫
  await assertFails(old.doc('submissions/p_c2_5_0').get());
  await assertFails(old.collection('submissions').where('key', '==', 'p_c2_5').get());
  await assertFails(old.doc('submissions/p_c2_5_0/chunks/0').get());
  await assertFails(old.doc('submissions/p_c2_5_0/chunks/1').set({ data: bytes(10) }));
  await assertFails(old.doc('votes/p_c2_5').get());
  await assertFails(old.doc('votes/p_c2_5').set(pick(['002'])));
  // 手上有另一個還有效的代碼（例如同學的 6 號）也沒用：存根不能換，原本的 5 號身分救不回來
  await assertSucceeds(owner.doc('codes/SEAT0006').set({ classId: 'c2', cls: '資一乙', kind: 'person', seat: 6 }));
  await assertFails(secretOf(old, 'P1').set({ code: 'SEAT0006' }));
  await assertFails(secretOf(old, 'P1').update({ code: 'SEAT0006' }));
  await assertFails(enter(old, 'P1', personSession('SEAT0006')));                           // 6 號的代碼配 5 號的身分
  await assertFails(old.doc('submissions/p_c2_5_0').get());
  await assertFails(enter(old, 'P1', personSession()));                          // 舊代碼換不到通行證
  // 用新代碼進來（換了一台裝置）：同一份作品、同一張票，不會多一張
  const fresh = anon('P9');
  await assertSucceeds(enter(fresh, 'P9', personSession('NEWC0005')));
  const mine = await assertSucceeds(fresh.collection('submissions').where('key', '==', 'p_c2_5').get());
  assert.equal(mine.size, 1);
  await assertSucceeds(fresh.doc('submissions/p_c2_5_0/chunks/0').get());
  const vote = await assertSucceeds(fresh.doc('votes/p_c2_5').get());
  assert.deepEqual(vote.data().games, ['001']);
  await assertSucceeds(fresh.doc('votes/p_c2_5').set(pick(['002'])));
});

test('檔案內容：只有「上傳中」能寫，大小、編號、格式都有限制', async () => {
  const a = await joinClass('A1');
  await assertSucceeds(createSub(a, 'A1', 0));                                             // chunks: 2
  const c = (n) => a.doc('submissions/u_A1_c1_0/chunks/' + n);
  await assertFails(c(0).set({ data: bytes(950001) }));                                    // 太大
  await assertFails(c(2).set({ data: bytes(10) }));                                        // 超出宣告的塊數
  await assertFails(c('x').set({ data: bytes(10) }));
  await assertFails(c('00').set({ data: bytes(10) }));
  await assertFails(c(0).set({ data: 'text' }));                                           // 不是位元組資料
  await assertFails(c(0).set({ data: bytes(10), pub: true }));                             // 多塞欄位
  await assertSucceeds(c(0).set({ data: bytes(10) }));
  await assertSucceeds(c(0).set({ data: bytes(20) }));                                     // 上傳中可以覆寫
  await assertSucceeds(a.doc('submissions/u_A1_c1_0').update({ status: 'pending', updated: now() }));
  await assertFails(c(0).set({ data: bytes(30) }));                                        // 送審後內容固定
  await assertFails(c(1).set({ data: bytes(30) }));
  await assertFails(c(0).delete());
});

test('送審：只能把「上傳中」改成「待審」，不能自己核准或順便改別的', async () => {
  const a = await joinClass('A1');
  await assertSucceeds(createSub(a, 'A1', 0));
  const d = a.doc('submissions/u_A1_c1_0');
  await assertFails(d.update({ status: 'approved', updated: now() }));
  await assertFails(d.update({ status: 'pending', updated: now(), title: '偷改' }));
  await assertFails(d.update({ status: 'pending', updated: now(), gameId: '001' }));
  await assertFails(d.update({ status: 'pending' }));                                      // 沒更新時間
  await assertFails(d.update({ note: '自己寫評語' }));
  await assertFails(d.delete());
  await assertSucceeds(d.update({ status: 'pending', updated: now() }));
  await assertFails(d.update({ status: 'approved', updated: now() }));
});

test('重交：版次加一、狀態回到上傳中；老師填的欄位不能動', async () => {
  const a = await joinClass('A1');
  await assertSucceeds(createSub(a, 'A1', 0));
  const d = a.doc('submissions/u_A1_c1_0');
  await assertSucceeds(d.update({ status: 'pending', updated: now() }));
  // 老師退回
  await assertSucceeds(owner.doc('submissions/u_A1_c1_0').update({ status: 'rejected', note: '畫面跑版', updated: now() }));
  const snap = (await d.get()).data();
  const again = (over = {}) => ({ ...snap, title: '我的遊戲 2', chunks: 1, status: 'uploading', rev: snap.rev + 1, updated: now(), ...over });
  await assertFails(d.set(again({ rev: snap.rev + 2 })));
  await assertFails(d.set(again({ rev: snap.rev })));
  await assertFails(d.set(again({ note: '' })));                                           // 擦掉退回原因
  await assertFails(d.set(again({ gameId: '001' })));
  await assertFails(d.set(again({ created: now() })));
  await assertFails(d.set(again({ status: 'pending' })));
  await assertFails(d.set(again({ size: 5242881 })));
  await assertSucceeds(d.set(again()));
  await assertSucceeds(a.doc('submissions/u_A1_c1_0/chunks/0').set({ data: bytes(10) }));
  await assertFails(a.doc('submissions/u_A1_c1_0/chunks/1').set({ data: bytes(10) }));        // 新版只宣告 1 塊
  await assertSucceeds(d.update({ status: 'pending', updated: now() }));
  // 老師核准後，學生還是可以再交更新版（同樣要重新審）
  await assertSucceeds(owner.doc('submissions/u_A1_c1_0').update({ status: 'approved', gameId: '004', updated: now() }));
  const s2 = (await d.get()).data();
  await assertSucceeds(d.set({ ...s2, status: 'uploading', rev: s2.rev + 1, updated: now() }));
  await assertFails(d.set({ ...s2, status: 'uploading', rev: s2.rev + 2, updated: now(), gameId: '' }));
});

test('別人的作品：讀不到、改不到、內容也碰不到', async () => {
  const a = await joinClass('A1');
  const b = await joinClass('A2');
  await assertSucceeds(createSub(a, 'A1', 0));
  await assertSucceeds(a.doc('submissions/u_A1_c1_0/chunks/0').set({ data: bytes(10) }));
  await assertFails(b.doc('submissions/u_A1_c1_0').get());
  await assertFails(b.collection('submissions').get());
  await assertFails(b.collection('submissions').where('key', '==', 'u_A1_c1').get());
  await assertFails(b.collection('submissions').where('classId', '==', 'c1').get());
  await assertFails(b.doc('submissions/u_A1_c1_0').update({ status: 'pending', updated: now() }));
  await assertFails(b.doc('submissions/u_A1_c1_0/chunks/0').get());
  await assertFails(b.collection('submissions/u_A1_c1_0/chunks').get());
  await assertFails(b.doc('submissions/u_A1_c1_0/chunks/0').set({ data: bytes(10) }));
  await assertFails(b.doc('submissions/u_A1_c1_0/chunks/1').set({ data: bytes(10) }));
  await assertFails(visitor.doc('submissions/u_A1_c1_0/chunks/0').get());
});

test('老師重設代碼後，舊通行證立刻失效', async () => {
  const a = await joinClass('A1');
  await assertSucceeds(createSub(a, 'A1', 0));
  await assertSucceeds(owner.doc('codes/ABC234').delete());
  await assertFails(createSub(a, 'A1', 1));
  await assertFails(a.doc('submissions/u_A1_c1_0/chunks/0').set({ data: bytes(10) }));
  await assertFails(a.doc('submissions/u_A1_c1_0').update({ status: 'pending', updated: now() }));
  await assertFails(a.doc('classes/c1').get());
  await assertFails(enter(a, 'A1', classSession('A1')));                         // 舊代碼不能再換通行證
  await assertFails(a.doc('submissions/u_A1_c1_0').get());                                    // 通行證失效期間連自己的也讀不到
  // 同一個瀏覽器輸入新代碼之後，之前交的作品還在
  await assertSucceeds(owner.doc('codes/NEW234').set({ classId: 'c1', cls: '資一甲', kind: 'class', seat: 0 }));
  await assertSucceeds(enter(a, 'A1', { ...classSession('A1'), code: 'NEW234' }));
  await assertSucceeds(a.doc('submissions/u_A1_c1_0').get());
});

// ═════════════ 共用電腦、期限 ═════════════

test('通行證 12 小時後失效：要重新輸入代碼，之前交的作品還在', async () => {
  const a = await joinClass('A1');
  await assertSucceeds(createSub(a, 'A1', 0));
  await assertSucceeds(owner.doc('config/site').update({ 'voting.open': true }));
  await assertSucceeds(a.doc('votes/u_A1_c1').set(ballot()));
  // 把通行證的時間改成 13 小時前（用管理權限直接改，模擬時間過去）
  const age = (h) => env.withSecurityRulesDisabled((ctx) => ctx.firestore().doc('sessions/A1').update({ at: new Date(Date.now() - h * 3600 * 1000) }));
  await age(13);
  await assertFails(a.doc('submissions/u_A1_c1_0').get());
  await assertFails(a.collection('submissions').where('key', '==', 'u_A1_c1').get());
  await assertFails(a.doc('submissions/u_A1_c1_0/chunks/0').set({ data: bytes(10) }));
  await assertFails(createSub(a, 'A1', 1));
  await assertFails(a.doc('votes/u_A1_c1').get());
  await assertFails(a.doc('votes/u_A1_c1').set(ballot({ games: ['003'] })));
  await assertFails(a.doc('classes/c1').get());
  // 過期的通行證不能自己把時間改新（要重新輸入代碼）
  await assertFails(a.doc('sessions/A1').update({ at: now() }));
  await assertFails(a.doc('sessions/A1').set({ classId: 'c1', cls: '資一甲', kind: 'class', seat: 0, key: 'u_A1_c1', at: now() }));
  await assertFails(a.doc('classes/c1').get());
  // 快到期但還沒到：仍然有效
  await age(11);
  await assertSucceeds(a.doc('submissions/u_A1_c1_0').get());
  // 過期後重新輸入代碼：同一個瀏覽器、同一個班，作品和票都還在
  await age(13);
  await assertSucceeds(enter(a, 'A1', classSession('A1')));
  await assertSucceeds(a.doc('submissions/u_A1_c1_0').get());
  await assertSucceeds(a.doc('votes/u_A1_c1').get());
});

test('同一台電腦換別班的人來用：看不到、也動不了前一個人的作品和票', async () => {
  await env.withSecurityRulesDisabled(async (ctx) => {
    const db = ctx.firestore();
    await db.doc('classes/c3').set({ name: '資一丙', mode: 'class', submitOpen: true, cap: 3 });
    await db.doc('quota/c3').set({ n: 0, last: '' });
    await db.doc('codes/CCC234').set({ classId: 'c3', cls: '資一丙', kind: 'class', seat: 0 });
  });
  // 甲班的學生在這台電腦（同一個匿名身分 PC1）交了作品、投了票
  const pc = await joinClass('PC1');
  await assertSucceeds(createSub(pc, 'PC1', 0));
  await assertSucceeds(pc.doc('submissions/u_PC1_c1_0/chunks/0').set({ data: bytes(10) }));
  await assertSucceeds(pc.doc('submissions/u_PC1_c1_0').update({ status: 'pending', updated: now() }));
  await assertSucceeds(owner.doc('config/site').update({ 'voting.open': true }));
  await assertSucceeds(pc.doc('votes/u_PC1_c1').set(ballot()));
  const before = (await owner.doc('submissions/u_PC1_c1_0').get()).data();
  // 下一節課，丙班的學生坐到同一台，輸入丙班的代碼
  const c3 = { code: 'CCC234', classId: 'c3', cls: '資一丙', kind: 'class', seat: 0, at: now() };
  await assertFails(enter(pc, 'PC1', { ...c3, key: 'u_PC1_c1' }));               // 不能沿用甲班的身分
  await assertFails(enter(pc, 'PC1', { ...c3, key: 'u_PC1' }));                  // 不帶班級的舊格式也不行
  await assertSucceeds(enter(pc, 'PC1', { ...c3, key: 'u_PC1_c3' }));
  await assertFails(pc.doc('submissions/u_PC1_c1_0').get());
  await assertFails(pc.collection('submissions').where('key', '==', 'u_PC1_c1').get());
  await assertFails(pc.doc('submissions/u_PC1_c1_0/chunks/0').get());
  const steal = { ...before, classId: 'c3', cls: '資一丙', status: 'uploading', rev: before.rev + 1, updated: now() };
  await assertFails(pc.doc('submissions/u_PC1_c1_0').set(steal));
  await assertFails(pc.doc('submissions/u_PC1_c1_0').set({ ...steal, key: 'u_PC1_c3' }));
  await assertFails(pc.doc('votes/u_PC1_c1').get());
  await assertFails(pc.doc('votes/u_PC1_c1').set(ballot({ classId: 'c3', games: ['003'] })));
  // 丙班的人用自己的身分交作品、投票都正常，而且和甲班那位各算各的
  const mine = await assertSucceeds(pc.collection('submissions').where('key', '==', 'u_PC1_c3').get());
  assert.equal(mine.size, 0);
  await assertSucceeds(createSub(pc, 'PC1', 0, { key: 'u_PC1_c3', classId: 'c3', cls: '資一丙' }));
  await assertSucceeds(pc.doc('votes/u_PC1_c3').set(ballot({ classId: 'c3', games: ['003'] })));
  assert.deepEqual((await owner.doc('votes/u_PC1_c1').get()).data().games, ['001', '002']);
  assert.equal((await owner.doc('submissions/u_PC1_c1_0').get()).data().cls, '資一甲');
});

test('上傳要在 30 分鐘內完成：不能先佔位置，等收件關閉之後才補內容', async () => {
  const a = await joinClass('A1');
  await assertSucceeds(createSub(a, 'A1', 0));
  await assertSucceeds(a.doc('submissions/u_A1_c1_0/chunks/0').set({ data: bytes(10) }));
  // 佔著位置不送審，老師關閉收件；31 分鐘後才回來
  await assertSucceeds(owner.doc('classes/c1').update({ submitOpen: false }));
  await env.withSecurityRulesDisabled((ctx) => ctx.firestore().doc('submissions/u_A1_c1_0').update({ updated: new Date(Date.now() - 31 * 60 * 1000) }));
  await assertFails(a.doc('submissions/u_A1_c1_0/chunks/0').set({ data: bytes(20) }));
  await assertFails(a.doc('submissions/u_A1_c1_0/chunks/1').set({ data: bytes(20) }));
  await assertFails(a.doc('submissions/u_A1_c1_0').update({ status: 'pending', updated: now() }));
  // 收件重新開放後，可以走「重新上傳」重來一次
  await assertSucceeds(owner.doc('classes/c1').update({ submitOpen: true }));
  const snap = (await a.doc('submissions/u_A1_c1_0').get()).data();
  await assertSucceeds(a.doc('submissions/u_A1_c1_0').set({ ...snap, status: 'uploading', rev: snap.rev + 1, updated: now() }));
  await assertSucceeds(a.doc('submissions/u_A1_c1_0/chunks/0').set({ data: bytes(20) }));
  await assertSucceeds(a.doc('submissions/u_A1_c1_0').update({ status: 'pending', updated: now() }));
});

test('老師：審核、退回、刪除學生作品', async () => {
  const a = await joinClass('A1');
  await assertSucceeds(createSub(a, 'A1', 0));
  await assertSucceeds(a.doc('submissions/u_A1_c1_0/chunks/0').set({ data: bytes(10) }));
  await assertSucceeds(a.doc('submissions/u_A1_c1_0').update({ status: 'pending', updated: now() }));
  await assertSucceeds(owner.doc('submissions/u_A1_c1_0').get());
  await assertSucceeds(owner.collection('submissions/u_A1_c1_0/chunks').get());
  await assertSucceeds(coTeacher.doc('submissions/u_A1_c1_0').update({ status: 'approved', gameId: '004', updated: now() }));
  await assertSucceeds(owner.doc('submissions/u_A1_c1_0/chunks/0').delete());
  await assertSucceeds(owner.doc('submissions/u_A1_c1_0').delete());
  await assertSucceeds(owner.doc('quota/c1').update({ n: firebase.firestore.FieldValue.increment(-1) }));
});

test('已上架作品的完整資料（含姓名座號）：學生與訪客都讀不到', async () => {
  const a = await joinClass('A1');
  await assertFails(a.doc('games/001').get());
  await assertFails(a.collection('games').get());
  await assertFails(a.doc('games/001').update({ title: '偷改' }));
  await assertFails(a.doc('games/001/chunks/1_0').update({ pub: false }));
  await assertFails(a.doc('games/002/chunks/1_0').update({ pub: true }));
  await assertFails(a.doc('games/002/chunks/1_0').get());
  await assertFails(a.doc('config/state').get());
});

// ═════════════ 投票 ═════════════

const ballot = (over = {}) => ({ round: 'r1', games: ['001', '002'], classId: 'c1', at: now(), ...over });
const openVoting = (over = {}) => owner.doc('config/site').update({ voting: { open: true, round: 'r1', max: 2, ...over } });

test('投票：關閉時不能投', async () => {
  const a = await joinClass('A1');
  await assertFails(a.doc('votes/u_A1_c1').set(ballot()));
});

test('投票：開放後，有通行證的人可以投、可以改票', async () => {
  await openVoting();
  const a = await joinClass('A1');
  await assertSucceeds(a.doc('votes/u_A1_c1').set(ballot()));
  await assertSucceeds(a.doc('votes/u_A1_c1').set(ballot({ games: ['003'] })));
  await assertSucceeds(a.doc('votes/u_A1_c1').set(ballot({ games: [] })));                    // 收回全部
  await assertSucceeds(a.doc('votes/u_A1_c1').get());
});

test('投票：票數、重複、不存在的作品、輪次、班級都會檢查', async () => {
  await openVoting();
  const a = await joinClass('A1');
  const v = a.doc('votes/u_A1_c1');
  await assertFails(v.set(ballot({ games: ['001', '002', '003'] })));                      // 超過每人票數
  await assertFails(v.set(ballot({ games: ['001', '001'] })));                             // 同一個作品投兩次
  await assertFails(v.set(ballot({ games: ['999'] })));                                    // 沒上架的作品
  await assertFails(v.set(ballot({ games: '001' })));
  await assertFails(v.set(ballot({ round: 'r0' })));
  await assertFails(v.set(ballot({ classId: 'c2' })));
  await assertFails(v.set(ballot({ at: new Date(2020, 0, 1) })));
  await assertFails(v.set(ballot({ weight: 100 })));
  await assertFails(v.set({ round: 'r1', games: ['001'] }));
});

test('投票：不能替別人投、不能沒有通行證就投、不能看別人的票', async () => {
  await openVoting();
  const a = await joinClass('A1');
  const b = await joinClass('A2');
  await assertSucceeds(a.doc('votes/u_A1_c1').set(ballot()));
  await assertFails(b.doc('votes/u_A1_c1').set(ballot({ games: ['003'] })));
  await assertFails(b.doc('votes/u_A1_c1').get());
  await assertFails(b.collection('votes').get());
  await assertFails(b.doc('votes/u_A1_c1').delete());
  await assertFails(anon('A9').doc('votes/u_A9_c1').set(ballot()));                           // 沒有通行證
  await assertFails(visitor.doc('votes/x').set(ballot()));
  await assertSucceeds(owner.collection('votes').get());
  await assertSucceeds(owner.doc('votes/u_A1_c1').delete());
});

test('投票：每人一組的代碼，換裝置還是同一張票', async () => {
  await openVoting();
  const p1 = await joinPerson('P1');
  const p2 = await joinPerson('P2');
  await assertSucceeds(p1.doc('votes/p_c2_5').set(ballot({ classId: 'c2' })));
  await assertFails(p1.doc('votes/u_P1_c2').set(ballot({ classId: 'c2' })));                  // 不能另外開一張
  await assertFails(p2.doc('votes/u_P2_c2').set(ballot({ classId: 'c2' })));
  await assertSucceeds(p2.doc('votes/p_c2_5').set(ballot({ classId: 'c2', games: ['003'] })));
  const all = await owner.collection('votes').get();
  if (all.size !== 1) throw new Error('應該只有一張票單，實際 ' + all.size);
});

test('投票：老師中途把每人票數調低，已經投超過的人可以把票拿掉，但不能再加', async () => {
  await openVoting({ max: 3 });
  const a = await joinClass('A1');
  const v = a.doc('votes/u_A1_c1');
  await assertSucceeds(v.set(ballot({ games: ['001', '002', '003'] })));
  await openVoting({ max: 1 });
  await assertFails(v.set(ballot({ games: ['001', '002', '003'] })));          // 原封不動重送：沒有變少
  await assertFails(v.set(ballot({ games: ['003', '002', '001'] })));          // 換順序也一樣
  await assertSucceeds(v.set(ballot({ games: ['001', '002'] })));              // 拿掉一票：還是比上限多，但比原本少
  await assertFails(v.set(ballot({ games: ['001', '003'] })));                 // 一樣多：不行
  await assertSucceeds(v.set(ballot({ games: ['002'] })));
  await assertFails(v.set(ballot({ games: ['002', '003'] })));                 // 降到上限以內之後，不能再超過
  await assertSucceeds(v.set(ballot({ games: ['003'] })));                     // 上限以內照常可以改
  // 第一次投就超過上限：不行
  const b = await joinClass('A2');
  await assertFails(b.doc('votes/u_A2_c1').set(ballot({ games: ['001', '002'] })));
  // 上一輪留下來的票不算「原本的」：換輪次之後不能靠它超過上限
  await openVoting({ max: 3 });
  await assertSucceeds(b.doc('votes/u_A2_c1').set(ballot({ games: ['001', '002', '003'] })));
  await openVoting({ round: 'r2', max: 1 });
  await assertFails(b.doc('votes/u_A2_c1').set(ballot({ round: 'r2', games: ['001', '002'] })));
  await assertSucceeds(b.doc('votes/u_A2_c1').set(ballot({ round: 'r2', games: ['001'] })));
});

test('投票：班級被刪掉之後，就算代碼沒清乾淨也不能投', async () => {
  await openVoting();
  const a = await joinClass('A1');
  await assertSucceeds(a.doc('votes/u_A1_c1').set(ballot()));
  await assertSucceeds(owner.doc('classes/c1').delete());
  await assertFails(a.doc('votes/u_A1_c1').set(ballot({ games: ['003'] })));
  const b = await joinClass('A2');                                               // 代碼還在，通行證換得到
  await assertFails(b.doc('votes/u_A2_c1').set(ballot()));
});

test('投票：老師關閉、換輪次或重設代碼後，就不能再投', async () => {
  await openVoting();
  const a = await joinClass('A1');
  await assertSucceeds(a.doc('votes/u_A1_c1').set(ballot()));
  await openVoting({ round: 'r2' });
  await assertFails(a.doc('votes/u_A1_c1').set(ballot()));                                    // 舊輪次
  await assertSucceeds(a.doc('votes/u_A1_c1').set(ballot({ round: 'r2' })));
  await openVoting({ round: 'r2', max: 1 });
  await assertFails(a.doc('votes/u_A1_c1').set(ballot({ round: 'r2' })));                     // 每人票數改成 1
  await openVoting({ round: 'r2', open: false });
  await assertFails(a.doc('votes/u_A1_c1').set(ballot({ round: 'r2', games: ['001'] })));
  await openVoting({ round: 'r2' });
  await assertSucceeds(owner.doc('codes/ABC234').delete());
  await assertFails(a.doc('votes/u_A1_c1').set(ballot({ round: 'r2', games: ['001'] })));
});

// ═════════════ 邊界、缺資料、同一次寫入夾帶多筆 ═════════════
// 這一段是規則審查後補的：前面的測試多半是「照正常流程走，偷改一個欄位」，
// 這裡測的是不照流程來的寫法（一次寫入夾好幾筆、資料缺一塊、型別亂放）

const inc = (n) => firebase.firestore.FieldValue.increment(n);
const admin = (fn) => env.withSecurityRulesDisabled((ctx) => fn(ctx.firestore()));
const c3Session = (uid) => ({ code: 'CCC234', classId: 'c3', cls: '資一丙', kind: 'class', seat: 0, key: 'u_' + uid + '_c3', at: now() });
const addC3 = () => admin(async (db) => {
  await db.doc('classes/c3').set({ name: '資一丙', mode: 'class', submitOpen: true, cap: 3 });
  await db.doc('quota/c3').set({ n: 0, last: '' });
  await db.doc('codes/CCC234').set({ classId: 'c3', cls: '資一丙', kind: 'class', seat: 0 });
});

test('認領者文件：學校帳號讀得到（用來判斷自己是不是管理者），其他人讀不到，也不能列出', async () => {
  await assertSucceeds(owner.doc('config/owner').get());
  await assertSucceeds(staff.doc('config/owner').get());
  await assertFails(gmail.doc('config/owner').get());
  await assertFails(anon('A1').doc('config/owner').get());
  await assertFails(staff.collection('config').get());
  await assertFails(anon('A1').collection('config').get());
});

test('一次寫入：不能建兩件作品卻只加一次計數，也不能把計數寫兩次', async () => {
  const a = await joinClass('A1');
  const two = (quota) => {
    const b = a.batch();
    b.set(a.doc('submissions/u_A1_c1_0'), subData('A1'));
    b.set(a.doc('submissions/u_A1_c1_1'), subData('A1'));
    quota(b, a.doc('quota/c1'));
    return b.commit();
  };
  await assertFails(two((b, q) => b.update(q, { n: inc(1), last: 'u_A1_c1_0' })));
  await assertFails(two((b, q) => b.update(q, { n: inc(1), last: 'u_A1_c1_1' })));
  await assertFails(two((b, q) => b.update(q, { n: inc(2), last: 'u_A1_c1_1' })));
  await assertFails(two((b, q) => {
    b.update(q, { n: inc(1), last: 'u_A1_c1_0' });
    b.update(q, { n: inc(1), last: 'u_A1_c1_1' });
  }));
  // 交一件、計數先加一再減回去
  const back = a.batch();
  back.set(a.doc('submissions/u_A1_c1_0'), subData('A1'));
  back.update(a.doc('quota/c1'), { n: inc(1), last: 'u_A1_c1_0' });
  back.update(a.doc('quota/c1'), { n: inc(-1), last: 'u_A1_c1_0' });
  await assertFails(back.commit());
  // 以上都是整批退回：一件都沒建起來，計數也沒動
  assert.equal((await owner.doc('quota/c1').get()).data().n, 0);
  assert.equal((await owner.collection('submissions').get()).size, 0);
});

test('一次寫入：建立作品的同時不能順手把它改成已核准', async () => {
  const a = await joinClass('A1');
  for (const change of [
    { status: 'approved', gameId: '001', updated: now() },
    { gameId: '001' },
    { note: '老師說很棒' },
  ]) {
    const b = a.batch();
    b.set(a.doc('submissions/u_A1_c1_0'), subData('A1'));
    b.update(a.doc('quota/c1'), { n: inc(1), last: 'u_A1_c1_0' });
    b.update(a.doc('submissions/u_A1_c1_0'), change);
    await assertFails(b.commit());
  }
  assert.equal((await owner.collection('submissions').get()).size, 0);
});

test('收件計數：格式不對就擋下；明確寫數字也可以，但只能剛好加一', async () => {
  const a = await joinClass('A1');
  const withQuota = (q, slot = 0) => {
    const id = 'u_A1_c1_' + slot;
    const b = a.batch();
    b.set(a.doc('submissions/' + id), subData('A1'));
    b.update(a.doc('quota/c1'), typeof q === 'function' ? q(id) : q);
    return b.commit();
  };
  await assertFails(withQuota((id) => ({ n: inc(1), last: id, extra: 1 })));
  await assertFails(withQuota((id) => ({ n: 2, last: id })));
  await assertFails(withQuota((id) => ({ n: 0, last: id })));
  await assertFails(withQuota((id) => ({ n: -1, last: id })));
  await assertFails(withQuota((id) => ({ n: '1', last: id })));
  await assertFails(withQuota({ n: inc(1), last: 123 }));
  await assertFails(withQuota({ n: inc(1) }));                                             // 沒有指出是哪一件
  await assertSucceeds(withQuota((id) => ({ n: 1, last: id })));
  await assertFails(withQuota((id) => ({ n: 1, last: id }), 1));                            // 已經是 1 了，不能再寫 1
  await assertSucceeds(withQuota((id) => ({ n: 2, last: id }), 1));
  // 文件編號裡有規定以外的字元（正常登入拿到的編號不會有）就交不了
  const odd = anon('A-1');
  await assertSucceeds(enter(odd, 'A-1', classSession('A-1')));
  await assertFails(createSub(odd, 'A-1', 0));
});

test('缺資料：班級、計數或公開清單不存在或缺欄位時，交作品和投票一律被拒絕', async () => {
  const a = await joinClass('A1');
  // 計數文件不見了：交不了，學生也不能自己建一份回來
  await admin((db) => db.doc('quota/c1').delete());
  await assertFails(createSub(a, 'A1', 0));
  const b = a.batch();
  b.set(a.doc('submissions/u_A1_c1_0'), subData('A1'));
  b.set(a.doc('quota/c1'), { n: 1, last: 'u_A1_c1_0' });
  await assertFails(b.commit());
  await admin((db) => db.doc('quota/c1').set({ last: '' }));                                // 沒有 n
  await assertFails(createSub(a, 'A1', 0));
  await admin((db) => db.doc('quota/c1').set({ n: 0, last: '' }));
  // 班級文件缺欄位或不見了
  await admin((db) => db.doc('classes/c1').set({ name: '資一甲', mode: 'class', submitOpen: true }));   // 沒有上限
  await assertFails(createSub(a, 'A1', 0));
  await admin((db) => db.doc('classes/c1').set({ name: '資一甲', mode: 'class', cap: 3 }));             // 沒有收件開關
  await assertFails(createSub(a, 'A1', 0));
  await admin((db) => db.doc('classes/c1').set({ name: '資一甲', mode: 'class', submitOpen: 'true', cap: 3 }));
  await assertFails(createSub(a, 'A1', 0));
  await admin((db) => db.doc('classes/c1').delete());
  await assertFails(createSub(a, 'A1', 0));
  await admin((db) => db.doc('classes/c1').set({ name: '資一甲', mode: 'class', submitOpen: true, cap: 3 }));
  await assertSucceeds(createSub(a, 'A1', 0));                                             // 補齊之後就正常
  // 公開清單缺投票設定、缺作品編號清單、或整份不見了
  const v = a.doc('votes/u_A1_c1');
  await admin((db) => db.doc('config/site').set({ v: 1, ids: ['001'], games: [] }));
  await assertFails(v.set(ballot({ games: ['001'] })));
  await admin((db) => db.doc('config/site').set({ v: 1, voting: { open: true, round: 'r1', max: 2 }, games: [] }));
  await assertFails(v.set(ballot({ games: ['001'] })));
  await admin((db) => db.doc('config/site').set({ v: 1, voting: { open: 'yes', round: 'r1', max: 2 }, ids: ['001'], games: [] }));
  await assertFails(v.set(ballot({ games: ['001'] })));
  await admin((db) => db.doc('config/site').delete());
  await assertFails(v.set(ballot({ games: ['001'] })));
  await assertFails(v.set(ballot({ games: [] })));
});

test('投票：票單裡放奇怪的型別也擋得住', async () => {
  await openVoting();
  const a = await joinClass('A1');
  const v = a.doc('votes/u_A1_c1');
  for (const games of [[1], [null], [true], [{}], [{ id: '001' }], ['001', 1], { 0: '001' }, null, 1]) {
    await assertFails(v.set(ballot({ games })));
  }
  for (const round of [1, null, ['r1'], { r: 'r1' }]) await assertFails(v.set(ballot({ round })));
  for (const classId of [null, 1, ['c1']]) await assertFails(v.set(ballot({ classId })));
  await assertSucceeds(v.set(ballot({ games: ['003'] })));
});

test('通行證：代碼格式不對的，就算資料庫裡真的有這份代碼文件也換不到', async () => {
  const data = { classId: 'c1', cls: '資一甲', kind: 'class', seat: 0 };
  const odd = ['abc234', 'ABC', 'A'.repeat(17), 'AB-234', 'AB 234', 'ＡＢＣ２３４'];
  const fine = ['ABCD', 'A'.repeat(16)];
  await admin(async (db) => { for (const c of odd.concat(fine)) await db.doc('codes/' + c).set(data); });
  const db = anon('A1');
  for (const code of odd) await assertFails(enter(db, 'A1', { ...classSession('A1'), code }));
  for (const code of [123, null, true, ['ABC234'], { code: 'ABC234' }]) {
    await assertFails(enter(db, 'A1', { ...classSession('A1'), code }));
  }
  for (const code of fine) await assertSucceeds(enter(db, 'A1', { ...classSession('A1'), code }));
});

test('通行證：不能刪別人的、不能列出；老師可以收回學生的', async () => {
  const a = await joinClass('A1');
  const b = await joinClass('A2');
  await assertFails(b.doc('sessions/A1').delete());
  await assertFails(visitor.doc('sessions/A1').delete());
  await assertFails(staff.doc('sessions/A1').delete());                                    // 學校帳號但不是老師
  await assertFails(a.collection('sessions').get());
  await assertFails(a.collection('sessions').where('classId', '==', 'c1').get());
  await assertSucceeds(a.doc('classes/c1').get());
  await assertSucceeds(coTeacher.doc('sessions/A1').delete());
  await assertFails(a.doc('classes/c1').get());                                            // 被收回後就沒有通行證了
  await assertSucceeds(b.doc('sessions/A2').delete());                                     // 自己的可以刪（按「離開」）
  await assertFails(b.doc('classes/c1').get());
});

test('作品與內容的邊界：還沒交過的位置、不存在的作品、塊數上限', async () => {
  const a = await joinClass('A1');
  // 還沒交過：指名讀某個位置會被拒絕（網頁是用「找出我的作品」的查詢，查得到空的結果）
  await assertFails(a.doc('submissions/u_A1_c1_0').get());
  const mine = await assertSucceeds(a.collection('submissions').where('key', '==', 'u_A1_c1').get());
  assert.equal(mine.size, 0);
  await assertFails(a.doc('submissions/u_A1_c1_0/chunks/0').set({ data: bytes(10) }));     // 作品不存在就不能放內容
  await assertFails(a.doc('submissions/u_A1_c1_0/chunks/0').get());
  await assertFails(a.doc('submissions/u_A1_c1_0').update({ status: 'pending', updated: now() }));
  await assertSucceeds(createSub(a, 'A1', 0, { chunks: 6 }));
  const c = (n) => a.doc('submissions/u_A1_c1_0/chunks/' + n);
  await assertSucceeds(c(5).set({ data: bytes(10) }));                                     // 最多 6 塊，編號 0 到 5
  for (const n of ['6', '-1', '05', '5 ', '1.0', '１']) await assertFails(c(n).set({ data: bytes(10) }));
  await assertFails(a.doc('submissions/u_A1_c1_0/chunks/0/deeper/x').set({ data: bytes(10) }));
});

test('待審中可以重交，但內容一換版次一定加一（老師頁靠版次確認：看過的和核准的是同一份）', async () => {
  const a = await joinClass('A1');
  await assertSucceeds(createSub(a, 'A1', 0));
  const d = a.doc('submissions/u_A1_c1_0');
  const c0 = a.doc('submissions/u_A1_c1_0/chunks/0');
  await assertSucceeds(c0.set({ data: bytes(10) }));
  await assertSucceeds(d.update({ status: 'pending', updated: now() }));
  const snap = (await d.get()).data();
  // 待審中：內容不能直接換，也不能用同一個版次重來
  await assertFails(c0.set({ data: bytes(20) }));
  await assertFails(d.set({ ...snap, status: 'uploading', updated: now() }));
  // 夾在同一次寫入裡也不行
  await openVoting();
  const withVote = a.batch();
  withVote.set(c0, { data: bytes(20) });
  withVote.set(a.doc('votes/u_A1_c1'), ballot());                                           // 一筆本來就合法的寫入
  await assertFails(withVote.commit());
  const sameRev = a.batch();
  sameRev.set(d, { ...snap, status: 'uploading', updated: now() });
  sameRev.set(c0, { data: bytes(20) });
  sameRev.update(d, { status: 'pending', updated: now() });
  await assertFails(sameRev.commit());
  assert.equal((await owner.doc('submissions/u_A1_c1_0/chunks/0').get()).data().data.toUint8Array().length, 10);
  // 正常重交：版次加一之後才能換內容
  await assertSucceeds(d.set({ ...snap, status: 'uploading', rev: snap.rev + 1, updated: now() }));
  await assertSucceeds(c0.set({ data: bytes(20) }));
  await assertSucceeds(d.update({ status: 'pending', updated: now() }));
  assert.equal((await owner.doc('submissions/u_A1_c1_0').get()).data().rev, snap.rev + 1);
});

test('換到別班之後，原班還在上傳中的作品不能繼續傳或送審；換回來才可以', async () => {
  await addC3();
  const pc = await joinClass('PC1');
  await assertSucceeds(createSub(pc, 'PC1', 0));                                           // 上傳中
  const d = pc.doc('submissions/u_PC1_c1_0');
  await assertSucceeds(enter(pc, 'PC1', c3Session('PC1')));
  await assertFails(d.collection('chunks').doc('0').set({ data: bytes(10) }));
  await assertFails(d.collection('chunks').get());
  await assertFails(d.update({ status: 'pending', updated: now() }));
  await assertSucceeds(enter(pc, 'PC1', classSession('PC1')));
  await assertSucceeds(d.collection('chunks').doc('0').set({ data: bytes(10) }));
  await assertSucceeds(d.update({ status: 'pending', updated: now() }));
});

test('每人一組的代碼換成班級代碼後：原本那個座號的作品和票都碰不到；換回來還是同一個人', async () => {
  await openVoting();
  const p = await joinPerson('P1');
  const base = { key: 'p_c2_5', classId: 'c2', cls: '資一乙', seat: 5 };
  await assertSucceeds(createSub(p, 'P1', 0, base));
  await assertSucceeds(p.doc('votes/p_c2_5').set(ballot({ classId: 'c2' })));
  await assertSucceeds(enter(p, 'P1', classSession('P1')));                       // 改輸入甲班的班級代碼
  await assertFails(p.doc('submissions/p_c2_5_0').get());
  await assertFails(p.collection('submissions').where('key', '==', 'p_c2_5').get());
  await assertFails(p.doc('submissions/p_c2_5_0/chunks/0').set({ data: bytes(10) }));
  await assertFails(p.doc('submissions/p_c2_5_0').update({ status: 'pending', updated: now() }));
  await assertFails(p.doc('votes/p_c2_5').get());
  await assertFails(p.doc('votes/p_c2_5').set(ballot({ classId: 'c2', games: ['003'] })));
  await assertFails(p.doc('votes/p_c2_5').set(ballot({ games: ['003'] })));
  await assertSucceeds(enter(p, 'P1', personSession()));
  await assertSucceeds(p.doc('submissions/p_c2_5_0').get());
  assert.deepEqual((await assertSucceeds(p.doc('votes/p_c2_5').get())).data().games, ['001', '002']);
});

test('訪客：不存在或沒標示公開的遊戲內容讀不到，也不能跨作品一次撈全部', async () => {
  await admin(async (db) => {
    await db.doc('games/003').set({ title: '丙', online: true });
    await db.doc('games/003/chunks/1_0').set({ data: bytes(10) });                         // 沒有 pub 欄位
    await db.doc('games/003/chunks/1_1').set({ data: bytes(10), pub: 'true' });            // 不是布林值
    await db.doc('games/003/chunks/1_2').set({ data: bytes(10), pub: 1 });
  });
  for (const p of ['games/001/chunks/9_9', 'games/999/chunks/1_0', 'games/003/chunks/1_0', 'games/003/chunks/1_1', 'games/003/chunks/1_2']) {
    await assertFails(visitor.doc(p).get());
  }
  const a = await joinClass('A1');
  for (const db of [visitor, a, staff]) {
    await assertFails(db.collectionGroup('chunks').get());
    await assertFails(db.collectionGroup('chunks').where('pub', '==', true).get());
    await assertFails(db.collection('games/001/chunks').where('pub', '==', true).get());
  }
});
