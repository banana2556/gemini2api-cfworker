import assert from 'node:assert/strict';
import test from 'node:test';
import worker from '../worker.js';

const api = globalThis.__GEMINI_WORKER_TEST__;
const SESSION = 'https://geminiweb-pa.clients6.google.com/v1/processSession';

// Backchannel item as observed 2026-11-26: 2{1:seq 7{1{1:final 4{4:response}}}}.
function sessionItem(seq, text, final, encoding = 'base64') {
  const response = [];
  response[1] = ['c_session', 'r_session'];
  response[4] = ['rc_session', [text]];
  response[42] = '4 Hydrogen';
  const turn = [final ? 1 : 0, null, null, [null, null, null, api.pbEncode(response)]];
  return Buffer.from(api.pbEncode([null, [seq, null, null, null, null, null, [turn]]])).toString(encoding);
}

function chunk(entries) {
  const json = JSON.stringify(entries);
  return `${json.length}\n${json}`;
}

function streamGenerateRaw(text) {
  const inner = new Array(43).fill(null);
  inner[4] = [['rc_stream', [text]]];
  inner[42] = '4 Hydrogen';
  return `)]}'\n\n${JSON.stringify([['wrb.fr', null, JSON.stringify(inner)]])}\n`;
}

function upstream({ handshakeStatus = 200, replies = ['Hello from session'] } = {}) {
  const calls = { handshake: [], send: [], stream: 0, close: 0, streamGenerate: 0 };
  const fetch = async (input, init = {}) => {
    const url = String(typeof input === 'string' ? input : input.url);
    if (url.startsWith(SESSION)) {
      const body = String(init.body || '');
      if (body === 'count=0') {
        calls.handshake.push(decodeURIComponent(new URL(url).searchParams.get('$httpHeaders')));
        return new Response('51\n[[0,["c","sid-1","",8,15,30000]]]\n', { status: handshakeStatus, headers: { 'X-HTTP-Session-Id': 'gs-1' } });
      }
      if (body.startsWith('count=2')) {
        calls.send.push(new URLSearchParams(body));
        return new Response('8\n[0,0,7]\n');
      }
      if (body.startsWith('count=1')) { calls.close += 1; return new Response('8\n[1,6,7]\n'); }
      const reply = replies[Math.min(calls.stream, replies.length - 1)];
      calls.stream += 1;
      assert.match(url, /gsessionid=gs-1/);
      assert.match(url, /SID=sid-1/);
      // A WebChannel "close" ends the session without any text.
      if (reply === 'CLOSE') return new Response(chunk([[1, ['noop']]]) + chunk([[2, ['close']]]));
      // Production (Cloudflare NRT) sent items atob() rejects: base64url
      // without padding, plus items that are not base64 at all.
      return new Response(chunk([[1, ['noop']]]) + chunk([[2, [sessionItem(1, reply.slice(0, 5), false)]]])
        + chunk([[3, ['not*base64']]]) + chunk([[4, [sessionItem(2, reply, true, 'base64url')]]]));
    }
    if (url.includes('StreamGenerate')) {
      calls.streamGenerate += 1;
      return new Response(streamGenerateRaw('Hello from StreamGenerate'));
    }
    if (url.includes('rpcids=otAQ7b')) {
      const row = []; row[0] = 'cf41b0e0dd7d53e5'; row[11] = 'Auto'; row[17] = 6;
      const payload = new Array(16).fill(null); payload[15] = [row];
      return new Response(JSON.stringify([['wrb.fr', 'otAQ7b', JSON.stringify(payload)]]));
    }
    return new Response('<script>WIZ_global_data={"cfb2h":"boq_gemini-web-uiserver_test","d2zJAe":"AIza-test","PI9WOb":"server-token"}</script>');
  };
  return { calls, fetch };
}

const guestConfig = () => api.getConfig({ UPSTREAM_SOCKET: 'false', LOG_REQUESTS: 'false', RETRY_ATTEMPTS: '1' });

