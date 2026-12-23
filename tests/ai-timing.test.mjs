// 規格:AI 那一棒不能靠時間看出來。上一棒畫完後先顯示「可領」,隨機時間後「畫畫中」,再隨機時間後才放上已畫好的圖。
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, chmodSync, chownSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const base = '/usr/lib/postgresql', ver = existsSync(base) ? readdirSync(base).sort().at(-1) : null;
const bin = ver && join(base, ver, 'bin'), ok = bin && existsSync(join(bin, 'initdb'));

test('8號的時間表(真的 Postgres)', { skip: !ok && '這台沒有 Postgres' }, t => {
  const dir = mkdtempSync(join(tmpdir(), 'relay-')), root = process.getuid() === 0, id = root ? +execFileSync('id', ['-u', 'postgres']) : 0;
  if (root) chownSync(dir, id, +execFileSync('id', ['-g', 'postgres'])); chmodSync(dir, 0o700);
  const run = (cmd, args, input) => root ? execFileSync('runuser', ['-u', 'postgres', '--', join(bin, cmd), ...args], { input, encoding: 'utf8', cwd: '/', stdio: ['pipe', 'pipe', 'pipe'] })
    : execFileSync(join(bin, cmd), args, { input, encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'] });
  run('initdb', ['-D', join(dir, 'd'), '-U', 'postgres', '-A', 'trust']);
  run('pg_ctl', ['-D', join(dir, 'd'), '-l', join(dir, 'log'), '-o', `-k ${dir} -c listen_addresses=''`, '-w', 'start']);
  t.after(() => { run('pg_ctl', ['-D', join(dir, 'd'), '-m', 'immediate', 'stop']); rmSync(dir, { recursive: true, force: true }); });
  const q = s => run('psql', ['-h', dir, '-U', 'postgres', '-X', '-q', '-t', '-A', '-v', 'ON_ERROR_STOP=1'], s).trim();
  const sql = readFileSync(new URL('../supabase/relay.sql', import.meta.url), 'utf8');
  q('create role anon; create role authenticated; create schema extensions; create extension pgcrypto schema extensions;');
  q(sql); q(sql); // 重跑也安全
  const st = d => JSON.parse(q(`select relay_state('${d}')`)), leg = (d, n) => st(d).slots[n - 1];
  const px = "repeat('3',3072)";
  // 固定 AI 在第2棒
  q("update relay_slots set device=null; update relay_slots set device='ORG' where n=2; update relay_secret set ai_slot=2;");
  assert.equal(q(`select relay_claim('player-aaaa',1,1)`), 't');
  q(`select relay_submit('player-aaaa',1,1,${px})`);

  // 交棒的人看到第2棒是「可領」,不是立刻「畫畫中」
  assert.equal(leg('player-aaaa', 2).busy, false);
  const [take, draw] = q("select extract(epoch from take_at-now())/60, extract(epoch from publish_at-take_at)/60 from relay_secret").split('|').map(Number);
  assert.ok(take > 9 && take <= 360, 'take ' + take); assert.ok(draw >= 20 && draw <= 90, 'draw ' + draw);
  // 還沒到時間,就算已經畫好也不會出現
  q("update relay_secret set pending_px=repeat('5',3072)");
  assert.equal(leg('player-bbbb', 2).px, '');
  assert.equal(st('player-bbbb').drawScroll, 1);

  // 有人想領:回 false,8號馬上領走,對所有人都變「畫畫中」,而且沒有把棒給那個人
  assert.equal(q(`select relay_claim('player-bbbb',1,2)`), 'f');
  assert.equal(leg('player-bbbb', 2).busy, true); assert.equal(leg('player-bbbb', 2).mine, false);
  assert.equal(st('player-bbbb').my, null);
  assert.throws(() => q(`select relay_claim('player-bbbb',1,2)`), /taken/);
  assert.equal(leg('player-cccc', 2).px, '');

  // 時間到、還沒畫好:繼續「畫畫中」;畫好了才放上去,下一棒開放
  q("update relay_secret set publish_at=now()-interval '1 minute', pending_px=null");
  assert.equal(leg('player-cccc', 2).busy, true);
  q("update relay_secret set pending_px=repeat('5',3072)");
  assert.equal(leg('player-cccc', 2).px, '5'.repeat(3072));
  assert.equal(q(`select relay_claim('player-cccc',1,3)`), 't');
  // 揭曉前任何人的狀態都不含時間表或答案
  assert.doesNotMatch(q(`select relay_state('player-dddd')`), /take_at|publish|pending|ORG/);
  assert.equal(st('player-dddd').meta.aiSlot, null);

  // 沒人想領時,到了 take_at 自己變「畫畫中」
  q("update relay_slots set px=null, done_at=null where n=2; update relay_secret set take_at=now()+interval '1 hour', publish_at=now()+interval '2 hours'");
  const v = st('player-dddd').v; assert.equal(leg('player-dddd', 2).busy, false);
  q("update relay_secret set take_at=now()-interval '1 minute'");
  assert.notEqual(st('player-dddd').v, v); assert.equal(leg('player-dddd', 2).busy, true);
});
