import assert from "node:assert/strict";
import test from "node:test";

import "../worker.js";

const {
  applyStoredAuth,
  authCacheKey,
  buildModelCatalog,
  buildHeaders,
  cookieSummary,
  buildPayload,
  extractActualModel,
  extractGeminiBl,
  getConfig,
  getUrl,
  messagesToPrompt,
  parseAuthPayload,
  parseGoogleFunctionCalls,
  parseToolCalls,
  guestModelCatalog,
  defaultModelName,
  resolveModel,
  computeAccountCapacity,
  buildModelSelectHeader,
  routeStatus,
  toOpenAIStreamToolCallDeltas,
} = globalThis.__GEMINI_WORKER_TEST__;

function statusRow(primary, display, category, route) {
  const row = [];
  row[0] = primary;
  row[1] = display.replace(/^\d+(?:\.\d+)?\s+/, "");
  row[2] = `${display} description`;
  row[6] = [route];
  row[11] = display;
  row[12] = `${display} description`;
  row[17] = category;
  return row;
}

const statusPayload = new Array(16).fill(null);
statusPayload[15] = [
  statusRow("cf41b0e0dd7d53e5", "3.5 Flash-Lite", 6, "8c46e95b1a07cecc"),
  statusRow("fbb127bbb056c959", "3.7 Flash", 1, "56fdd199312815e2"),
  statusRow("9d8ca3786ebdfbea", "3.1 Pro", 3, "e6fa609c3fa255c0"),
];
const appHtml = [
  '[["cf41b0e0dd7d53e5","8c46e95b1a07cecc"]]',
  '[["56fdd199312815e2","fbb127bbb056c959"]]',
  '[["e6fa609c3fa255c0","9d8ca3786ebdfbea"]]',
].join("");
const models = buildModelCatalog(statusPayload, appHtml);

test("unknown client aliases keep the thinking suffix on guest auto routing", () => {
  const guest = guestModelCatalog();
  assert.equal(defaultModelName(guest), "gemini-auto");
  assert.equal(resolveModel("gemini-3.6-flash", "", guest).name, "gemini-auto");
  assert.equal(resolveModel("gemini-3.6-flash", "", guest).modeId, 4);
  assert.equal(resolveModel("gemini-3.6-flash", "", guest).thinkingLevel, 1);
  assert.equal(resolveModel("gemini-3.6-flash-thinking", "", guest).name, "gemini-auto-thinking");
  assert.equal(resolveModel("gemini-3.1-pro-thinking", "", guest).thinkingLevel, 2);
  assert.equal(resolveModel("gemini-3.1-pro-thinking", "", guest).modeId, 4);
  assert.equal(resolveModel("gemini-auto-thinking", "", guest).extra, null);
});

test("GetUserStatus exposes the returned models with a thinking variant each", () => {
  assert.deepEqual(Object.keys(models), [
    "gemini-3.5-flash-lite",
    "gemini-3.5-flash-lite-thinking",
    "gemini-3.7-flash",
    "gemini-3.7-flash-thinking",
    "gemini-3.1-pro",
    "gemini-3.1-pro-thinking",
  ]);
  assert.equal(resolveModel("missing-client-alias", "", models).name, "gemini-3.7-flash");
});

test("GetUserStatus preserves every rollout and prefers the newest default in a model category", () => {
  const older = statusRow("1111111111111111", "3.6 Flash", 1, "2222222222222222");
  const newer = statusRow("3333333333333333", "3.8 Flash", 1, "4444444444444444");
  const html = [
    appHtml,
    '[["1111111111111111","2222222222222222"]]',
    '[["3333333333333333","4444444444444444"]]',
  ].join("");
  const catalog = buildModelCatalog({ ...statusPayload, 15: [statusPayload[15][0], older, newer, statusPayload[15][2]] }, html);

  assert.equal(catalog["gemini-3.8-flash"].model, "3333333333333333");
  assert.equal(catalog["gemini-3.8-flash"].submodel, "4444444444444444");
  assert.equal(catalog["gemini-3.6-flash"].model, "1111111111111111");
  assert.equal(defaultModelName(catalog), "gemini-3.8-flash");
});

