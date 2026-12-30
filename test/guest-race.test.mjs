import assert from 'node:assert/strict';
import test from 'node:test';
import worker, { CookieStore, GenerationRunner } from '../worker.js';

const api = globalThis.__GEMINI_WORKER_TEST__;
api.__setConnect(null);
const APP = '{"cfb2h":"boq_gemini-web-uiserver_race","d2zJAe":"AIza-race","PI9WOb":"token-race"}';
const env = { UPSTREAM_SOCKET: 'false', LOG_REQUESTS: 'false' };
const REFUSED = ")]}'\n\n" + JSON.stringify([['wrb.fr', null, null, null, null, [7, null, [['BardErrorInfo', [1007]]]]]]) + '\n';
const kind = (input) => {
  const url = String(input?.url || input);
  return url.includes('processSession') ? 'session' : url.includes('StreamGenerate') ? 'stream' : url.includes('rpcids') ? 'rpc' : 'app';
};
function answer(text) {
  const inner = new Array(43).fill(null);
  inner[4] = [['rc', [text]]];
  return JSON.stringify([['wrb.fr', null, JSON.stringify(inner)]]) + '\n';
}
// A response that never produces a byte; records whether it was dropped.
function silent(init, state) {
  return new Response(new ReadableStream({
    start(c) { init.signal?.addEventListener('abort', () => { state.dropped = true; try { c.error(init.signal.reason); } catch {} }); },
  }));
}
async function drain(cfg) {
  let text = '';
  for await (const delta of api.generateStream(cfg, 'hi', api.GUEST_MODE, 1, null, null, null, '')) text += delta;
  return text;
}

test('a guest turn survives a run of instant refusals in both response modes', async t => {
  let calls = 0;
  t.mock.method(globalThis, 'fetch', async (input) => {
    if (kind(input) === 'app') return new Response(APP);
    return new Response(++calls % 6 ? REFUSED : answer('finally'));
  });
  const cfg = () => api.getConfig({ ...env, PROCESS_SESSION: 'false', GEMINI_ORIGIN: 'https://refused.test' });
  assert.equal(await drain(cfg()), 'finally');
  assert.equal((await api.generateResult(cfg(), 'hi', api.GUEST_MODE, 1)).text, 'finally');
  assert.equal(calls, 12);
});

test('a guest turn stops after its attempt budget and reports the empty answer', async t => {
  let calls = 0;
  t.mock.method(globalThis, 'fetch', async (input) => kind(input) === 'app' ? new Response(APP) : (calls++, new Response(REFUSED)));
  const cfg = api.getConfig({ ...env, PROCESS_SESSION: 'false', RETRY_ATTEMPTS: '1', GEMINI_ORIGIN: 'https://budget.test' });
  assert.equal((await api.generateResult(cfg, 'hi', api.GUEST_MODE, 1)).text, '');
  assert.equal(calls, 4);
});

test('a silent transport is raced by the other one, and the loser is cancelled', async t => {
  const state = {};
  t.mock.method(globalThis, 'fetch', async (input, init = {}) => ({
    app: () => new Response(APP), rpc: () => new Response('[]'),
    session: () => silent(init, state), stream: () => new Response(answer('from the hedge')),
  })[kind(input)]());
  const cfg = api.getConfig({ ...env, HEDGE_DELAY_MS: '30', GEMINI_ORIGIN: 'https://hedge.test' });
  const started = Date.now();
  assert.equal(await drain({ ...cfg, process_session: false, hedge_delay_ms: 0 }), 'from the hedge');
  // Reuse the page tokens but let the session header lookup succeed.
  assert.equal(await (async () => { let out = ''; for await (const d of api.generateStream(cfg, 'hi', 1, 1, null, null, null, api.buildModelSelectHeader('a'.repeat(16), 1))) out += d; return out; })(), 'from the hedge');
  assert.ok(state.dropped);
  assert.ok(Date.now() - started < 1500);
});

test('signed-in turns are never hedged, so no extra account quota is spent', async t => {
  let calls = 0;
  t.mock.method(globalThis, 'fetch', async (input) => {
    if (kind(input) === 'app') return new Response(APP);
    calls++;
    await new Promise(r => setTimeout(r, 120));
    return new Response(answer('account answer'));
  });
  const cfg = api.getConfig({ ...env, PROCESS_SESSION: 'false', HEDGE_DELAY_MS: '10', GEMINI_ORIGIN: 'https://quota.test' });
  cfg.cookie = 'SAPISID=x; SID=y'; cfg.xsrf_token = 'at';
  assert.equal(await drain(cfg), 'account answer');
  assert.equal(calls, 1);
});

