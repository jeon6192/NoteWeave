import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createPanelRefresh } from './panel-refresh.ts';

const settle = async () => { for (let i = 0; i < 6; i++) await Promise.resolve(); };
const deferred = () => {
  let resolve!: () => void, reject!: (error: unknown) => void;
  const promise = new Promise<void>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
};

test('기본 350ms trailing debounce와 작업 없는 resume', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let calls = 0;
  const queue = createPanelRefresh({ enabled: () => true, run: async () => { calls++; } });
  queue.resume(); t.mock.timers.tick(1000); assert.equal(calls, 0);
  queue.request(); t.mock.timers.tick(349); assert.equal(calls, 0);
  queue.request(); t.mock.timers.tick(349); assert.equal(calls, 0);
  queue.resume(); t.mock.timers.tick(1); await settle(); assert.equal(calls, 1);
  queue.resume(); t.mock.timers.tick(1000); await settle(); assert.equal(calls, 1);
  queue.dispose();
});

test('숨김 요청 보존·resume 재평가·실행 직전 guard', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let enabled = false, calls = 0;
  const queue = createPanelRefresh({ enabled: () => enabled, run: async () => { calls++; }, delayMs: 10 });
  queue.request(); queue.resume(); t.mock.timers.tick(100); assert.equal(calls, 0);
  enabled = true; queue.resume(); t.mock.timers.tick(9); assert.equal(calls, 0);
  enabled = false; t.mock.timers.tick(1); await settle(); assert.equal(calls, 0);
  enabled = true; queue.resume(); t.mock.timers.tick(10); await settle(); assert.equal(calls, 1);
  queue.request(); enabled = false; queue.resume(); enabled = true;
  t.mock.timers.tick(100); assert.equal(calls, 1);
  queue.resume(); t.mock.timers.tick(10); await settle(); assert.equal(calls, 2);
  queue.dispose();
});

test('실행 중 요청은 직렬 후속 하나로 병합하고 숨김 동안 보존', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const first = deferred(); let calls = 0, active = 0, maxActive = 0, enabled = true;
  const queue = createPanelRefresh({ enabled: () => enabled, delayMs: 10, run: async () => {
    calls++; active++; maxActive = Math.max(maxActive, active);
    if (calls === 1) await first.promise;
    active--;
  } });
  queue.request(); t.mock.timers.tick(10);
  for (let i = 0; i < 20; i++) { queue.request(); queue.resume(); }
  t.mock.timers.tick(100); assert.equal(calls, 1);
  enabled = false; first.resolve(); await settle(); t.mock.timers.tick(100); assert.equal(calls, 1);
  enabled = true; queue.resume(); t.mock.timers.tick(10); await settle();
  assert.equal(calls, 2); assert.equal(maxActive, 1);
  t.mock.timers.tick(100); assert.equal(calls, 2); queue.dispose();
});

test('실패는 후속을 버리고 명시 request로만 재개해', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const first = deferred(), failure = new Error('합성 실패'); const errors: unknown[] = []; let calls = 0;
  const queue = createPanelRefresh({ enabled: () => true, delayMs: 10, run: async () => {
    calls++; if (calls === 1) await first.promise;
  }, onError: error => { errors.push(error); throw new Error('합성 보고 실패'); } });
  queue.request(); t.mock.timers.tick(10); queue.request(); first.reject(failure); await settle();
  queue.resume(); t.mock.timers.tick(100); await settle(); assert.equal(calls, 1); assert.deepEqual(errors, [failure]);
  queue.request(); t.mock.timers.tick(10); await settle(); assert.equal(calls, 2); queue.dispose();
});

test('동기 throw와 오류 콜백 없는 rejection도 소비해', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  for (const run of [() => { throw new Error('동기'); }, async () => { throw new Error('비동기'); }]) {
    const queue = createPanelRefresh({ enabled: () => true, delayMs: 1, run });
    queue.request(); t.mock.timers.tick(1); await settle(); queue.resume(); t.mock.timers.tick(10); queue.dispose();
  }
});

test('dispose는 타이머·실행 중 후속·실패 보고를 막아', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let calls = 0;
  const pending = createPanelRefresh({ enabled: () => true, run: async () => { calls++; }, delayMs: 1 });
  pending.request(); pending.dispose(); pending.request(); pending.resume(); t.mock.timers.tick(100); assert.equal(calls, 0);
  const first = deferred(); let errors = 0;
  const running = createPanelRefresh({ enabled: () => true, delayMs: 1, run: () => { calls++; return first.promise; }, onError: () => { errors++; } });
  running.request(); t.mock.timers.tick(1); running.request(); running.dispose(); first.reject(new Error('종료 뒤 실패'));
  await settle(); running.resume(); running.request(); t.mock.timers.tick(100); await settle();
  assert.equal(calls, 1); assert.equal(errors, 0);
});
