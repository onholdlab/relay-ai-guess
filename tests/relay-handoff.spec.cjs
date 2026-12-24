// 規格（2026-12-25）：8棒接力交棒時不能卡住、不能說錯話。假後端記得每一棒是誰的，照 relay.sql 的規則回答，不連正式站。
// 1. 8號沒畫成時，開著的網頁每 6 分鐘再提醒一次；每一卷沒畫完的都一樣提醒，看不出哪一棒是 AI。
// 2. 交稿存進去了、只是回應沒收到：當成交出，不能說「讓給別人」。
// 3. 別人開了新卷，重新整理後按鈕仍寫「繼續畫第N棒」，按了回到自己那一卷、那張草稿。
// 7. 交出後看得到「已交出第N棒」，草稿刪乾淨。
const { test, expect } = require('@playwright/test');
const PAGE = '/';
const ME = 'device-me-0001', OTHER = 'device-other-01', MIN = 60e3;
const LOST = /超過24小時沒有落筆/, FAIL = /交出失敗/;

// legs：{ 卷: [第1棒, 第2棒…] }，每棒寫 [誰, 畫好了沒]；沒寫到的是空的
function backend(legs) {
  const scrolls = new Map(Object.entries(legs).map(([id, l]) => [+id, Array.from({ length: 8 }, (_, i) => ({ n: i + 1, device: l[i]?.[0] ?? null, px: l[i]?.[1] ? '3'.repeat(3072) : '', at: 1 }))]));
  const b = { scrolls, calls: [], nudges: [], dropSubmit: false, historyDown: false, down: false };
  const done = id => scrolls.get(id).filter(x => x.px).length;
  const take = (id, d) => { const s = scrolls.get(id); if (s.some(x => x.device === d && x.px)) return 0; const x = s.find(y => !y.px); return x && !x.device ? x.n : 0; };
  const state = a => {
    const ids = [...scrolls.keys()], open = ids.filter(i => done(i) < 8);
    const my = ids.flatMap(id => scrolls.get(id).filter(x => x.device === a.p_device && !x.px).map(x => ({ scroll: id, n: x.n, at: x.at })))[0] || null;
    const free = open.find(i => take(i, a.p_device)) ?? null, sc = scrolls.has(a.p_scroll) ? a.p_scroll : my ? my.scroll : free ?? Math.max(...ids);
    const out = { scroll: sc, scrolls: ids.map(id => ({ id, done: done(id), revealed: false, finished: done(id) === 8 })), drawScroll: free, my, canOpen: false,
      slots: scrolls.get(sc).map(x => ({ n: x.n, px: x.px, mine: x.device === a.p_device, busy: !x.px && !!x.device, mineAt: x.device === a.p_device ? x.at : null })),
      meta: { revealed: false, aiSlot: null, aiOps: null }, votes: [], notes: [], host: null };
    const v = JSON.stringify([sc, [...scrolls]]).replace(/(3{9,}|0{9,})/g, m => m[0] + m.length);
    return a.p_v === v ? { same: true, v } : { v, ...out };
  };
  b.route = async r => {
    if (b.down) return r.abort();
    const u = r.request().url(), a = r.request().postDataJSON() || {}, bad = m => r.fulfill({ status: 400, json: { message: m } });
    if (u.includes('/functions/v1/relay-ai-draw')) { b.nudges.push(a); return r.fulfill({ json: { ok: true } }); }
    const fn = u.split('/rpc/')[1]; b.calls.push([fn, a]);
    if (fn === 'relay_state') return b.historyDown && a.p_v === undefined ? r.abort() : r.fulfill({ json: state(a) });
    const x = scrolls.get(a.p_scroll)?.[a.p_n - 1];
    if (fn === 'relay_claim') { if (take(a.p_scroll, a.p_device) !== a.p_n) return bad('taken'); x.device = a.p_device; x.at = 2; return r.fulfill({ json: true }); }
    if (fn === 'relay_submit') {
      if (!x || x.device !== a.p_device || x.px) return bad('lost');
      x.px = a.p_px; if (b.dropSubmit) { b.down = b.dropSubmit === 'offline'; return r.abort('connectionreset'); } return r.fulfill({ json: true });
    }
    return r.fulfill({ json: null });
  };
  b.count = fn => b.calls.filter(c => c[0] === fn).length;
  return b;
}
async function open(page, b, clock) {
  await page.addInitScript(d => localStorage.setItem('relay-device', d), ME);
  await page.route(/goatcounter|gc\.zgo\.at/, r => r.abort());
  await page.route(/supabase\.co/, b.route);
  if (clock) await page.clock.install({ time: new Date('2026-12-25T00:00:00Z') });
  await page.goto(PAGE);
  await expect(page.locator('#goB')).toBeVisible();
}
const drafts = page => page.evaluate(() => Object.keys(localStorage).filter(k => /^rl\d/.test(k)));
const dot = async page => { await expect(page.locator('#cv')).toBeVisible(); const r = await page.locator('#cv').boundingBox(); await page.mouse.click(r.x + r.width / 2, r.y + r.height / 2); };
const polled = async (page, b) => { const n = b.count('relay_state'); await expect.poll(() => b.count('relay_state'), { timeout: 15000 }).toBeGreaterThan(n); await page.waitForTimeout(150); };