test('canned failures on StreamGenerate are retried; short answers that resemble one are kept', async t => {
  const replies = ['Sorry, something went wrong. Please try again.', 'Sorry'];
  t.mock.method(globalThis, 'fetch', async (input) => kind(input) === 'app' ? new Response(APP) : new Response(answer(replies.shift())));
  const cfg = api.getConfig({ ...env, PROCESS_SESSION: 'false', GEMINI_ORIGIN: 'https://canned.test' });
  assert.equal(await drain(cfg), 'Sorry');
  assert.equal(replies.length, 0);
});

test('Cron warms the guest record once per interval and a request then needs no app page', async t => {
  const data = new Map();
  const store = new CookieStore({ storage: {
    get: async k => structuredClone(data.get(k)), put: async (k, v) => { data.set(k, structuredClone(v)); },
  } }, { ...env, GEMINI_ORIGIN: 'https://warm.test' });
  const bound = { ...env, PROCESS_SESSION: 'false', GEMINI_ORIGIN: 'https://warm.test', COOKIE_STORE: {
    idFromName: () => 'settings', get: () => ({ fetch: (input, init) => store.fetch(new Request(input, init)) }),
  } };
  const calls = { app: 0, rpc: 0, stream: 0 };
  t.mock.method(globalThis, 'fetch', async (input) => {
    calls[kind(input)]++;
    return new Response(kind(input) === 'app' ? APP : kind(input) === 'rpc' ? '[]' : answer('warm answer'));
  });
  const cron = async () => { const tasks = []; await worker.scheduled({}, bound, { waitUntil: p => tasks.push(p) }); await Promise.all(tasks); };
  await cron(); await cron();
  assert.equal(calls.app, 1);
  assert.equal(data.get('guest').tokens.server_token, 'token-race');

  const response = await new GenerationRunner({}, bound).fetch(new Request('https://worker.test/v1/chat/completions', {
    method: 'POST', body: JSON.stringify({ messages: [{ role: 'user', content: 'hi' }] }),
  }));
  assert.equal((await response.json()).choices[0].message.content, 'warm answer');
  // The console and model list show the warmed build, not the configured fallback.
  const listed = await (await worker.fetch(new Request('https://worker.test/v1/models?refresh=1'), bound)).json();
  assert.equal(listed.gemini_bl, 'boq_gemini-web-uiserver_race');
  assert.equal(listed.gemini_bl_source, 'cache');
  assert.equal(calls.app, 1);
});

test('a stream refused before its first token moves to the next location; later ones pass through', async t => {
  let refuse = true;
  const hints = [];
  t.mock.method(globalThis, 'fetch', async (input) => {
    if (kind(input) === 'app') return new Response(APP);
    return new Response(refuse ? REFUSED.replace('[1007]', '[1060,null]') : answer('one') + answer('one two'));
  });
  const bound = { ...env, PROCESS_SESSION: 'false', GEMINI_ORIGIN: 'https://move.test', GENERATION_LOCATION: ',wnam' };
  bound.GENERATION_RUNNER = { newUniqueId: () => 'id', get: (_id, options) => {
    hints.push(options?.locationHint ?? 'nearest');
    if (hints.length === 2) refuse = false;
    return new GenerationRunner({}, bound);
  } };
  const post = () => worker.fetch(new Request('https://worker.test/v1/chat/completions', {
    method: 'POST', body: JSON.stringify({ stream: true, messages: [{ role: 'user', content: 'hi' }] }),
  }), bound);
  const moved = await post();
  assert.equal(moved.status, 200);
  const text = await moved.text();
  assert.match(text, /"content":"one"[\s\S]*"content":" two"[\s\S]*\[DONE\]/);
  assert.deepEqual(hints, ['nearest', 'wnam']);
  // A healthy first location streams through the check unchanged.
  assert.match(await (await post()).text(), /"content":"one"[\s\S]*\[DONE\]/);
  assert.equal(hints.length, 3);
});

test('a region refusal on StreamGenerate leaves the turn to processSession', async t => {
  let sessions = 0, streams = 0;
  const response = []; response[4] = ['rc', ['session answer']];
  const item = Buffer.from(api.pbEncode([null, [1, null, null, null, null, null, [[1, null, null, [null, null, null, api.pbEncode(response)]]]]])).toString('base64');
  const chunk = (entries) => { const json = JSON.stringify(entries); return `${json.length}\n${json}`; };
  t.mock.method(globalThis, 'fetch', async (input, init = {}) => {
    if (kind(input) === 'app') return new Response(APP);
    if (kind(input) === 'stream') { streams++; return new Response(REFUSED.replace('[1007]', '[1060,null]')); }
    if (init.body === 'count=0') return new Response('[[0,["c","sid"]]]');
    if (init.body) return new Response('ok');
    return new Response(chunk([[1, [++sessions < 4 ? 'close' : item]]]));
  });
  const cfg = api.getConfig({ ...env, GEMINI_ORIGIN: 'https://region.test' });
  let text = '';
  for await (const delta of api.generateStream(cfg, 'hi', 1, 1, null, null, null, api.buildModelSelectHeader('a'.repeat(16), 1))) text += delta;
  assert.equal(text, 'session answer');
  assert.deepEqual([sessions, streams], [4, 1]);
});

