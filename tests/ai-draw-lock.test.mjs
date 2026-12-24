// 規格（2026-12-25）：等模型回應時，主辦方放了圖、按了「現在畫」或清空全部，晚到的回應一律丟掉，不能蓋掉畫、不能換掉重播筆畫、不能混進新的一輪。
// 呼叫模型最多等 2 分鐘（比 5 分鐘的鎖短）；上鎖用兩次條件更新，不用 or=。
// 用記憶體裡的假 PostgREST：只實作函數會用到的篩選，沒看過的寫法就回 400。
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const fn = fileURLToPath(new URL('../supabase/functions/relay-ai-draw/index.ts', import.meta.url));

// 以下會寫進暫存檔、在另一個 Node 裡跑（函數一載入就讀環境變數，每個情境要重新載入）
async function harness(env, fnUrl, scenario) {
  let handler, clock = Date.parse('2026-12-25T00:00:00.123Z'), tick = 0;
  Date.now = () => clock; const RealDate = Date; globalThis.Date = class extends RealDate { constructor(...a) { super(...(a.length ? a : [clock])); } static now() { return clock; } };
  globalThis.Deno = { env: { get: k => env[k] }, serve: f => { handler = f; } };
  const P = c => c.repeat(3072), born = () => new RealDate(clock).toISOString().replace('Z', String(++tick).padStart(3, '0') + '+00:00'); // 微秒，跟真的 PostgREST 一樣
  const T = {}, log = [], waits = [], timeouts = [];
  const w = {
    T, log, timeouts, P,
    round(k, donePx) { T.relay_scrolls = [{ id: 1, done_at: null }]; T.relay_votes = []; T.relay_host = [{ token_hash: '*' }];
      T.relay_slots = Array.from({ length: 8 }, (_, i) => ({ scroll: 1, n: i + 1, device: i + 1 === k ? 'ORG' : null, claimed_at: i + 1 === k ? born() : null, px: i + 1 < k && donePx ? P(donePx) : null, done_at: null }));
      T.relay_secret = [{ scroll: 1, ai_slot: k, locked_at: null, ops: null, model: null, pending_px: null }]; },
    slot: n => T.relay_slots.find(x => x.n === n), get secret() { return T.relay_secret[0]; },
    // relay.sql 的 relay_upload／relay_upload_strokes／relay_reset
    uploadImage(c) { const s = w.slot(w.secret.ai_slot); if (s.px) throw new Error('already_done'); s.px = P(c); },
    uploadStrokes(c) { w.uploadImage(c); w.secret.ops = [{ manual: true }]; w.secret.model = 'chat'; },
    call: (token) => handler(new Request('http://f', { method: 'POST', body: JSON.stringify({ scroll: 1, token }) })).then(async r => ({ status: r.status, ...await r.json() })),
    // 等到第 i 次模型呼叫真的送出，回傳「放行」的函數；顏色 c 決定這次畫出什麼
    async model(i) { while (!waits[i]) await new Promise(r => setImmediate(r)); return c => waits[i](c); },
    pass(ms) { clock += ms; }, onDb: null, calls: () => waits.length,
  };
  const ops = c => Array.from({ length: 6 }, (_, i) => ({ tool: 'rect', color: c, size: 1, from: [0, 0], to: [47, 63 - i], solid: true }));
  const time = v => { const m = /^(.*?\.\d{3})(\d{3})?(.*)$/.exec(v.replace(/^([^.]*?)(Z|[+-]\d\d:\d\d)$/, '$1.000$2')); return RealDate.parse(m[1] + m[3]) * 1000 + +(m[2] || 0); };
  const match = (row, col, f) => {
    if (!(col in row)) throw new Error('沒有這個欄位 ' + col);
    const v = row[col], t = /_at$/.test(col);
    if (f === 'is.null') return v == null; if (f === 'not.is.null') return v != null;
    const m = /^(eq|lt|neq|in)\.(.*)$/s.exec(f); if (!m) throw new Error('沒看過的篩選 ' + f);
    if (v == null) return false; if (v === '*') return true;
    if (m[1] === 'in') return m[2].slice(1, -1).split(',').includes(String(v));
    const a = t ? time(v) : String(v), b = t ? time(m[2]) : m[2];
    return m[1] === 'eq' ? a === b : m[1] === 'neq' ? a !== b : a < b;
  };
  AbortSignal.timeout = ms => { const c = new AbortController(); timeouts.push({ ms, fire: () => c.abort(new DOMException('timed out', 'TimeoutError')) }); return c.signal; };
  globalThis.fetch = async (u, o = {}) => {
    u = String(u); const J = (x, status = 200) => new Response(JSON.stringify(x), { status });
    if (!u.startsWith('http://db/rest/v1/')) {
      const claude = u.includes('api.anthropic.com'); if (!claude && !u.includes('generativelanguage')) throw new Error('不該連 ' + u);
      return new Promise((ok, no) => { o.signal?.addEventListener('abort', () => no(o.signal.reason));
        waits.push(c => { const text = JSON.stringify({ strokes: ops(c) }); ok(J(claude ? { content: [{ type: 'text', text }] } : { candidates: [{ content: { parts: [{ text }] } }] })); }); });
    }
    const url = new URL(u), table = url.pathname.split('/').pop(), method = o.method || 'GET', body = o.body ? JSON.parse(o.body) : null;
    log.push([method, table, url.search, body]); await null;
    if (w.onDb) await w.onDb(method, table, url.search, body);
    try {
      const rows = T[table].filter(r => [...url.searchParams].every(([k, f]) => k === 'select' || (k === 'or' ? f.slice(1, -1).split(',').some(x => match(r, x.slice(0, x.indexOf('.')), x.slice(x.indexOf('.') + 1))) : match(r, k, f))));
      if (method === 'PATCH') for (const r of rows) Object.assign(r, body);
      return J(rows);
    } catch (e) { return J({ message: String(e) }, 400); }
  };
  await import(fnUrl);
  console.log('結果' + JSON.stringify(await scenario(w)));
}
function run(scenario, env = { ANTHROPIC_API_KEY: 'k' }) {
  const dir = mkdtempSync(join(tmpdir(), 'relay-lock-')), f = join(dir, 'run.mjs');
  writeFileSync(f, `(${harness})(${JSON.stringify({ SUPABASE_URL: 'http://db', SUPABASE_SECRET_KEY: 'sb_secret_x', ...env })},${JSON.stringify('file://' + fn)},${scenario}).catch(e=>{console.error(e);process.exit(1)})`);
  const r = spawnSync(process.execPath, ['--experimental-strip-types', '--no-warnings', f], { encoding: 'utf8', timeout: 20000 }); rmSync(dir, { recursive: true, force: true });
  assert.equal(r.status, 0, r.stderr || '逾時');
  return JSON.parse(r.stdout.split('\n').find(l => l.startsWith('結果')).slice(2));
}

