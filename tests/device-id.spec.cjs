// 規格（2026-12-23）：接力只憑裝置代碼認人，不能用排行榜公開過的代碼；沒公開過的舊代碼沿用，畫到一半的棒不會掉。
const { test, expect } = require('@playwright/test');
const OLD = 'old-shared-device-0001';
async function used(page, seed) {
  let id = null;
  await page.addInitScript(o => { for (const k in o) localStorage.setItem(k, o[k]); }, seed);
  await page.route(/supabase\.co/, r => {
    const b = r.request().postDataJSON() || {};
    if (b.p_device) id = b.p_device;
    return r.fulfill({ headers: { 'access-control-allow-origin': '*', 'access-control-allow-headers': '*' }, json: { same: true } });
  });
  await page.goto('/');
  await expect.poll(() => id).toBeTruthy();
  return id;
}
test('只玩過接力：沿用舊代碼', async ({ page }) => { expect(await used(page, { 'ohl-device': OLD })).toBe(OLD); });
test('上過十字路口排行榜：換新代碼', async ({ page }) => { expect(await used(page, { 'ohl-device': OLD, 'scramble-best': '9' })).not.toBe(OLD); });
test('舊代碼正被排行榜使用：換新代碼', async ({ page }) => { expect(await used(page, { 'ohl-device': OLD, 'cr-device': OLD })).not.toBe(OLD); });
