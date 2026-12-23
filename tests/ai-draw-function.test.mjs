// 規格:玩家觸發時,8號畫好的圖先收進 pending_px,不直接放上畫布;Claude 與 Gemini 兩種金鑰都能用。
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const fn = fileURLToPath(new URL('../supabase/functions/relay-ai-draw/index.ts', import.meta.url));
const run = env => {
  const code = `
  const env=${JSON.stringify({ SUPABASE_URL: 'http://db', SUPABASE_SECRET_KEY: 'sb_secret_x', ...env })};let h;const log=[];
  globalThis.Deno={env:{get:k=>env[k]},serve:f=>{h=f}};
  const strokes=Array.from({length:6},(_,i)=>({tool:'line',color:5,size:1,from:[0,i],to:[47,i]})),out=JSON.stringify({strokes});
  let sec={ai_slot:3,pending_px:env.PENDING||null};
  globalThis.fetch=async(u,o={})=>{u=String(u);const m=o.method||'GET',b=o.body?JSON.parse(o.body):null;log.push([m,u,b]);
    const J=x=>new Response(JSON.stringify(x));
    if(u.includes('api.anthropic.com'))return J({content:[{type:'text',text:out}]});
    if(u.includes('generativelanguage'))return J({candidates:[{content:{parts:[{text:'想一下',thought:true},{text:out}]}}]});
    if(u.includes('relay_host'))return J([]);
    if(u.includes('relay_secret'))return J([sec]);
    if(u.includes('relay_slots'))return J([{n:2,px:'3'.repeat(3072)},{n:3,px:null}]);
    return J([])};
  await import(${JSON.stringify('file://' + fn)});
  const r=await h(new Request('http://f',{method:'POST',body:JSON.stringify({scroll:1})}));
  console.log(JSON.stringify({reply:await r.json(),log}));`;
  // 寫成檔案再跑:node -e 會多出全域的 module,跟 Deno 不一樣
  const dir = mkdtempSync(join(tmpdir(), 'relay-fn-')), f = join(dir, 'run.mjs'); writeFileSync(f, code);
  const r = spawnSync(process.execPath, ['--experimental-strip-types', '--no-warnings', f], { encoding: 'utf8' }); rmSync(dir, { recursive: true, force: true });
  assert.equal(r.status, 0, r.stderr); return JSON.parse(r.stdout.trim().split('\n').at(-1));
};
for (const [name, env, host] of [['Claude', { ANTHROPIC_API_KEY: 'k' }, 'api.anthropic.com'], ['Gemini', { GEMINI_API_KEY: 'k' }, 'generativelanguage']]) {
  test(name + ':畫好先收著,不直接放上畫布', () => {
    const { reply, log } = run(env);
    assert.deepEqual(reply, { ok: true });
    assert.equal(log.filter(x => x[1].includes(host)).length, 1);
    const saved = log.find(x => x[0] === 'PATCH' && x[2].pending_px);
    assert.equal(saved[2].pending_px.length, 3072); assert.equal(saved[2].ops.length, 6);
    assert.equal(log.some(x => x[0] === 'PATCH' && x[1].includes('relay_slots')), false);
  });
}
test('已經畫好就不再呼叫模型;沒有金鑰時也不透露', () => {
  assert.equal(run({ GEMINI_API_KEY: 'k', PENDING: 'x' }).log.some(x => x[1].includes('generativelanguage')), false);
  assert.deepEqual(run({}).reply, { ok: true });
});