test('1 沒畫完就每 6 分鐘再提醒一次，資料沒變也一樣', async ({ page }) => {
  const b = backend({ 1: [[OTHER, 1], ['ORG', 0]] });
  await open(page, b, true);
  await expect.poll(() => b.nudges.length, { timeout: 15000 }).toBe(1);
  for (let i = 0; i < 5; i++) { await page.clock.fastForward(MIN); await polled(page, b); }
  expect(b.nudges.length, '鎖還沒過期前不重複提醒').toBe(1);
  await page.clock.fastForward(MIN + 6e3); await expect.poll(() => b.nudges.length, { timeout: 15000 }).toBe(2);
  await page.clock.fastForward(6 * MIN + 6e3); await expect.poll(() => b.nudges.length, { timeout: 15000 }).toBe(3);
  for (const x of b.nudges) expect(x, '提醒只帶卷號').toEqual({ scroll: 1 });
});
test('1 每一卷沒畫完的都提醒；畫完的、還沒開始的不用', async ({ page }) => {
  const b = backend({ 1: Array(8).fill([OTHER, 1]), 2: [[OTHER, 1], [OTHER, 1], ['ORG', 0]], 3: [[OTHER, 1], [OTHER, 0]], 4: [] });
  await open(page, b, true);
  await expect.poll(() => b.nudges.map(x => x.scroll).sort(), { timeout: 15000 }).toEqual([2, 3]);
  await page.clock.fastForward(6 * MIN + 6e3);
  await expect.poll(() => b.nudges.map(x => x.scroll).sort(), { timeout: 15000 }).toEqual([2, 2, 3, 3]);
});