test("Argon and new protocol numbers are discovered without a fixed category or /app route pair", () => {
  const argon = statusRow("aaaaaaaaaaaaaaaa", "Argon", 9, "bbbbbbbbbbbbbbbb");
  const catalog = buildModelCatalog({ 15: [...statusPayload[15], argon] }, appHtml);
  assert.equal(Object.keys(catalog).length, 8);
  assert.equal(catalog["gemini-argon"].mode, 9);
  assert.equal(catalog["gemini-argon"].submodel, "");
  const selected = resolveModel("gemini-argon", "", catalog);
  assert.equal(selected.extra, null);
  assert.equal(JSON.parse(selected.header)[4], "aaaaaaaaaaaaaaaa");
  assert.equal(JSON.parse(selected.header).at(-1), 9);
  const inner = JSON.parse(JSON.parse(new URLSearchParams(buildPayload("PING", selected.modeId, selected.thinkingLevel, null, selected.extra)).get("f.req"))[1]);
  assert.equal(inner[79], 9);
  assert.equal(inner[64], null);
  assert.equal(catalog["gemini-argon-thinking"].thinking_level, 2);
  assert.equal(routeStatus(9, "3.8 Flash"), "unknown");
});

test("model discovery keeps multiple names in one category and tolerates a smaller catalog", () => {
  const argon = statusRow("aaaaaaaaaaaaaaaa", "Argon", 3, "bbbbbbbbbbbbbbbb");
  argon[17] = null;
  argon[9] = 7;
  const onlyArgon = buildModelCatalog({ 15: [null, [], argon] }, "");
  assert.equal(Object.keys(onlyArgon).length, 2);
  assert.equal(onlyArgon["gemini-argon"].mode, 7);
  argon[17] = 3;
  const together = buildModelCatalog({ 15: [...statusPayload[15], argon] }, appHtml);
  assert.ok(together["gemini-argon"]);
  assert.ok(together["gemini-3.1-pro"]);
  assert.throws(() => buildModelCatalog({ 15: [null, []] }, ""), /no models/);
});

test("model discovery deduplicates primary IDs without losing same-name models", () => {
  const a = statusRow("aaaaaaaaaaaaaaaa", "Argon", 7, "bbbbbbbbbbbbbbbb");
  const b = statusRow("cccccccccccccccc", "Argon", 7, "dddddddddddddddd");
  const catalog = buildModelCatalog({ 15: [a, a, b] }, "");
  assert.equal(Object.keys(catalog).length, 4);
  assert.equal(catalog["gemini-argon"].model, a[0]);
  assert.equal(catalog["gemini-argon-cccccccccccccccc"].model, b[0]);
});

test("standard and extended payloads use current route IDs and independent thinking levels", () => {
  for (const [base, route, category] of [
    ["gemini-3.5-flash-lite", "8c46e95b1a07cecc", 6],
    ["gemini-3.7-flash", "56fdd199312815e2", 1],
    ["gemini-3.1-pro", "e6fa609c3fa255c0", 3],
  ]) {
    for (const [name, level] of [[base, 1], [`${base}-thinking`, 2]]) {
      const rm = resolveModel(name, "", models);
      const outer = JSON.parse(new URLSearchParams(buildPayload("PING", rm.modeId, rm.thinkingLevel, null, rm.extra)).get("f.req"));
      const inner = JSON.parse(outer[1]);

      assert.match(inner[59], /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i);
      assert.deepEqual(inner[17], [[4]]);
      assert.equal(inner[31], null);
      assert.equal(inner[64], route);
      assert.equal(inner[75], category);
      assert.equal(inner[79], category);
      assert.equal(inner[80], level);
    }
  }
});

test("Pro model header uses the GetUserStatus primary ID and account capacity", () => {
  assert.deepEqual(computeAccountCapacity({ 16: [8, 0, 38], 17: [19] }), { capacity: 2, capacity_field: 12 });
  assert.equal(
    buildModelSelectHeader("e6fa609c3fa255c0", 3, 2, 12),
    `[1,null,null,null,"e6fa609c3fa255c0",null,null,0,[4,5,6,8],null,null,2,null,null,3]`,
  );

  const paidPayload = statusPayload.slice();
  paidPayload[16] = [8, 0, 38];
  paidPayload[17] = [19];
  const paid = buildModelCatalog(paidPayload, appHtml);
  const pro = resolveModel("gemini-3.1-pro", "", paid);
  assert.equal(pro.header, `[1,null,null,null,"9d8ca3786ebdfbea",null,null,0,[4,5,6,8],null,null,2,null,null,3]`);
  assert.equal(resolveModel("gemini-auto", "", guestModelCatalog()).header, "");
});

