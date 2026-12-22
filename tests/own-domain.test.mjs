// 規格（2026-12-23）：線上版只有 https://onholdlab.com/relay-ai-guess/。從 onholdlab.github.io 打開會轉過去，? 和 # 照帶；其他地方不轉到官網。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

for (const page of ['']) test(`/${page} 從 github.io 轉到官網`, () => {
  const html = readFileSync(new URL('../' + page + 'index.html', import.meta.url), 'utf8');
  const code = html.match(/<script id="own-domain">([\s\S]*?)<\/script>/)[1];
  const go = hostname => { const went = []; vm.runInNewContext(code, { location: { hostname, search: '?lang=en', hash: '#x', replace: u => went.push(u) } }); return went; };
  assert.deepEqual(go('onholdlab.github.io'), ['https://onholdlab.com/relay-ai-guess/' + page + '?lang=en#x']);
  for (const h of ['onholdlab.com', 'localhost']) assert.ok(!go(h).some(u => u.startsWith('http')), h);
});