test('guest generation uses processSession with the page tokens and guest Auto model', async () => {
  const originalFetch = globalThis.fetch;
  const mock = upstream();
  globalThis.fetch = mock.fetch;
  api.__setConnect(null);
  try {
    const result = await api.generateResult(guestConfig(), 'hi there', api.GUEST_MODE, 1, null, null, '');
    assert.equal(result.text, 'Hello from session');
    assert.equal(result.actualModel, '4 Hydrogen');
    assert.equal(mock.calls.streamGenerate, 0);
    assert.equal(mock.calls.close, 1);
    const headers = mock.calls.handshake[0];
    assert.match(headers, /X-Goog-Api-Key:AIza-test\r\n/);
    assert.match(headers, /X-Server-Token:server-token\r\n/);
    assert.doesNotMatch(headers, /Authorization/);
    const modelHeader = Buffer.from(/x-goog-ext-525001261-bin:([^\r]+)/.exec(headers)[1], 'base64').toString('latin1');
    assert.match(modelHeader, /cf41b0e0dd7d53e5/);
    const message = Buffer.from(mock.calls.send[0].get('req1___data__'), 'base64').toString('utf8');
    assert.match(message, /hi there/);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('with STREAM_GENERATE_FALLBACK off a failed processSession is an error, not a StreamGenerate call', async () => {
  const originalFetch = globalThis.fetch;
  const mock = upstream({ handshakeStatus: 503 });
  globalThis.fetch = mock.fetch;
  api.__setConnect(null);
  try {
    const cfg = api.getConfig({ UPSTREAM_SOCKET: 'false', LOG_REQUESTS: 'false', RETRY_ATTEMPTS: '3', STREAM_GENERATE_FALLBACK: 'false' });
    await assert.rejects(api.generateResult(cfg, 'hi', api.GUEST_MODE, 1, null, null, ''), /handshake returned 503/);
    await assert.rejects(async () => {
      for await (const _ of api.generateStream(cfg, 'hi', api.GUEST_MODE, 1, null, null, null, '')) { /* drain */ }
    }, /handshake returned 503/);
    assert.equal(mock.calls.streamGenerate, 0);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('processSession drops the StreamGenerate route pair, as the web client does', async () => {
  const originalFetch = globalThis.fetch;
  const mock = upstream();
  globalThis.fetch = mock.fetch;
  api.__setConnect(null);
  try {
    const header = api.buildModelSelectHeader('e6fa609c3fa255c0', 3, 2, 12);
    await api.generateResult(guestConfig(), 'hi', 3, 1, { 64: 'route-pair-id', 75: 3 }, null, header);
    const request = Buffer.from(mock.calls.send[0].get('req0___data__'), 'base64').toString('latin1');
    assert.match(request, /e6fa609c3fa255c0/);
    assert.doesNotMatch(request, /route-pair-id/);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('a failed processSession handshake falls back to StreamGenerate without a retry', async () => {
  const originalFetch = globalThis.fetch;
  const mock = upstream({ handshakeStatus: 503 });
  globalThis.fetch = mock.fetch;
  api.__setConnect(null);
  try {
    const result = await api.generateResult(guestConfig(), 'hi', api.GUEST_MODE, 1, null, null, '');
    assert.equal(result.text, 'Hello from StreamGenerate');
    assert.equal(mock.calls.streamGenerate, 1);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('a canned failure retries processSession once, then falls back to StreamGenerate', async () => {
  const originalFetch = globalThis.fetch;
  api.__setConnect(null);
  try {
    const once = upstream({ replies: ['Sorry, something went wrong. Please try your request again.', 'Hello from session'] });
    globalThis.fetch = once.fetch;
    const retried = await api.generateResult({ ...guestConfig(), hedge_delay_ms: 0 }, 'hi', api.GUEST_MODE, 1, null, null, '');
    assert.equal(retried.text, 'Hello from session');
    assert.equal(once.calls.stream, 2);
    assert.equal(once.calls.streamGenerate, 0);

    const twice = upstream({ replies: ['I seem to be encountering an error. Can you try again?'] });
    globalThis.fetch = twice.fetch;
    const chunks = [];
    for await (const delta of api.generateStream({ ...guestConfig(), hedge_delay_ms: 0 }, 'hi', api.GUEST_MODE, 1, null, null, null, '')) chunks.push(delta);
    assert.equal(chunks.join(''), 'Hello from StreamGenerate');
    assert.equal(twice.calls.stream, 2);
    assert.equal(twice.calls.streamGenerate, 1);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('an empty upstream answer is an error in every API format, never response text', async () => {
  const originalFetch = globalThis.fetch;
  api.__setConnect(null);
  globalThis.fetch = async (input) => {
    const url = String(typeof input === 'string' ? input : input.url);
    if (url.includes('StreamGenerate')) {
      const inner = new Array(43).fill(null);
      inner[1] = ['c_empty', 'r_empty'];
      return new Response(`)]}'\n\n${JSON.stringify([['wrb.fr', null, JSON.stringify(inner)]])}\n`);
    }
    return new Response('{"cfb2h":"boq_gemini-web-uiserver_test"}');
  };
  const env = { UPSTREAM_SOCKET: 'false', LOG_REQUESTS: 'false', RETRY_ATTEMPTS: '1', PROCESS_SESSION: 'false' };
  const post = (path, body) => worker.fetch(new Request(`https://worker.example${path}`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  }), env);
  const messages = [{ role: 'user', content: 'hi' }];
  const contents = [{ role: 'user', parts: [{ text: 'hi' }] }];
  try {
    const chat = await post('/v1/chat/completions', { model: 'gemini-auto', messages });
    assert.equal(chat.status, 502);
    assert.match((await chat.json()).error.message, /empty response/);

    const chatStream = await (await post('/v1/chat/completions', { model: 'gemini-auto', messages, stream: true })).text();
    assert.match(chatStream, /^data: \{"error":\{"message":"upstream Gemini returned an empty response"/m);
    assert.doesNotMatch(chatStream, /"content"|\[DONE\]/);

    const google = await post('/v1beta/models/gemini-auto:generateContent', { contents });
    assert.equal(google.status, 502);
    assert.equal((await google.json()).error.status, 'UNAVAILABLE');

    const googleStream = await (await post('/v1beta/models/gemini-auto:streamGenerateContent', { contents })).text();
    assert.match(googleStream, /"error":\{"code":502/);
    assert.doesNotMatch(googleStream, /STOP/);

    for (const body of [chatStream, googleStream]) assert.doesNotMatch(body, /⚠️|unable to generate/);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('a server close retries processSession at once instead of waiting for the text timeout', async () => {
  const originalFetch = globalThis.fetch;
  const mock = upstream({ replies: ['CLOSE', 'Hello from session'] });
  globalThis.fetch = mock.fetch;
  api.__setConnect(null);
  try {
    const started = Date.now();
    const result = await api.generateResult(guestConfig(), 'hi', api.GUEST_MODE, 1, null, null, '');
    assert.equal(result.text, 'Hello from session');
    assert.equal(mock.calls.stream, 2);
    assert.equal(mock.calls.streamGenerate, 0);
    assert.ok(Date.now() - started < 5000);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('a Gemini region refusal (1060) fails fast with a clear error instead of retrying', async () => {
  const originalFetch = globalThis.fetch;
  api.__setConnect(null);
  let streamGenerate = 0;
  globalThis.fetch = async (input) => {
    const url = String(typeof input === 'string' ? input : input.url);
    if (url.includes('StreamGenerate')) {
      streamGenerate += 1;
      const error = [9, null, [['type.googleapis.com/assistant.boq.bard.application.BardErrorInfo', [1060, null, "Gemini isn't available in your region yet. (1060)"]]]];
      return new Response(`)]}'\n\n${JSON.stringify([['wrb.fr', null, null, null, null, error]])}\n`);
    }
    return new Response('{"cfb2h":"boq_gemini-web-uiserver_test"}');
  };
  try {
    const response = await worker.fetch(new Request('https://worker.example/v1/chat/completions', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: 'gemini-auto', messages: [{ role: 'user', content: 'hi' }] }),
    }), { UPSTREAM_SOCKET: 'false', LOG_REQUESTS: 'false', RETRY_ATTEMPTS: '3', PROCESS_SESSION: 'false' });
    assert.equal(response.status, 502);
    assert.match((await response.json()).error.message, /BardErrorInfo 1060.*GENERATION_LOCATION/);
    assert.equal(streamGenerate, 1);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('processSession is skipped for uploads, the image tool and when disabled', () => {
  const cfg = guestConfig();
  assert.equal(api.processSessionEligible(cfg, null, null), true);
  assert.equal(api.processSessionEligible(cfg, ['/contrib_service/x'], null), false);
  assert.equal(api.processSessionEligible(cfg, null, { 49: 14 }), false);
  assert.equal(api.processSessionEligible({ ...cfg, process_session: false }, null, null), false);
});

test('an answer whose backchannel breaks off resumes after the last item, without loss or repeats', async (t) => {
  const mock = upstream();
  const aids = [];
  let broken = 0;
  t.mock.method(globalThis, 'fetch', async (input, init) => {
    const url = String(input?.url || input);
    if (!url.includes('RID=rpc')) return mock.fetch(input, init);
    const aid = Number(new URL(url).searchParams.get('AID'));
    aids.push(aid);
    if (broken === 'forever' && aids.length > 1) throw new Error('connection lost');
    // The server may resend the last item; the end of the answer follows it.
    if (aid) return new Response(chunk([[2, [sessionItem(1, 'Hello', false)]]]) + chunk([[3, [sessionItem(2, 'Hello again', true)]]]));
    return new Response(chunk([[1, ['noop']]]) + chunk([[2, [sessionItem(1, 'Hello', false)]]]) + '999\n[[3,');
  });
  const run = async () => {
    const deltas = [];
    for await (const delta of api.generateStream(guestConfig(), 'hi', 1, 1, null, null, null, api.buildModelSelectHeader('a'.repeat(16), 1))) deltas.push(delta);
    return deltas;
  };
  assert.deepEqual(await run(), ['Hello', ' again']);
  assert.deepEqual(aids, [0, 2]);

  // An answer that cannot be resumed is an error, never a short success.
  aids.length = 0; broken = 'forever';
  await assert.rejects(run(), /ended before the answer was complete/);
  assert.deepEqual(aids, [0, 2, 2, 2]);
});