test("several DevTools cookie: lines merge, even with the line breaks dropped", () => {
  // Chrome splits HTTP/2 cookies into several "cookie:" header lines; pasting
  // only the first one (NID/OSID/COMPASS) lost every session cookie.
  const lines = "cookie: NID=n; __Secure-OSID=o\ncookie: SID=s; SAPISID=sapi; __Secure-1PSID=p";
  for (const raw of [lines, lines.replace("\n", "")]) {
    const parsed = parseAuthPayload(raw, true);
    assert.equal(parsed.cookie, "SID=s; SAPISID=sapi; NID=n; __Secure-1PSID=p; __Secure-OSID=o");
    assert.equal(parsed.sapisid, "sapi");
  }
});

test("raw Cookie and gemini-auth JSON preserve account metadata", async () => {
  const raw = "NID=534=value=with=equals; SAPISID=sapi/value; __Secure-1PSID=session; S=a=b";
  const parsed = parseAuthPayload(raw, true);
  assert.equal(parsed.cookie, "SAPISID=sapi/value; NID=534=value=with=equals; __Secure-1PSID=session");
  assert.equal(parsed.sapisid, "sapi/value");
  assert.equal(parsed.removed_cookie_count, 1);

  const baseCfg = getConfig({
    GEMINI_COOKIE: JSON.stringify({
      cookie: raw,
      sapisid: "sapi/value",
      auth_user: 2,
      xsrf_token: "xsrf-token",
      gemini_bl: "boq_assistant-bard-web-server_test",
    }),
    SAPISID: "must-be-ignored",
    GEMINI_AUTH_USER: "9",
    GEMINI_XSRF_TOKEN: "must-be-ignored",
  });
  assert.equal(baseCfg.cookie, "");
  assert.equal(baseCfg.sapisid, "");
  assert.equal(baseCfg.auth_user, null);
  assert.equal(baseCfg.xsrf_token, "");

  const cfg = applyStoredAuth(baseCfg, {
    cookie: raw,
    sapisid: "sapi/value",
    auth_user: 2,
    xsrf_token: "xsrf-token",
    gemini_bl: "boq_assistant-bard-web-server_test",
  });
  assert.equal(cfg.auth_user, "2");
  assert.equal(cfg.xsrf_token, "xsrf-token");
  assert.match(getUrl(cfg), /\/u\/2\/_\/BardChatUi/);
  const headers = await buildHeaders(cfg);
  assert.equal(headers["X-Goog-AuthUser"], "2");
  assert.equal(headers.Referer, "https://gemini.google.com/u/2/app");
});

test("Cookie import normalizes markdown-escaped browser paste", () => {
  const parsed = parseAuthPayload(
    "\\_\\_Secure-BUCKET=bucket; SEARCH\\_SAMESITE=same; SAPISID=sapi\\_value; SID=session; **Secure-3PAPISID=pap; \\_*Secure-3PSIDRTS=ts",
    true,
  );

  assert.equal(
    parsed.cookie,
    "SID=session; SAPISID=sapi_value; __Secure-BUCKET=bucket; __Secure-3PAPISID=pap; __Secure-3PSIDRTS=ts",
  );
  assert.equal(parsed.sapisid, "sapi_value");
});

test("Cookie validation rejects an incomplete login session", () => {
  assert.throws(() => parseAuthPayload("SAPISID=value", true), /工作階段 Cookie/);
  assert.throws(() => parseAuthPayload(
    "AEC=example; NID=example; __Secure-3PAPISID=example; SIDCC=example; __Secure-1PSIDCC=example; __Secure-3PSIDCC=example; __Secure-1PSIDTS=example; __Secure-3PSIDTS=example",
    true,
  ), /缺少登入工作階段 Cookie.*PSIDTS、PSIDCC 與 APISID 無法取代/);
  assert.throws(() => parseAuthPayload({
    cookie: "SAPISID=embedded; SID=session", sapisid: "different",
  }, true), /不一致/);
});