test('a blocked egress is left after a few attempts while another location remains', async t => {
  let sessions = 0, streams = 0;
  t.mock.method(globalThis, 'fetch', async (input, init = {}) => {
    if (kind(input) === 'app') return new Response(APP);
    if (kind(input) === 'stream') { streams++; return new Response(null, { status: 302, headers: { location: 'https://www.google.com/sorry/index' } }); }
    if (init.body === 'count=0') return new Response('[[0,["c","sid"]]]');
    if (init.body) return new Response('ok');
    sessions++;
    return new Response('15\n[[1,["close"]]]');
  });
  const turn = async (extra) => {
    sessions = streams = 0;
    const cfg = { ...api.getConfig({ ...env, GEMINI_ORIGIN: 'https://blocked.test' }), ...extra };
    await assert.rejects(api.generateResult(cfg, 'hi', 1, 1, null, null, api.buildModelSelectHeader('a'.repeat(16), 1)));
    return [sessions, streams];
  };
  assert.deepEqual(await turn({ can_move: true }), [5, 1]);
  assert.deepEqual(await turn({}), [9, 1]);
});

test('a silent last attempt gives way to the next location but is waited for at the final one', async t => {
  let calls = 0;
  t.mock.method(globalThis, 'fetch', async (input, init = {}) => {
    if (kind(input) === 'app') return new Response(APP);
    calls++;
    return new Response(new ReadableStream({ start(c) {
      const timer = setTimeout(() => { c.enqueue(new TextEncoder().encode(answer('late'))); c.close(); }, 400);
      init.signal?.addEventListener('abort', () => { clearTimeout(timer); try { c.error(init.signal.reason); } catch {} });
    } }));
  });
  const cfg = api.getConfig({ ...env, PROCESS_SESSION: 'false', HEDGE_DELAY_MS: '40', RETRY_ATTEMPTS: '1', GEMINI_ORIGIN: 'https://late.test' });
  const started = Date.now();
  await assert.rejects(api.generateResult({ ...cfg, can_move: true }, 'hi', api.GUEST_MODE, 1), /no answer from this location/);
  assert.ok(Date.now() - started < 300);
  assert.equal(calls, 2);
  assert.equal((await api.generateResult(cfg, 'hi', api.GUEST_MODE, 1)).text, 'late');
});

test('a guest turn starts with two processSession attempts and keeps the one that answers first', async t => {
  let sessions = 0;
  const loser = {};
  const response = []; response[4] = ['rc', ['fast answer']];
  const item = Buffer.from(api.pbEncode([null, [1, null, null, null, null, null, [[1, null, null, [null, null, null, api.pbEncode(response)]]]]])).toString('base64');
  t.mock.method(globalThis, 'fetch', async (input, init = {}) => {
    if (kind(input) === 'app') return new Response(APP);
    if (init.body === 'count=0') return new Response('[[0,["c","sid"]]]');
    if (init.body) return new Response('ok');
    if (++sessions === 1) return silent(init, loser);
    const json = JSON.stringify([[1, [item]]]);
    return new Response(`${json.length}\n${json}`);
  });
  const turn = (extra) => api.generateResult({ ...api.getConfig({ ...env, GEMINI_ORIGIN: 'https://pair.test' }), ...extra }, 'hi', 1, 1, null, null,
    api.buildModelSelectHeader('a'.repeat(16), 1));
  const started = Date.now();
  assert.equal((await turn()).text, 'fast answer');
  assert.ok(Date.now() - started < 1000);
  assert.equal(sessions, 2);
  assert.equal(loser.dropped, true);
  // Racing off: one attempt at a time.
  await turn({ hedge_delay_ms: 0 });
  assert.equal(sessions, 3);
});

test('a guest turn whose first attempts all hang keeps adding attempts, and still takes a late answer', async t => {
  let calls = 0, lateAt = Infinity;
  t.mock.method(globalThis, 'fetch', async (input, init = {}) => {
    if (kind(input) === 'app') return new Response(APP);
    const call = ++calls;
    if (call === 5) return new Response(answer('fifth'));
    if (call > 1 || lateAt === Infinity) return silent(init, {});
    return new Response(new ReadableStream({ start(c) {
      setTimeout(() => { try { c.enqueue(new TextEncoder().encode(answer('late'))); c.close(); } catch {} }, lateAt);
    } }));
  });
  const cfg = () => api.getConfig({ ...env, PROCESS_SESSION: 'false', HEDGE_DELAY_MS: '20', GEMINI_ORIGIN: 'https://hang.test' });
  assert.equal(await drain(cfg()), 'fifth');
  assert.equal(calls, 5);
  calls = 0; lateAt = 130; // after the fourth attempt, before the fifth
  assert.equal(await drain(cfg()), 'late');
});