test('4 等回應時主辦方貼筆畫：畫和重播筆畫都還是主辦方的', () => {
  for (const token of ['', 'host']) {
    const r = run(`async w=>{w.round(3,'3');const a=w.call(${JSON.stringify(token)});const go=await w.model(0);w.uploadStrokes('9');go(5);const reply=await a;return{reply,px:w.slot(3).px[0],s:w.secret}}`);
    assert.equal(r.px, '9'); assert.deepEqual(r.s.ops, [{ manual: true }]); assert.equal(r.s.model, 'chat'); assert.equal(r.s.pending_px, null);
    if (token) assert.equal(r.reply.status, 409); else assert.deepEqual(r.reply, { status: 200, ok: true });
  }
});
test('4 等回應時主辦方傳圖片：不留下對不上的重播筆畫', () => {
  for (const token of ['', 'host']) {
    const r = run(`async w=>{w.round(3,'3');const a=w.call(${JSON.stringify(token)});const go=await w.model(0);w.uploadImage('9');go(5);await a;return{px:w.slot(3).px[0],s:w.secret}}`);
    assert.equal(r.px, '9'); assert.equal(r.s.ops, null); assert.equal(r.s.pending_px, null);
  }
});
test('4 剛檢查完、正要寫入的那一刻主辦方才放圖，也不會蓋掉', () => {
  for (const kind of ['uploadStrokes', 'uploadImage']) for (const token of ['', 'host']) {
    const r = run(`async w=>{w.round(3,'3');let armed=false,hit=0;w.onDb=(m,t,q,b)=>{if(armed&&m==='PATCH'&&!hit){hit=1;w.${kind}('9')}};
      const a=w.call(${JSON.stringify(token)});const go=await w.model(0);armed=true;go(5);await a;return{hit,px:w.slot(3).px[0],s:w.secret}}`);
    const label = kind + '／' + (token || '玩家'); assert.equal(r.hit, 1, label); assert.equal(r.px, '9', label);
    assert.deepEqual(r.s.ops, kind === 'uploadStrokes' ? [{ manual: true }] : null, label); assert.equal(r.s.pending_px, null, label);
  }
});
test('4 鎖過期後主辦方按「現在畫」：先前那次晚到的回應丟掉', () => {
  const r = run(`async w=>{w.round(3,'3');const a=w.call('');const first=await w.model(0);w.pass(5*60e3+1);
    const b=w.call('host');const second=await w.model(1);second(7);const reply=await b;first(5);await a;return{reply,px:w.slot(3).px[0],s:w.secret}}`);
  assert.equal(r.reply.ok, true); assert.equal(r.px, '7'); assert.equal(r.s.ops[0].color, 7); assert.equal(r.s.pending_px[0], '7');
  // 反過來：主辦方那次還沒回來，先前那次先到，也不能先寫
  const q = run(`async w=>{w.round(3,'3');const a=w.call('');const first=await w.model(0);w.pass(5*60e3+1);
    const b=w.call('host');const second=await w.model(1);first(5);await a;const mid=w.secret.pending_px;second(7);await b;return{mid,px:w.slot(3).px[0],ops:w.secret.ops}}`);
  assert.equal(q.mid, null); assert.equal(q.px, '7'); assert.equal(q.ops[0].color, 7);
});
test('5 等回應時主辦方清空全部：上一輪的回應不進新的第1卷，就算新一輪 AI 剛好同一棒、上一棒也畫好了', () => {
  for (const token of ['', 'host']) for (const early of [false, true]) {
    const r = run(`async w=>{w.round(3,'3');let armed=false;w.onDb=(m)=>{if(armed&&m==='PATCH'){armed=false;w.round(3,'8')}};const a=w.call(${JSON.stringify(token)});const go=await w.model(0);
      if(${early})armed=true;else w.round(3,'8');go(5);await a;return{px:w.slot(3).px,s:w.secret,done:w.T.relay_scrolls[0].done_at}}`);
    assert.deepEqual([r.px, r.s.ops, r.s.pending_px, r.s.model, r.done], [null, null, null, null, null], (token || '玩家') + (early ? '／寫入前一刻' : ''));
  }
});
for (const [name, env] of [['Claude', { ANTHROPIC_API_KEY: 'k' }], ['Gemini', { GEMINI_API_KEY: 'k' }]]) test('6 模型最多等 2 分鐘，逾時就放棄、什麼都不寫：' + name, () => {
  const r = run(`async w=>{w.round(3,'3');const a=w.call('host');await w.model(0);const ms=w.timeouts.map(x=>x.ms);if(!ms.length)return{ms};w.timeouts[0].fire();const reply=await a;
    const again=await w.call('host');w.pass(5*60e3+1);const b=w.call('host');(await w.model(1))(7);return{ms,reply,again,last:await b,px:w.slot(3).px[0]}}`, env);
  assert.equal(r.ms.length, 1, '呼叫模型要有時限'); assert.ok(r.ms[0] <= 120e3, r.ms[0] + ' 毫秒');
  assert.equal(r.reply.status, 500); assert.equal(r.again.error, 'already_drawing'); assert.equal(r.last.ok, true); assert.equal(r.px, '7');
});
test('上鎖：沒鎖和過期都拿得到，5 分鐘內拿不到；不用 or=', () => {
  const r = run(`async w=>{w.round(3,'3');const out=[];const a=w.call('host');const go=await w.model(0);out.push((await w.call('host')).error);w.pass(4*60e3);out.push((await w.call('host')).error);w.pass(61e3);
    const b=w.call('host');(await w.model(1))(7);out.push((await b).ok);go(5);out.push((await a).status);return{out,or:w.log.filter(x=>/[?&]or=/.test(x[2])).length,calls:w.calls()}}`);
  assert.deepEqual(r, { out: ['already_drawing', 'already_drawing', true, 409], or: 0, calls: 2 });
});
test('主辦方「現在畫」成功：畫、重播筆畫是同一張；第8棒畫完記下完成時間', () => {
  const r = run(`async w=>{w.round(8,'3');const a=w.call('host');(await w.model(0))(7);const reply=await a;return{reply,px:w.slot(8).px===w.secret.pending_px,ops:w.secret.ops.length,done:!!w.T.relay_scrolls[0].done_at}}`);
  assert.deepEqual(r, { reply: { status: 200, ok: true, strokes: 6 }, px: true, ops: 6, done: true });
});