test("session Cookies without SAPISID import and authenticate without a hash header", async () => {
  for (const name of ["__Secure-1PSID", "__Secure-3PSID", "SID"]) {
    const parsed = parseAuthPayload(`${name}=firefox-session; __Secure-3PAPISID=optional-api`, true);
    assert.equal(parsed.sapisid, "");
    const cfg = applyStoredAuth(getConfig({}), parsed);
    const summary = cookieSummary(cfg);
    assert.equal(summary.structurally_valid, true);
    assert.equal(summary.sapisid_present, false);
    assert.equal(summary.session_cookie, name);
    assert.deepEqual(summary.issues, []);
    const headers = await buildHeaders(cfg);
    assert.match(headers.Cookie, new RegExp(`${name}=firefox-session`));
    assert.equal(headers.Authorization, undefined);
  }
  const json = parseAuthPayload({ cookies: [
    { name: "__Secure-1PSID", value: "firefox-json-session", domain: ".google.com", path: "/", secure: true },
  ] }, true);
  assert.equal(json.sapisid, "");
  assert.equal(json.cookie, "__Secure-1PSID=firefox-json-session");
});

test("page-token cache identity changes with the Cookie", async () => {
  const a = await authCacheKey(applyStoredAuth(getConfig({}), { cookie: "SAPISID=a; SID=session-a" }));
  const b = await authCacheKey(applyStoredAuth(getConfig({}), { cookie: "SAPISID=b; SID=session-b" }));
  assert.notEqual(a, b);
});

test("Gemini build is extracted from the app page", () => {
  assert.equal(
    extractGeminiBl('<script>"cfb2h":"boq_assistant-bard-web-server_20260806.01_p0"</script>'),
    "boq_assistant-bard-web-server_20260806.01_p0",
  );
});

test("cfb2h accepts the current Gemini UI build and takes priority over legacy bundle labels", () => {
  const build = "boq_gemini-web-uiserver_20261013.29_p0";
  const html = `<script>const legacy = "boq_assistant-bard-web-server_20260804.05_p0";</script><script>{"cfb2h": "${build}"}</script>`;
  assert.equal(extractGeminiBl(html), build);
  assert.equal(globalThis.__GEMINI_WORKER_TEST__.extractPageTokens(html).bl, build);
  assert.equal(extractGeminiBl('{"cfb2h":"future_gemini-server_20261016.01_p0"}'), "future_gemini-server_20261016.01_p0");
  assert.equal(extractGeminiBl('{"cfb2h":"boq_gemini-web-uiserver_20261013\\u002e29_p0"}'), build);
});

test("build fallback recognizes the new prefix without cfb2h and rejects empty or unsafe labels", () => {
  assert.equal(extractGeminiBl('"boq_gemini-web-uiserver_20261013.29_p0" "boq_assistant-bard-web-server_20260804.05_p0"'), "boq_gemini-web-uiserver_20261013.29_p0");
  assert.equal(extractGeminiBl('{"cfb2h":""}'), "");
  assert.equal(extractGeminiBl('{"cfb2h":"unexpected value with spaces"}'), "");
  assert.equal(extractGeminiBl("no build here"), "");
});

test("actual upstream model and fallback routing are extracted from StreamGenerate", () => {
  const inner = new Array(43).fill(null);
  inner[42] = "3.5 Flash-Lite";
  const raw = JSON.stringify([["wrb.fr", "rpc", JSON.stringify(inner)]]);

  assert.equal(extractActualModel(raw), "3.5 Flash-Lite");
  assert.equal(routeStatus(6, "3.5 Flash-Lite", "3.5 Flash-Lite"), "matched");
  assert.equal(routeStatus(3, "3.5 Flash-Lite", "3.1 Pro"), "fallback");
  assert.equal(routeStatus(3, "Gemini 3.1 Pro", "3.1 Pro"), "matched");
  assert.equal(routeStatus(4, "3.5 Flash-Lite"), "auto");
});

test("Gemini 4 element-named models are discovered and route-checked by label", () => {
  // Row shape observed from otAQ7b on 2026-11-26 (build 20261125.05).
  const row = (id, short, name, tagline, category) => {
    const r = [];
    Object.assign(r, { 0: id, 1: short, 2: name, 10: short, 11: tagline, 12: name, 17: category, 19: name });
    return r;
  };
  const status = new Array(16).fill(null);
  status[15] = [
    row("8c46e95b1a07cecc", "Auto", "Adapts to your needs", "Auto", 6),
    row("56fdd199312815e2", "4 Hydrogen", "4 Hydrogen", "Everyday help", 1),
    row("e6fa609c3fa255c0", "Neon", "4 Neon", "Deeper analysis", 3),
    row("95a4c0abcba24364", "Carbon", "4 Carbon", "Code & complex work", 8),
  ];
  status[15][0][12] = "Adapts to your needs";
  status[15][0][19] = "Auto";
  const catalog = buildModelCatalog(status, "");
  assert.deepEqual(Object.keys(catalog).filter((k) => !k.endsWith("-thinking")),
    ["gemini-auto", "gemini-4-hydrogen", "gemini-4-neon", "gemini-4-carbon"]);
  assert.equal(defaultModelName(catalog), "gemini-4-hydrogen");
  assert.equal(catalog["gemini-4-neon"].desc, "4 Neon · Deeper analysis");
  assert.equal(catalog["gemini-auto"].desc, "Auto · Adapts to your needs");

  const inner = new Array(43).fill(null);
  inner[42] = "4 Hydrogen";
  assert.equal(extractActualModel(JSON.stringify([["wrb.fr", "rpc", JSON.stringify(inner)]])), "4 Hydrogen");
  const label = (name) => resolveModel(name, "", catalog).label;
  assert.equal(routeStatus(1, "4 Hydrogen", label("gemini-4-hydrogen-thinking")), "matched");
  assert.equal(routeStatus(3, "4 Hydrogen", label("gemini-4-neon")), "fallback");
  assert.equal(routeStatus(6, "4 Hydrogen", label("gemini-auto")), "auto");
});