test('2 交稿存進去了但回應斷掉：顯示已交出，只寫一次', async ({ page }) => {
  const b = backend({ 1: [[OTHER, 1], [ME, 0]] }); b.dropSubmit = true;
  await open(page, b);
  await page.locator('#goB').click(); await dot(page);
  await page.locator('#send').click();
  await expect(page.locator('#msg')).toHaveText('已交出第2棒。');
  await polled(page, b); await polled(page, b);
  await expect(page.locator('#msg')).toHaveText('已交出第2棒。');
  expect(b.count('relay_submit')).toBe(1); expect(await drafts(page)).toEqual([]);
  expect(b.nudges.length, '交出後照樣提醒下一棒').toBeGreaterThan(1);
});
test('2 存進去後整個斷線：草稿先留著，連上再查，不說讓給別人', async ({ page }) => {
  const b = backend({ 1: [[OTHER, 1], [ME, 0]] }); b.dropSubmit = 'offline'; b.historyDown = true;
  const seen = []; await page.exposeFunction('seen', t => seen.push(t));
  await open(page, b);
  await page.evaluate(() => new MutationObserver(() => window.seen(document.querySelector('#msg').textContent)).observe(document.querySelector('#msg'), { childList: true, characterData: true, subtree: true }));
  await page.locator('#goB').click(); await dot(page);
  await page.locator('#send').click();
  await expect(page.locator('#msg')).toHaveText(FAIL);
  await page.waitForTimeout(6000);
  expect(await drafts(page), '還沒確定前草稿留著').toHaveLength(1);
  b.down = false; await polled(page, b); await polled(page, b);
  b.historyDown = false;
  await expect(page.locator('#msg')).toHaveText('已交出第2棒。', { timeout: 15000 });
  expect(seen.filter(t => LOST.test(t))).toEqual([]); expect(await drafts(page)).toEqual([]);
  expect(b.count('relay_submit')).toBe(1);
});
test('2 真的被別人接手：照樣說讓給別人', async ({ page }) => {
  const b = backend({ 1: [[OTHER, 1], [ME, 0]] });
  await open(page, b);
  await page.locator('#goB').click(); await dot(page);
  b.scrolls.get(1)[1].device = OTHER;
  await expect(page.locator('#msg')).toHaveText(LOST, { timeout: 15000 });
  await expect(page.locator('#send')).toBeHidden();
});

test('3 別人開了新卷，重新整理後還是回得到自己那一棒', async ({ page }) => {
  const b = backend({ 1: [[OTHER, 1], [ME, 0]] });
  await open(page, b);
  await page.locator('#goB').click(); await dot(page);
  const [key] = await drafts(page), draft = await page.evaluate(k => localStorage.getItem(k), key);
  expect(draft).toMatch(/[^0]/);
  b.scrolls.set(2, Array.from({ length: 8 }, (_, i) => ({ n: i + 1, device: null, px: '', at: 1 })));
  await page.reload();
  await expect(page.locator('#sNo')).toHaveText('第2卷');
  await expect(page.locator('#goB')).toHaveText('繼續畫第2棒');
  await page.locator('#goB').click();
  await expect(page.locator('#send')).toBeVisible();
  await expect(page.locator('#dHead .tm')).toHaveText('第2棒');
  await page.locator('#send').click();
  await expect(page.locator('#msg')).toHaveText('已交出第2棒。');
  expect(b.scrolls.get(1)[1].px, '草稿原封不動交到第1卷').toBe(draft);
  expect(b.count('relay_claim'), '不能去領新卷的棒').toBe(0);
  expect(await drafts(page)).toEqual([]);
});
test('3 沒有畫到一半的棒：按鈕還是「去接棒」', async ({ page }) => {
  await open(page, backend({ 1: [[OTHER, 1], [OTHER, 0]], 2: [] }));
  await expect(page.locator('#goB')).toHaveText('去接棒');
});

for (const width of [390, 1280]) test(`7 交出後看得到「已交出第N棒」，草稿刪乾淨 @${width}px`, async ({ page }) => {
  await page.setViewportSize({ width, height: 800 });
  const b = backend({ 1: [[OTHER, 1]], 2: [[OTHER, 1], [OTHER, 0]] });
  await open(page, b);
  await page.locator('#goB').click();
  await page.locator('#drawScroll1').getByRole('button', { name: '接第2棒' }).click();
  await page.getByRole('button', { name: '領取第2棒' }).click();
  await dot(page); expect(await drafts(page)).toHaveLength(1);
  await page.locator('#send, #dHead .hb.on').filter({ visible: true }).first().click();
  await expect(page.locator('#msg')).toHaveText('已交出第2棒。');
  await polled(page, b); await polled(page, b);
  await expect(page.locator('#msg')).toHaveText('已交出第2棒。');
  await expect(page.locator('#msg')).toBeInViewport();
  expect(await drafts(page)).toEqual([]);
  expect(b.scrolls.get(1)[1].px).toHaveLength(3072); expect(b.count('relay_submit')).toBe(1);
});