const tools = [
  {
    type: "function",
    function: {
      name: "write_file",
      description: "Write content to a local file.",
      parameters: {
        type: "object",
        properties: {
          path: { type: "string" },
          content: { type: "string" },
          overwrite: { type: "boolean" },
        },
        required: ["path", "content"],
      },
    },
  },
];

test("OpenAI tool prompt uses DSML and explains local tool execution", () => {
  const [prompt] = messagesToPrompt([{ role: "user", content: "Update README.md" }], tools, "auto");

  assert.match(prompt, /<\|DSML\|tool_calls>/);
  assert.match(prompt, /CDATA/);
  assert.match(prompt, /local environment/i);
  assert.match(prompt, /write_file/);
});

test("DSML tool calls are parsed into OpenAI tool_calls with typed arguments", () => {
  const [clean, toolCalls] = parseToolCalls(
    [
      "Preparing the edit.",
      '<|DSML|tool_calls>',
      '  <|DSML|invoke name="write_file">',
      '    <|DSML|parameter name="path"><![CDATA[README.md]]></|DSML|parameter>',
      '    <|DSML|parameter name="content"><![CDATA[# Title\\n<keep>]]></|DSML|parameter>',
      '    <|DSML|parameter name="overwrite">true</|DSML|parameter>',
      '  </|DSML|invoke>',
      '</|DSML|tool_calls>',
    ].join("\n"),
    tools,
  );

  assert.equal(clean, "Preparing the edit.");
  assert.equal(toolCalls.length, 1);
  assert.equal(toolCalls[0].type, "function");
  assert.equal(toolCalls[0].function.name, "write_file");
  assert.deepEqual(JSON.parse(toolCalls[0].function.arguments), {
    path: "README.md",
    content: "# Title\\n<keep>",
    overwrite: true,
  });
});

test("legacy tool_call code fences still parse", () => {
  const [clean, toolCalls] = parseToolCalls(
    [
      "```tool_call",
      '{"name":"write_file","arguments":{"path":"README.md","content":"ok"}}',
      "```",
    ].join("\n"),
    tools,
  );

  assert.equal(clean, "");
  assert.equal(toolCalls.length, 1);
  assert.equal(toolCalls[0].function.name, "write_file");
});

test("streaming tool_calls include OpenAI-compatible indexes", () => {
  const deltas = toOpenAIStreamToolCallDeltas([
    {
      id: "call_1",
      type: "function",
      function: { name: "write_file", arguments: "{\"path\":\"README.md\",\"content\":\"ok\"}" },
    },
  ]);

  assert.equal(deltas[0].index, 0);
  assert.equal(deltas[0].id, "call_1");
  assert.equal(deltas[0].type, "function");
});

test("Google function calling parser accepts DSML tool calls", () => {
  const [clean, calls] = parseGoogleFunctionCalls(
    [
      '<|DSML|tool_calls>',
      '  <|DSML|invoke name="write_file">',
      '    <|DSML|parameter name="path"><![CDATA[README.md]]></|DSML|parameter>',
      '    <|DSML|parameter name="content"><![CDATA[ok]]></|DSML|parameter>',
      '  </|DSML|invoke>',
      '</|DSML|tool_calls>',
    ].join("\n"),
    tools,
  );

  assert.equal(clean, "");
  assert.deepEqual(calls, [{ name: "write_file", args: { path: "README.md", content: "ok" } }]);
});
