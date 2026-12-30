/**
 * gemini-web2api — Cloudflare Worker(单文件)
 *
 * 把 Google Gemini 网页版的 StreamGenerate 协议转换成 OpenAI 兼容的 API。
 * 这是 Python 版 `gemini_web2api` 包的 JS 移植,改写为 Cloudflare Workers /
 * Web Fetch 运行时(不依赖 Node,不依赖标准库)。
 *
 * 接口:
 *   OpenAI:      GET  /v1/models
 *                POST /v1/chat/completions
 *                POST /v1/responses                       (Codex CLI)
 *   Google CLI:  GET  /v1beta/models
 *                POST /v1beta/models/{model}:generateContent
 *                POST /v1beta/models/{model}:streamGenerateContent
 *
 * 部署:匿名模式可直接粘贴这个单文件；需要登入态时执行 `wrangler deploy`，
 * 让仓库内 wrangler.toml 建立 COOKIE_STORE Durable Object 与排程。
 *
 * 配置:编辑本文件顶部的 CONFIG 对象。每个键也都可以用同名的 Worker
 * 环境变量 / secret 覆盖(API_KEYS 建议用 secret,避免提交进仓库):
 *   API_KEYS             逗号分隔的列表或 JSON 数组;面板与 API 共用;使用 Cookie 时必须设置
 *   GEMINI_BL            Gemini 网页版构建号(会随时间变化)
 *   GEMINI_ORIGIN        上游源站;部署被 Google 429 限流时,指向干净 IP 的反向代理
 *   UPSTREAM_SOCKET      true/false;true=上游优先用裸 socket(绕开 fetch 的 429)
 *   PROCESS_SESSION      true/false;true=文字生成先走 processSession,失败回退 StreamGenerate
 *   STREAM_GENERATE_FALLBACK true/false;false=processSession 失败时直接报错,不回退 StreamGenerate
 *   HEDGE_DELAY_MS       匿名模式:开始时同时发两次,这么久还没出字再用另一条上游路径补发一次,先出字者胜;0=关闭
 *   GENERATION_LOCATION  生成用 Durable Object 的 locationHint(如 wnam);出口地区被 Gemini 拒绝(1060)时设定
 *   DEFAULT_MODEL        默认模型名
 *   RETRY_ATTEMPTS / RETRY_DELAY_SEC / REQUEST_TIMEOUT_SEC   整数
 *   LOG_REQUESTS         true/false
 *   ENABLE_DEBUG         true/false;false=关闭 /debug 端点(避免泄露内部配置)
 *
 * 限制:图片/多模态输入需要登录态 —— 从面板匯入 Cookie 后,图片会经 Scotty
 * 上传到 Gemini 再绑进会话;未设置 cookie 时图片会被忽略(匿名带图会被后端以
 * 1100 拒绝),并在 prompt 里加一句提示。动态发现的 Pro 路由也需要对应账号权限,
 * 否则上游会回退到其他模型。
 */

const VERSION = "1.15.1";

// ════════════════════════════════════════════════════════════════════════════
//  CONFIG —— 改这些值,然后直接部署本文件。
//  若设置了同名的 Worker 环境变量 / secret,会覆盖这里的值;不设则用此处的值。
// ════════════════════════════════════════════════════════════════════════════
const CONFIG = {
  // 调用方必须携带的密钥(Authorization: Bearer <key> 或 x-api-key: <key>)。
  // 空数组 = 仅匿名 Gemini 模式不鉴权；配置 Cookie 后必须设置。
  // 面板登入与 Cookie 管理使用同一组 API_KEYS。
  API_KEYS: [],

  // Gemini 网页版构建号。如果返回开始变空,去 gemini.google.com 页面源码里
  // 找 cfb2h 的值(例如 "boq_gemini-web-uiserver_...")。
  GEMINI_BL: "boq_assistant-bard-web-server_20260811.23_p0",

  // 上游源站。默认直连 gemini.google.com。若部署在 Cloudflare/无服务器平台
  // 被 Google 以 429 限流(出口 IP 被拦),把它指向一个跑在“干净 IP”上的反向
  // 代理(转发到 gemini.google.com 并保留 Host/Origin),即可绕开。例:
  //   GEMINI_ORIGIN = "https://your-relay.example.com"
  GEMINI_ORIGIN: "https://gemini.google.com",

  // 上游请求是否优先用裸 socket(cloudflare:sockets)绕开 fetch 的 429 限流。
  // true=优先 socket,不可用/失败再回退 fetch;false=只用 fetch。
  UPSTREAM_SOCKET: true,
  PROCESS_SESSION: true,
  STREAM_GENERATE_FALLBACK: true,
  HEDGE_DELAY_MS: 2500,

  // 留空时自动选择 GetUserStatus 当前回传的 Flash 标准模型。
  DEFAULT_MODEL: "",
  RETRY_ATTEMPTS: 3,
  RETRY_DELAY_SEC: 2,
  REQUEST_TIMEOUT_SEC: 180,
  LOG_REQUESTS: true,
  ENABLE_DEBUG: true,
};

// ─── 动态模型目录 ─────────────────────────────────────────────────────────
// MODE_CATEGORY 是 Gemini 协议枚举，不是模型清单：1=Flash、3=Pro、4=Guest auto、6=Flash-Lite。
// 有 Cookie 时，实际版本、显示名称和主/子模型 ID 来自当前帐号的 GetUserStatus 与 /app。
// 无 Cookie 时不探测具体家族，改走 guest 自动路由（mode 4）。
const MODEL_CATEGORY_ORDER = [6, 1, 3];
const GUEST_MODE = 4;
const MODEL_STATUS_RPC = "otAQ7b";
const ACTIVITY_RPC = "ESY5D";
const ACTIVITY_PAYLOAD = '[[["bard_activity_enabled"]]]';
const MODEL_CATALOG_TTL_SEC = 10 * 60;
const MODEL_CATALOG_CACHE_VERSION = "5";
const IMAGE_API_MODEL = "gemini-nano-banana-pro";
const IMAGE_TOOL_MODE = 14;
// Gemini Web LQaXg module, observed 2026-10-15: gvd maps companion option
// IDs to the image tool's f0c.aspect_ratio string (not the video enum).
const IMAGE_ASPECT_RATIOS = Object.freeze({ "1:1": 61, "9:16": 59, "3:4": 60, "4:3": 62, "16:9": 63 });
const MAX_INLINE_IMAGE_BYTES = 10 * 1024 * 1024;
const MAX_IMAGE_API_BYTES = 20 * 1024 * 1024;
const UNAUTHENTICATED_STATUS = 1016;
let _modelCatalogMemory = { key: "", models: null, expiresAt: 0, build: null };

function modelAlias(displayName) {
  const slug = String(displayName || "")
    .toLowerCase()
    .replace(/^gemini\s+/, "")
    .replace(/[^a-z0-9.]+/g, "-")
    .replace(/^[.-]+|[.-]+$/g, "");
  return slug ? `gemini-${slug}` : "";
}

function modelVersion(displayName) {
  const match = /\b(\d+(?:\.\d+)+)\b/.exec(String(displayName || ""));
  return match ? match[1].split(".").map(Number) : [];
}

function compareModelVersions(a, b) {
  const left = modelVersion(a);
  const right = modelVersion(b);
  for (let i = 0; i < Math.max(left.length, right.length); i++) {
    const diff = (left[i] || 0) - (right[i] || 0);
    if (diff) return diff;
  }
  return 0;
}

function modelDisplayName(row) {
  return [row?.[11], row?.[19], row?.[1], row?.[10]]
    .map((value) => String(value || "").trim())
    .filter(Boolean)
    .sort((a, b) => compareModelVersions(b, a) || (Number(/\d/.test(b)) - Number(/\d/.test(a))))[0] || "";
}

function extractRpcResults(raw, rpcId) {
  const wanted = String(rpcId);
  const parts = [];
  const seen = new Set();
  const visit = (value) => {
    if (!Array.isArray(value)) return;
    if (value[0] === "wrb.fr" && String(value[1] || "") === wanted) {
      const key = JSON.stringify(value);
      if (!seen.has(key)) { seen.add(key); parts.push(value); }
    }
    for (const child of value) visit(child);
  };
  const tryParse = (text) => {
    try { visit(JSON.parse(text)); } catch (_) {}
  };
  const source = String(raw || "").trim();
  if (source) tryParse(source);
  // batchexecute may prefix each JSON frame with )]}', a byte count, or blank lines.
  for (const line of source.split(/\r?\n/)) {
    const candidate = line.trim();
    if (!candidate || candidate === ")]}'" || /^\d+$/.test(candidate)) continue;
    if (candidate.startsWith("[")) tryParse(candidate);
  }
  return parts.map((part) => {
    const rejectCode = Array.isArray(part[5]) ? Number(part[5][0]) : null;
    let payload = null;
    let payloadError = null;
    if (typeof part[2] === "string" && part[2]) {
      try { payload = JSON.parse(part[2]); } catch (e) { payloadError = e; }
    }
    return { part, payload, payloadError, rejectCode };
  });
}

function extractRpcPayload(raw, rpcId) {
  const result = extractRpcResults(raw, rpcId)[0];
  if (!result) throw new Error(`${rpcId} response payload not found`);
  if (result.rejectCode === 7) throw new Error(`${rpcId} rejected: unauthenticated`);
  if (result.payloadError || result.payload == null) throw new Error(`${rpcId} response payload invalid`);
  return result.payload;
}

function extractRouteVariant(html, primaryId, candidates, routeGroups = null) {
  const allowed = new Set((candidates || []).filter((id) => id !== primaryId && /^[a-f0-9]{16}$/i.test(id)));
  let best = null;
  const groups = routeGroups || (String(html || "").match(/\[\[[\s\S]{0,2048}?\]\]/g) || [])
    .map((group) => group.match(/[a-f0-9]{16}/gi) || []);
  for (const ids of groups) {
    const primaryIndex = ids.indexOf(primaryId);
    if (primaryIndex < 0) continue;
    for (let i = 0; i < ids.length; i++) {
      if (!allowed.has(ids[i])) continue;
      const score = Math.abs(i - primaryIndex) * 2 + (i > primaryIndex ? 1 : 0);
      if (!best || score < best.score) best = { id: ids[i], score };
    }
  }
  return best ? best.id : "";
}

function computeAccountCapacity(statusPayload) {
  const tier = Array.isArray(statusPayload?.[16]) ? statusPayload[16] : [];
  const caps = Array.isArray(statusPayload?.[17]) ? statusPayload[17] : [];
  if (tier.includes(21)) return { capacity: 1, capacity_field: 13 };
  if (tier.includes(22)) return { capacity: 2, capacity_field: 13 };
  if (caps.includes(115)) return { capacity: 4, capacity_field: 12 };
  if (tier.includes(16) || caps.includes(106)) return { capacity: 3, capacity_field: 12 };
  if (tier.includes(8) || caps.includes(19)) return { capacity: 2, capacity_field: 12 };
  return { capacity: 1, capacity_field: 12 };
}

function buildModelSelectHeader(modelId, mode, capacity = 1, capacityField = 12) {
  if (!modelId) return "";
  const tail = capacityField === 13 ? `null,${capacity}` : String(Number(capacity) || 1);
  return `[1,null,null,null,"${modelId}",null,null,0,[4,5,6,8],null,null,${tail},null,null,${Number.isInteger(mode) ? mode : 1}]`;
}

function modelNumber(row) {
  return Number.isInteger(row?.[17]) ? row[17] : Number.isInteger(row?.[9]) ? row[9] : 1;
}

function validModelRow(row) {
  return Array.isArray(row) && typeof row[0] === "string" && !!row[0].trim();
}

function buildModelCatalog(statusPayload, appHtml) {
  const rows = statusPayload && Array.isArray(statusPayload[15]) ? statusPayload[15] : [];
  const { capacity, capacity_field } = computeAccountCapacity(statusPayload);
  const models = {};
  const seen = new Set();
  const routeGroups = (String(appHtml || "").match(/\[\[[\s\S]{0,2048}?\]\]/g) || [])
    .map((group) => group.match(/[a-f0-9]{16}/gi) || []);
  const order = (row) => {
    const index = MODEL_CATEGORY_ORDER.indexOf(modelNumber(row));
    return index < 0 ? MODEL_CATEGORY_ORDER.length : index;
  };
  const candidates = rows.map((row, index) => ({ row, index }))
    .filter(({ row }) => validModelRow(row))
    .sort((a, b) => order(a.row) - order(b.row)
      || compareModelVersions(modelDisplayName(b.row), modelDisplayName(a.row)) || a.index - b.index);
  for (const { row } of candidates) {
    const primaryId = row[0].trim();
    if (seen.has(primaryId)) continue;
    seen.add(primaryId);
    const category = modelNumber(row);
    const displayName = modelDisplayName(row) || primaryId;
    let id = modelAlias(displayName) || `gemini-${primaryId}`;
    if (models[id] || models[`${id}-thinking`]) id += `-${primaryId}`;
    // A model's selection header is sufficient when /app has no route pair,
    // as in Gemini-API. New names and protocol numbers need no allowlist.
    const submodel = extractRouteVariant(appHtml, primaryId, Array.isArray(row[6]) ? row[6] : [], routeGroups);
    // Gemini 4 rows repeat the name in 2/12 and keep the tagline in 11.
    const description = [row[12], row[2], row[11]].map((v) => String(v || "").trim())
      .find((v) => v && v !== displayName) || displayName;
    models[id] = {
      mode: category,
      thinking_level: 1,
      model: primaryId,
      submodel,
      capacity,
      capacity_field,
      label: displayName,
      desc: `${displayName} · ${description}`,
    };
    models[`${id}-thinking`] = {
      mode: category,
      thinking_level: 2,
      model: primaryId,
      submodel,
      capacity,
      capacity_field,
      label: displayName,
      desc: `${displayName} · Extended thinking`,
    };
  }
  if (!Object.keys(models).length) throw new Error("GetUserStatus returned no models");
  return models;
}

function isModelCatalog(models) {
  return !!models && typeof models === "object" && !Array.isArray(models)
    && Object.keys(models).length > 0
    && Object.values(models).every((model) => model && typeof model.model === "string" && model.model
      && Number.isInteger(model.mode) && [1, 2].includes(model.thinking_level));
}

function guestModelCatalog() {
  return {
    "gemini-auto": {
      mode: GUEST_MODE,
      thinking_level: 1,
      model: "",
      submodel: "",
      desc: "Gemini · Guest auto routing",
    },
    "gemini-auto-thinking": {
      mode: GUEST_MODE,
      thinking_level: 2,
      model: "",
      submodel: "",
      desc: "Gemini · Guest auto routing · Extended thinking",
    },
  };
}

function defaultModelName(models, preferred = "", thinkingLevel = null) {
  if (preferred && models[preferred] && (thinkingLevel == null || models[preferred].thinking_level === thinkingLevel)) {
    return preferred;
  }
  const level = thinkingLevel == null ? 1 : thinkingLevel;
  return Object.keys(models).find((name) => models[name].mode === 1 && models[name].thinking_level === level)
    || Object.keys(models).find((name) => models[name].thinking_level === level)
    || Object.keys(models)[0]
    || "";
}

function modelNameForCategory(models, category, thinkingLevel = 1) {
  return Object.keys(models).find((name) => models[name].mode === category && models[name].thinking_level === thinkingLevel) || "";
}

/**
 * 把模型名解析成路由参数。
 * 未知名称会回退到 `def` 而不是报错(客户端可能传任意 id)。
 * 返回 { name, modeId, thinkingLevel, extra },或 { error }。
 */
function resolveModel(modelName, def, models) {
  if (modelName === IMAGE_API_MODEL) return { error: "gemini-nano-banana-pro is an image-only model; use POST /v1/images/generations" };
  let cfg = models[modelName];
  if (!cfg) {
    const level = /thinking|deep.?think/i.test(String(modelName || "")) ? 2 : 1;
    const preferred = models[def] && models[def].thinking_level === level ? def : "";
    modelName = defaultModelName(models, preferred, level);
    cfg = models[modelName];
  }
  if (!cfg) return { error: "Gemini model catalog is empty" };
  return {
    name: modelName,
    modeId: cfg.mode,
    thinkingLevel: cfg.thinking_level,
    label: cfg.label || "",
    extra: cfg.submodel ? { 64: cfg.submodel, 75: cfg.mode } : null,
    header: buildModelSelectHeader(cfg.model, cfg.mode, cfg.capacity, cfg.capacity_field),
  };
}

// ─── 配置 ──────────────────────────────────────────────────────────────────
function parseBool(v, def) {
  if (v === undefined || v === null || v === "") return def;
  return /^(1|true|yes|on)$/i.test(String(v));
}

function parseIntDefault(v, def) {
  const n = parseInt(v, 10);
  return Number.isFinite(n) ? n : def;
}

function parseApiKeys(v) {
  if (!v) return [];
  if (Array.isArray(v)) return v.map(String).filter(Boolean);
  v = String(v).trim();
  if (v.startsWith("[")) {
    try {
      const arr = JSON.parse(v);
      if (Array.isArray(arr)) return arr.map(String);
    } catch (_) { /* 继续往下走 */ }
  }
  return v.split(",").map((s) => s.trim()).filter(Boolean);
}

// 当 env[key] 设置了非空值时返回它,否则返回内嵌的默认值。
function envOr(env, key, fallback) {
  const v = env[key];
  return v !== undefined && v !== null && v !== "" ? v : fallback;
}

const SESSION_COOKIE_NAMES = ["__Secure-1PSID", "__Secure-3PSID", "SID"];
const MAX_COOKIE_BYTES = 64 * 1024;
const COOKIE_JAR_VERSION = 1;
const DEFAULT_COOKIE_DOMAIN = ".google.com";
const DEFAULT_COOKIE_PATH = "/";
const ROTATION_COOLDOWN_MS = 60 * 1000;
const ROTATION_INTERVAL_MS = 10 * 60 * 1000;
const ROTATION_JITTER_MS = 15 * 1000;
const ROTATION_LIFETIME_FRACTION = 0.95;
const ACTIVITY_MIN_INTERVAL_MS = 60 * 1000;
const ACTIVITY_MAX_INTERVAL_MS = 120 * 1000;
const MAINTENANCE_LOCK_MS = 5 * 60 * 1000;
const FORWARDED_COOKIE_NAMES = [
  "SID", "HSID", "SSID", "APISID", "SAPISID", "LSID", "OSID", "SIDCC",
  "AEC", "NID", "COMPASS", "GOOGLE_ABUSE_EXEMPTION", "__Secure-BUCKET", "__Secure-STRP", "__Secure-ENID",
  "__Secure-1PAPISID", "__Secure-1PSID", "__Secure-1PSIDTS", "__Secure-1PSIDRTS", "__Secure-1PSIDCC",
  "__Secure-3PAPISID", "__Secure-3PSID", "__Secure-3PSIDTS", "__Secure-3PSIDRTS", "__Secure-3PSIDCC",
  "__Secure-OSID", "__Host-1PLSID", "__Host-3PLSID",
];
const FORWARDED_COOKIE_SET = new Set(FORWARDED_COOKIE_NAMES);

function normalizePastedCookieText(cookie) {
  return String(cookie || "")
    .replace(/\\([_*])/g, "$1")
    .replace(/[\u200B-\u200D\uFEFF]/g, "");
}

function normalizeCookieName(name) {
  const clean = normalizePastedCookieText(name).trim();
  return /^[_*]+Secure-/.test(clean) ? clean.replace(/^[_*]+Secure-/, "__Secure-") : clean;
}

function parseCookiePairs(cookie) {
  const pairs = new Map();
  for (const part of String(cookie || "").split(";")) {
    const i = part.indexOf("=");
    if (i <= 0) continue;
    const name = normalizeCookieName(part.slice(0, i));
    const value = part.slice(i + 1).trim();
    if (name && value) pairs.set(name, value);
  }
  return pairs;
}

function serializeCookiePairs(pairs) {
  return FORWARDED_COOKIE_NAMES
    .filter((name) => pairs.has(name))
    .map((name) => `${name}=${pairs.get(name)}`)
    .join("; ");
}

function normalizeCookieExpiry(value) {
  if (value === null || value === undefined || value === "") return null;
  if (typeof value === "number" || /^\d+(?:\.\d+)?$/.test(String(value))) {
    const numeric = Number(value);
    if (!Number.isFinite(numeric) || numeric <= 0) return null;
    return Math.floor(numeric > 1e12 ? numeric / 1000 : numeric);
  }
  const parsed = Date.parse(String(value));
  return Number.isFinite(parsed) ? Math.floor(parsed / 1000) : null;
}

function normalizeCookieDomain(domain, fallbackHost = "google.com") {
  let value = String(domain || "").trim().toLowerCase();
  if (!value) value = `.${String(fallbackHost || "google.com").replace(/^\./, "")}`;
  return value;
}

function isGoogleCookieDomain(domain) {
  const value = String(domain || "").replace(/^\./, "").toLowerCase();
  return value === "google.com" || value.endsWith(".google.com");
}

function defaultCookiePath(url) {
  let pathname = "/";
  try { pathname = new URL(url).pathname || "/"; } catch (_) {}
  if (!pathname.startsWith("/") || pathname === "/") return "/";
  const end = pathname.lastIndexOf("/");
  return end <= 0 ? "/" : pathname.slice(0, end);
}

function importedCookieJar(cookie) {
  return [...parseCookiePairs(cookie)]
    .filter(([name]) => FORWARDED_COOKIE_SET.has(name))
    .map(([name, value]) => ({
      name,
      value,
      domain: DEFAULT_COOKIE_DOMAIN,
      path: DEFAULT_COOKIE_PATH,
      expires: null,
      secure: true,
      http_only: false,
      same_site: null,
      host_only: false,
      updated_at: 0,
    }));
}

// Cookie Sync exports appear in three common shapes: a raw Cookie header, an
// array of {name, value, ...} records, or a flat {name: value} object. Keep
// the parser permissive at the edge, then run every form through the same
// domain/path/expiry validation below.
function cookieObjectEntries(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  return Object.entries(value)
    .filter(([name, item]) => typeof name === "string" && typeof item === "string")
    .map(([name, item]) => ({ name, value: item }));
}

function extractCookieInput(payload) {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    return { cookieList: null, rawCookie: "" };
  }

  const candidates = [payload.cookie_jar, payload.cookies, payload.cookie];
  for (const candidate of candidates) {
    if (Array.isArray(candidate)) return { cookieList: candidate, rawCookie: "" };
    const entries = cookieObjectEntries(candidate);
    if (entries) return { cookieList: entries, rawCookie: "" };
  }

  // A flat object such as {SAPISID: "...", "__Secure-1PSID": "..."} is
  // accepted by the reference client. Only treat it as a cookie map when at
  // least one approved cookie name is present, so auth metadata remains safe.
  const flatNames = Object.keys(payload)
    .filter((name) => FORWARDED_COOKIE_SET.has(normalizeCookieName(name)));
  if (flatNames.length) {
    return {
      cookieList: flatNames.map((name) => ({ name, value: payload[name] })),
      rawCookie: "",
    };
  }

  return { cookieList: null, rawCookie: String(payload.cookie ?? "") };
}

function normalizeCookieJar(cookieJar, fallbackCookie = "", nowMs = Date.now()) {
  const source = Array.isArray(cookieJar) && cookieJar.length
    ? cookieJar
    : importedCookieJar(fallbackCookie);
  const normalized = new Map();
  const nowSeconds = Math.floor(nowMs / 1000);

  for (const raw of source) {
    if (!raw || typeof raw !== "object") continue;
    const name = normalizeCookieName(raw.name);
    const value = String(raw.value ?? "").trim();
    const domain = normalizeCookieDomain(raw.domain, "google.com");
    const path = String(raw.path || DEFAULT_COOKIE_PATH).startsWith("/")
      ? String(raw.path || DEFAULT_COOKIE_PATH)
      : DEFAULT_COOKIE_PATH;
    const expires = normalizeCookieExpiry(raw.expires ?? raw.expirationDate ?? raw.expiration);
    if (!name || !value || !FORWARDED_COOKIE_SET.has(name) || !isGoogleCookieDomain(domain)) continue;
    if (expires !== null && expires <= nowSeconds) continue;
    const hostOnly = raw.host_only === true || (raw.hostOnly === true);
    const key = `${name}\n${domain}\n${path}`;
    normalized.set(key, {
      name,
      value,
      domain,
      path,
      expires,
      secure: raw.secure !== false,
      http_only: raw.http_only === true || raw.httpOnly === true,
      same_site: raw.same_site || raw.sameSite || null,
      host_only: hostOnly,
      updated_at: Number(raw.updated_at || raw.updatedAt) || 0,
    });
  }
  return [...normalized.values()];
}

function cookieDomainMatches(hostname, cookie) {
  const host = String(hostname || "").toLowerCase();
  const domain = String(cookie.domain || "").replace(/^\./, "").toLowerCase();
  if (!host || !domain) return false;
  return cookie.host_only ? host === domain : (host === domain || host.endsWith(`.${domain}`));
}

function cookiePathMatches(requestPath, cookiePath) {
  const request = requestPath || "/";
  const path = cookiePath || "/";
  if (request === path) return true;
  if (!request.startsWith(path)) return false;
  return path.endsWith("/") || request.charAt(path.length) === "/";
}

function cookieHeaderForUrl(cookieJar, url, names = null, nowMs = Date.now()) {
  let target;
  try { target = new URL(url); } catch (_) { return ""; }
  const nowSeconds = Math.floor(nowMs / 1000);
  const allowedNames = names ? new Set(names) : null;
  const matches = normalizeCookieJar(cookieJar, "", nowMs)
    .filter((cookie) => (!allowedNames || allowedNames.has(cookie.name)))
    .filter((cookie) => cookie.expires === null || cookie.expires > nowSeconds)
    .filter((cookie) => !cookie.secure || target.protocol === "https:")
    .filter((cookie) => cookieDomainMatches(target.hostname, cookie))
    .filter((cookie) => cookiePathMatches(target.pathname || "/", cookie.path))
    .sort((a, b) => {
      const exactA = a.host_only && a.domain.replace(/^\./, "") === target.hostname ? 1 : 0;
      const exactB = b.host_only && b.domain.replace(/^\./, "") === target.hostname ? 1 : 0;
      return exactB - exactA || b.path.length - a.path.length || b.updated_at - a.updated_at;
    });

  if (names) {
    const byName = new Map();
    for (const cookie of matches) if (!byName.has(cookie.name)) byName.set(cookie.name, cookie);
    return names.filter((name) => byName.has(name)).map((name) => {
      const cookie = byName.get(name);
      return `${cookie.name}=${cookie.value}`;
    }).join("; ");
  }
  return matches.map((cookie) => `${cookie.name}=${cookie.value}`).join("; ");
}

function serializeCookieJar(cookieJar, nowMs = Date.now()) {
  const jar = normalizeCookieJar(cookieJar, "", nowMs);
  const best = new Map();
  for (const cookie of jar) {
    const previous = best.get(cookie.name);
    if (!previous || cookie.updated_at > previous.updated_at
      || (cookie.updated_at === previous.updated_at && cookie.domain === DEFAULT_COOKIE_DOMAIN && previous.domain !== DEFAULT_COOKIE_DOMAIN)
      || (cookie.updated_at === previous.updated_at && cookie.path === "/" && previous.path !== "/")) {
      best.set(cookie.name, cookie);
    }
  }
  return FORWARDED_COOKIE_NAMES
    .filter((name) => best.has(name))
    .map((name) => `${name}=${best.get(name).value}`)
    .join("; ");
}

function parseSetCookie(line, responseUrl, nowMs = Date.now()) {
  const parts = String(line || "").split(";");
  const first = parts.shift() || "";
  const separator = first.indexOf("=");
  if (separator <= 0) return null;
  const name = normalizeCookieName(first.slice(0, separator));
  const value = first.slice(separator + 1).trim();
  if (!name || !FORWARDED_COOKIE_SET.has(name)) return { ignored: true };

  let target;
  try { target = new URL(responseUrl); } catch (_) { return { ignored: true }; }
  let domain = target.hostname.toLowerCase();
  let hostOnly = true;
  let path = defaultCookiePath(target.href);
  let expires = null;
  let maxAge = null;
  let secure = false;
  let httpOnly = false;
  let sameSite = null;

  for (const attribute of parts) {
    const i = attribute.indexOf("=");
    const key = (i < 0 ? attribute : attribute.slice(0, i)).trim().toLowerCase();
    const attrValue = i < 0 ? "" : attribute.slice(i + 1).trim();
    if (key === "domain" && attrValue) {
      domain = normalizeCookieDomain(attrValue, target.hostname);
      hostOnly = false;
    } else if (key === "path" && attrValue.startsWith("/")) {
      path = attrValue;
    } else if (key === "max-age") {
      const parsed = Number(attrValue);
      if (Number.isFinite(parsed)) maxAge = parsed;
    } else if (key === "expires") {
      expires = normalizeCookieExpiry(attrValue);
    } else if (key === "secure") {
      secure = true;
    } else if (key === "httponly") {
      httpOnly = true;
    } else if (key === "samesite") {
      sameSite = attrValue || null;
    }
  }

  const bareDomain = domain.replace(/^\./, "");
  const targetHost = target.hostname.toLowerCase();
  if (!isGoogleCookieDomain(domain)
    || !(targetHost === bareDomain || targetHost.endsWith(`.${bareDomain}`))) {
    return { ignored: true };
  }
  if (maxAge !== null) expires = Math.floor(nowMs / 1000 + maxAge);
  const remove = !value || (maxAge !== null && maxAge <= 0)
    || (expires !== null && expires <= Math.floor(nowMs / 1000));
  return {
    ignored: false,
    remove,
    cookie: { name, value, domain, path, expires, secure, http_only: httpOnly, same_site: sameSite, host_only: hostOnly, updated_at: nowMs },
  };
}

function mergeCookieJar(cookieJar, setCookieValues, responseUrl = "https://accounts.google.com/RotateCookies", nowMs = Date.now()) {
  const jar = normalizeCookieJar(cookieJar, "", nowMs);
  const changed = new Set();
  const valueChanged = new Set();
  const renewed = new Set();
  let ignoredCookieCount = 0;

  for (const line of setCookieValues || []) {
    const parsed = parseSetCookie(line, responseUrl, nowMs);
    if (!parsed || parsed.ignored) {
      ignoredCookieCount += 1;
      continue;
    }
    const next = parsed.cookie;
    const index = jar.findIndex((cookie) => cookie.name === next.name
      && cookie.domain === next.domain && cookie.path === next.path);
    if (parsed.remove) {
      if (index >= 0) {
        jar.splice(index, 1);
        changed.add(next.name);
        valueChanged.add(next.name);
      }
      continue;
    }

    if (index < 0) {
      jar.push(next);
      changed.add(next.name);
      valueChanged.add(next.name);
      continue;
    }
    const previous = jar[index];
    const same = previous.value === next.value
      && previous.expires === next.expires
      && previous.secure === next.secure
      && previous.http_only === next.http_only
      && previous.same_site === next.same_site
      && previous.host_only === next.host_only;
    if (same) continue;
    jar[index] = next;
    changed.add(next.name);
    if (previous.value !== next.value) valueChanged.add(next.name);
    else if (next.expires !== null && (previous.expires === null || next.expires > previous.expires)) renewed.add(next.name);
  }

  const normalized = normalizeCookieJar(jar, "", nowMs);
  return {
    cookie_jar: normalized,
    cookie: serializeCookieJar(normalized, nowMs),
    changed_cookie_names: [...changed],
    value_changed_cookie_names: [...valueChanged],
    renewed_cookie_names: [...renewed],
    ignored_cookie_count: ignoredCookieCount,
  };
}

function getSetCookieValues(headers) {
  if (!headers) return [];
  let values = [];
  // Cloudflare's Headers implementation exposes repeated Set-Cookie values
  // through getAll() on some compatibility dates, while standard runtimes
  // expose getSetCookie(). Read both before falling back to a combined header.
  if (typeof headers.getAll === "function") {
    try { values = headers.getAll("set-cookie") || []; } catch (_) {}
  }
  if (!Array.isArray(values)) values = [values];
  if (typeof headers.getSetCookie === "function") {
    if (!values.length) values = headers.getSetCookie() || [];
  }
  if (!Array.isArray(values)) values = [values];
  if (!values.length) {
    const combined = headers.get && headers.get("set-cookie");
    if (combined) values = [combined];
  }
  return values.flatMap((value) =>
    String(value).split(/,(?=\s*[!#$%&'*+\-.^_`|~0-9A-Za-z]+=)/).map((part) => part.trim()).filter(Boolean)
  );
}

function mergeRotatedCookies(cookie, setCookieValues, responseUrl, cookieJar = null, nowMs = Date.now()) {
  return mergeCookieJar(
    normalizeCookieJar(cookieJar, cookie, nowMs),
    setCookieValues,
    responseUrl || ROTATE_COOKIES_URL,
    nowMs,
  );
}

function parseAuthPayload(input, strict = false) {
  let payload = input;
  if (typeof payload === "string") {
    const raw = payload.trim();
    if (raw.startsWith("{") || raw.startsWith("[")) {
      try { payload = JSON.parse(raw); } catch (_) { payload = { cookie: raw }; }
    } else {
      payload = { cookie: raw };
    }
  }
  if (Array.isArray(payload)) payload = { cookies: payload };
  if (!payload || typeof payload !== "object") payload = {};

  const cookieInput = extractCookieInput(payload);
  const cookieList = cookieInput.cookieList;
  const rawCookie = cookieInput.rawCookie
    // DevTools lists HTTP/2 cookies as several "cookie:" lines, and a
    // single-line input drops the breaks between them; split on each label.
    .replace(/cookie[\t ]*:[\t ]*/gi, "; ")
    .replace(/[\r\n]+[\t ]*/g, " ")
    .replace(/\\([_*])/g, "$1")
    .replace(/[\u200B-\u200D\uFEFF]/g, "")
    .trim()
    .replace(/^[;\s]+/, "");
  const cookieJar = normalizeCookieJar(cookieList, rawCookie);
  const cookie = serializeCookieJar(cookieJar) || serializeCookiePairs(parseCookiePairs(rawCookie));
  const pairs = parseCookiePairs(cookie);
  const forwarded = FORWARDED_COOKIE_NAMES.filter((name) => pairs.has(name));
  const suppliedCount = cookieList ? cookieList.length : parseCookiePairs(rawCookie).size;
  const removedCookieCount = Math.max(0, suppliedCount - cookieJar.length);
  const embeddedSapisid = pairs.get("SAPISID") || "";
  const explicitSapisid = String(payload.sapisid ?? "").trim();
  // SAPISIDHASH is optional: some browser exports authenticate with session
  // Cookies alone. Do not substitute PSIDTS/PSIDCC for a login session.
  const sapisid = explicitSapisid || embeddedSapisid;
  const authUserRaw = payload.auth_user ?? payload.authUser ?? "";
  const authUser = authUserRaw === null || authUserRaw === "" ? null : String(authUserRaw).trim();
  const xsrfToken = String(payload.xsrf_token ?? payload.xsrfToken ?? "").trim();
  const geminiBl = String(payload.gemini_bl ?? payload.geminiBl ?? "").trim();

  if (strict) {
    if (!cookie) throw new Error("Cookie 不可為空");
    if (new TextEncoder().encode(rawCookie || JSON.stringify(cookieList)).length > MAX_COOKIE_BYTES) throw new Error("Cookie 超過 64 KiB 上限");
    if (explicitSapisid && embeddedSapisid && !timingSafeEqual(explicitSapisid, embeddedSapisid)) {
      throw new Error("JSON 內的 sapisid 與 Cookie 中的 SAPISID 不一致");
    }
    if (!SESSION_COOKIE_NAMES.some((name) => pairs.has(name))) {
      throw new Error("缺少登入工作階段 Cookie（__Secure-1PSID、__Secure-3PSID 或 SID）；PSIDTS、PSIDCC 與 APISID 無法取代，請複製完整 Cookie");
    }
    if (authUser !== null && !/^\d+$/.test(authUser)) throw new Error("auth_user 必須是非負整數");
  }

  return {
    cookie,
    cookie_jar: cookieJar,
    cookie_jar_version: COOKIE_JAR_VERSION,
    sapisid,
    auth_user: authUser,
    xsrf_token: xsrfToken,
    gemini_bl: geminiBl,
    removed_cookie_count: removedCookieCount,
  };
}

function cookieSummary(cfg) {
  const jar = normalizeCookieJar(cfg.cookie_jar, cfg.cookie);
  const pairs = parseCookiePairs(serializeCookieJar(jar) || cfg.cookie);
  const sessionCookie = SESSION_COOKIE_NAMES.find((name) => pairs.has(name)) || null;
  const psidtsNames = ["__Secure-1PSIDTS", "__Secure-3PSIDTS"]
    .filter((name) => pairs.has(name));
  const lifetimeCookie = rotationLifetimeCookie(cfg);
  const rotationPlan = cookieRotationPlan(cfg);
  const sessionExpiresAt = lifetimeCookie ? new Date(lifetimeCookie.expires * 1000).toISOString() : null;
  const remainingSeconds = lifetimeCookie ? Math.max(0, lifetimeCookie.expires - Math.floor(Date.now() / 1000)) : null;
  const issues = [];
  if (cfg.cookie && !sessionCookie) issues.push("missing_session_cookie");
  return {
    configured: !!cfg.cookie,
    source: cfg.cookie_source || "none",
    updated_at: cfg.cookie_updated_at || null,
    refreshed_at: cfg.cookie_refreshed_at || null,
    verified_at: cfg.cookie_verified_at || cfg.cookie_refreshed_at || null,
    rotated_at: cfg.cookie_rotated_at || null,
    refresh_checked_at: cfg.cookie_refresh_checked_at || null,
    refresh_status: cfg.cookie_refresh_status || null,
    refresh_error: cfg.cookie_refresh_error || null,
    session_expires_at: sessionExpiresAt,
    session_remaining_seconds: remainingSeconds,
    expiry_known: !!sessionExpiresAt,
    jar_version: cfg.cookie_jar_version || COOKIE_JAR_VERSION,
    last_rotation_attempt_at: cfg.last_rotation_attempt_at || null,
    next_rotation_at: rotationPlan.next_rotation_at,
    rotation_policy: rotationPlan.policy,
    rotation_expiry_cookie: lifetimeCookie?.name || null,
    rotation_status: cfg.rotation_status || null,
    rotation_http_status: cfg.rotation_http_status ?? null,
    rotation_transport: cfg.rotation_transport || null,
    rotation_error: cfg.rotation_error || null,
    last_activity_at: cfg.last_activity_at || null,
    last_activity_attempt_at: cfg.last_activity_attempt_at || null,
    next_activity_at: cfg.next_activity_at || null,
    activity_status: cfg.activity_status || null,
    activity_error: cfg.activity_error || null,
    maintenance_lock_until: cfg.maintenance_lock_until || null,
    maintenance_kind: cfg.maintenance_kind || null,
    byte_length: cfg.cookie ? new TextEncoder().encode(cfg.cookie).length : 0,
    cookie_count: new Set(jar.map((cookie) => cookie.name)).size,
    removed_cookie_count: cfg.removed_cookie_count || 0,
    sapisid_present: !!cfg.sapisid,
    session_cookie: sessionCookie,
    psidts_present: psidtsNames.length > 0,
    psidts_cookie_names: psidtsNames,
    xsrf_token_present: !!cfg.xsrf_token,
    auth_user: cfg.auth_user,
    structurally_valid: !!cfg.cookie && !issues.length,
    issues,
  };
}

function getConfig(env) {
  env = env || {};
  const envGeminiBl = env.GEMINI_BL !== undefined && env.GEMINI_BL !== null && env.GEMINI_BL !== ""
    ? env.GEMINI_BL
    : null;
  return {
    gemini_bl: envGeminiBl || CONFIG.GEMINI_BL,
    gemini_bl_source: "configured",
    gemini_bl_checked_at: null,
    gemini_origin: String(envOr(env, "GEMINI_ORIGIN", CONFIG.GEMINI_ORIGIN)).replace(/\/$/, ""),
    upstream_socket: parseBool(envOr(env, "UPSTREAM_SOCKET", CONFIG.UPSTREAM_SOCKET), true),
    process_session: parseBool(envOr(env, "PROCESS_SESSION", CONFIG.PROCESS_SESSION), true),
    stream_generate_fallback: parseBool(envOr(env, "STREAM_GENERATE_FALLBACK", CONFIG.STREAM_GENERATE_FALLBACK), true),
    hedge_delay_ms: parseIntDefault(envOr(env, "HEDGE_DELAY_MS", CONFIG.HEDGE_DELAY_MS), CONFIG.HEDGE_DELAY_MS),
    generation_location: String(envOr(env, "GENERATION_LOCATION", "") || "").trim(),
    default_model: envOr(env, "DEFAULT_MODEL", CONFIG.DEFAULT_MODEL),
    retry_attempts: parseIntDefault(envOr(env, "RETRY_ATTEMPTS", CONFIG.RETRY_ATTEMPTS), 3),
    retry_delay_sec: parseIntDefault(envOr(env, "RETRY_DELAY_SEC", CONFIG.RETRY_DELAY_SEC), 2),
    request_timeout_sec: parseIntDefault(envOr(env, "REQUEST_TIMEOUT_SEC", CONFIG.REQUEST_TIMEOUT_SEC), 180),
    log_requests: parseBool(envOr(env, "LOG_REQUESTS", CONFIG.LOG_REQUESTS), true),
    enable_debug: parseBool(envOr(env, "ENABLE_DEBUG", CONFIG.ENABLE_DEBUG), true),
    api_keys: parseApiKeys(envOr(env, "API_KEYS", CONFIG.API_KEYS)),
    cookie: "",
    cookie_jar: [],
    cookie_jar_version: COOKIE_JAR_VERSION,
    sapisid: "",
    auth_user: null,
    xsrf_token: "",
    gemini_session_id: "",
    gemini_language: "en",
    cookie_source: "none",
    cookie_updated_at: null,
    cookie_refreshed_at: null,
    cookie_verified_at: null,
    cookie_rotated_at: null,
    cookie_refresh_checked_at: null,
    cookie_refresh_status: null,
    cookie_refresh_error: null,
    last_rotation_attempt_at: null,
    next_rotation_at: null,
    rotation_status: null,
    rotation_http_status: null,
    rotation_transport: null,
    rotation_error: null,
    last_activity_at: null,
    last_activity_attempt_at: null,
    next_activity_at: null,
    activity_status: null,
    activity_error: null,
    maintenance_lock_until: null,
    maintenance_kind: null,
    session_key: null,
    removed_cookie_count: 0,
  };
}

function applyStoredAuth(cfg, record) {
  if (!record || !record.cookie) return cfg;
  const auth = parseAuthPayload(record);
  const cookieJar = normalizeCookieJar(record.cookie_jar || auth.cookie_jar, auth.cookie);
  const cookie = cookieHeaderForUrl(cookieJar, "https://gemini.google.com/app") || auth.cookie;
  return {
    ...cfg,
    cookie,
    cookie_jar: cookieJar,
    cookie_jar_version: record.cookie_jar_version || COOKIE_JAR_VERSION,
    sapisid: auth.sapisid,
    auth_user: auth.auth_user,
    xsrf_token: auth.xsrf_token,
    gemini_session_id: record.gemini_session_id || "",
    gemini_language: record.gemini_language || "en",
    gemini_bl: auth.gemini_bl || cfg.gemini_bl,
    gemini_bl_source: auth.gemini_bl ? "stored" : cfg.gemini_bl_source,
    gemini_bl_checked_at: auth.gemini_bl
      ? record.gemini_bl_checked_at || record.verified_at || record.refreshed_at || null
      : cfg.gemini_bl_checked_at,
    cookie_source: "durable_object",
    cookie_updated_at: record.updated_at || null,
    cookie_refreshed_at: record.refreshed_at || null,
    cookie_verified_at: record.verified_at || record.refreshed_at || null,
    cookie_rotated_at: record.rotated_at || null,
    cookie_refresh_checked_at: record.refresh_checked_at || null,
    cookie_refresh_status: record.refresh_status || null,
    cookie_refresh_error: record.refresh_error || null,
    last_rotation_attempt_at: record.last_rotation_attempt_at || null,
    next_rotation_at: cookieRotationPlan(record).next_rotation_at,
    rotation_status: record.rotation_status || null,
    rotation_http_status: record.rotation_http_status ?? null,
    rotation_transport: record.rotation_transport || null,
    rotation_error: record.rotation_error || null,
    last_activity_at: record.last_activity_at || null,
    last_activity_attempt_at: record.last_activity_attempt_at || null,
    next_activity_at: record.next_activity_at || null,
    activity_status: record.activity_status || null,
    activity_error: record.activity_error || null,
    maintenance_lock_until: record.maintenance_lock_until || null,
    maintenance_kind: record.maintenance_kind || null,
    session_key: record.session_key || null,
    removed_cookie_count: record.removed_cookie_count || auth.removed_cookie_count || 0,
  };
}

function storedAuthRecord(cfg, overrides = {}) {
  const cookieJar = normalizeCookieJar(overrides.cookie_jar || cfg.cookie_jar, overrides.cookie || cfg.cookie);
  const cookie = serializeCookieJar(cookieJar) || overrides.cookie || cfg.cookie;
  const record = {
    sapisid: cfg.sapisid,
    auth_user: cfg.auth_user,
    xsrf_token: cfg.xsrf_token,
    gemini_session_id: cfg.gemini_session_id || "",
    gemini_language: cfg.gemini_language || "en",
    gemini_bl: cfg.gemini_bl,
    gemini_bl_checked_at: cfg.gemini_bl_checked_at || null,
    removed_cookie_count: cfg.removed_cookie_count || 0,
    updated_at: cfg.cookie_updated_at || null,
    refreshed_at: cfg.cookie_refreshed_at || null,
    verified_at: cfg.cookie_verified_at || cfg.cookie_refreshed_at || null,
    rotated_at: cfg.cookie_rotated_at || null,
    refresh_checked_at: cfg.cookie_refresh_checked_at || null,
    refresh_status: cfg.cookie_refresh_status || null,
    refresh_error: cfg.cookie_refresh_error || null,
    last_rotation_attempt_at: cfg.last_rotation_attempt_at || null,
    next_rotation_at: cfg.next_rotation_at || null,
    rotation_status: cfg.rotation_status || null,
    rotation_http_status: cfg.rotation_http_status ?? null,
    rotation_transport: cfg.rotation_transport || null,
    rotation_error: cfg.rotation_error || null,
    last_activity_at: cfg.last_activity_at || null,
    last_activity_attempt_at: cfg.last_activity_attempt_at || null,
    next_activity_at: cfg.next_activity_at || null,
    activity_status: cfg.activity_status || null,
    activity_error: cfg.activity_error || null,
    maintenance_lock_until: null,
    maintenance_kind: null,
    session_key: cfg.session_key || null,
    ...overrides,
  };
  record.cookie = cookie;
  record.cookie_jar = cookieJar;
  record.cookie_jar_version = COOKIE_JAR_VERSION;
  record.next_rotation_at = cookieRotationPlan(record).next_rotation_at;
  return record;
}

function switchToGuest(cfg, reason) {
  cfg.cookie = "";
  cfg.cookie_jar = [];
  cfg.sapisid = "";
  cfg.auth_user = null;
  cfg.xsrf_token = "";
  cfg.cookie_source = "guest_fallback";
  cfg.cookie_refresh_error = reason || "guest_fallback";
  return cfg;
}

function cookieStoreStub(env) {
  if (!env || !env.COOKIE_STORE) return null;
  return env.COOKIE_STORE.get(env.COOKIE_STORE.idFromName("settings"));
}

async function readStoredAuth(env) {
  const stub = cookieStoreStub(env);
  if (!stub) return null;
  const response = await stub.fetch("https://cookie-store.internal/auth");
  if (response.status === 404) {
    // No login stored: the body carries the pre-warmed guest record, if any.
    seedGuest((await response.json().catch(() => null))?.guest);
    return null;
  }
  if (!response.ok) throw new Error(`Cookie store read failed (${response.status})`);
  return response.json();
}

async function writeStoredAuth(env, record, expectedSessionKey = null, expectedUpdatedAt = null) {
  const stub = cookieStoreStub(env);
  if (!stub) throw new Error("COOKIE_STORE Durable Object 尚未綁定");
  const headers = { "Content-Type": "application/json" };
  if (expectedSessionKey) headers["X-Expected-Session-Key"] = expectedSessionKey;
  if (expectedUpdatedAt) headers["X-Expected-Updated-At"] = expectedUpdatedAt;
  const response = await stub.fetch("https://cookie-store.internal/auth", {
    method: "PUT",
    headers,
    body: JSON.stringify(record),
  });
  if (response.status === 409) throw new Error("Cookie session changed while refresh was running");
  if (!response.ok) throw new Error(`Cookie store write failed (${response.status})`);
}

function randomizedNextAt(nowMs, minimumMs, maximumMs = minimumMs) {
  const span = Math.max(0, maximumMs - minimumMs);
  return new Date(nowMs + minimumMs + Math.floor(Math.random() * (span + 1))).toISOString();
}

function rotationLifetimeCookie(auth) {
  // Include expired entries when calculating a due date so an overdue PSIDTS
  // cannot silently disappear and defer rotation to a longer-lived SID.
  const jar = normalizeCookieJar(auth.cookie_jar, auth.cookie, 0)
    .filter((cookie) => cookie.expires !== null
      && (cookieDomainMatches("accounts.google.com", cookie) || cookieDomainMatches("gemini.google.com", cookie))
      && cookiePathMatches("/RotateCookies", cookie.path));
  const psidts = jar.filter((cookie) => ["__Secure-1PSIDTS", "__Secure-3PSIDTS"].includes(cookie.name));
  const candidates = psidts.length ? psidts : jar.filter((cookie) => SESSION_COOKIE_NAMES.includes(cookie.name));
  return candidates.sort((a, b) => a.expires - b.expires)[0] || null;
}

function cookieRotationPlan(auth, nowMs = Date.now()) {
  const lifetimeCookie = rotationLifetimeCookie(auth);
  const lastAttempt = Date.parse(auth.last_rotation_attempt_at || "");
  if (!lifetimeCookie) {
    let nextAt = auth.next_rotation_at || null;
    if (Number.isFinite(lastAttempt)) {
      const recordedAt = Date.parse(nextAt || "");
      const fallbackAt = lastAttempt + ROTATION_INTERVAL_MS;
      nextAt = new Date(Number.isFinite(recordedAt)
        ? Math.min(recordedAt, fallbackAt + ROTATION_JITTER_MS) : fallbackAt).toISOString();
    }
    return { policy: "unknown_expiry", next_rotation_at: nextAt };
  }
  const expiresMs = lifetimeCookie.expires * 1000;
  const importedAt = Date.parse(auth.updated_at || auth.cookie_updated_at || "");
  const issuedAt = lifetimeCookie.updated_at > 0 ? lifetimeCookie.updated_at : importedAt;
  // Imported exports do not contain the original creation time. The import
  // time is the fixed start of the remaining known lifetime in that case.
  const startMs = Number.isFinite(issuedAt) && issuedAt <= nowMs ? issuedAt : nowMs;
  let dueMs = Math.floor(startMs + Math.max(0, expiresMs - startMs) * ROTATION_LIFETIME_FRACTION);
  let policy = "expiry_95_percent";
  if (Number.isFinite(lastAttempt)) {
    // Retry a failed/unchanged overdue rotation in ten minutes rather than
    // waiting out another full lifetime or hitting Google on every Cron tick.
    if (auth.rotation_error || dueMs <= lastAttempt) {
      dueMs = lastAttempt + ROTATION_INTERVAL_MS;
      policy = "retry";
    }
    dueMs = Math.max(dueMs, lastAttempt + ROTATION_COOLDOWN_MS);
  }
  return { policy, next_rotation_at: new Date(dueMs).toISOString() };
}

async function cookieSessionKey(cfg) {
  if (cfg.session_key) return cfg.session_key;
  const jar = normalizeCookieJar(cfg.cookie_jar, cfg.cookie);
  const identity = cookieHeaderForUrl(
    jar,
    ROTATE_COOKIES_URL,
    ["__Secure-1PSID", "__Secure-3PSID", "SID"],
  ) || serializeCookieJar(jar);
  if (!identity) return "";
  const digest = await globalThis.crypto.subtle.digest("SHA-256", new TextEncoder().encode(identity));
  return [...new Uint8Array(digest)].slice(0, 16).map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

async function claimStoredMaintenance(env, cfg, kind, scheduled = false) {
  const stub = cookieStoreStub(env);
  if (!stub) throw new Error("COOKIE_STORE Durable Object 尚未綁定");
  const sessionKey = await cookieSessionKey(cfg);
  const requestBody = { kind, scheduled, session_key: sessionKey };
  const response = await stub.fetch("https://cookie-store.internal/maintenance/claim", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(requestBody),
  });
  if (response.ok) {
    const result = await response.json();
    return { ...result, cfg: result.record ? applyStoredAuth(cfg, result.record) : cfg, session_key: sessionKey };
  }
  if (![404, 405].includes(response.status)) {
    if (response.status === 409) return { claimed: false, reason: "session_changed", cfg, session_key: sessionKey };
    throw new Error(`Cookie maintenance claim failed (${response.status})`);
  }

  // Older/mocked stores do not have the atomic claim endpoint. Keep the same
  // policy locally and persist the timestamp before contacting Google.
  const nowMs = Date.now();
  const attemptField = kind === "rotation" ? "last_rotation_attempt_at" : "last_activity_attempt_at";
  const nextField = kind === "rotation" ? "next_rotation_at" : "next_activity_at";
  const lastAttempt = Date.parse(cfg[attemptField] || "");
  const nextAttempt = Date.parse(kind === "rotation" ? cookieRotationPlan(cfg, nowMs).next_rotation_at || "" : cfg[nextField] || "");
  const minimum = kind === "rotation" ? ROTATION_COOLDOWN_MS : ACTIVITY_MIN_INTERVAL_MS;
  if (Number.isFinite(lastAttempt) && nowMs - lastAttempt < minimum) {
    return { claimed: false, reason: "cooldown", cfg, session_key: sessionKey };
  }
  if (scheduled && Number.isFinite(nextAttempt) && nextAttempt > nowMs) {
    return { claimed: false, reason: "not_due", cfg, session_key: sessionKey };
  }
  const nextAt = kind === "rotation"
    ? randomizedNextAt(nowMs, ROTATION_INTERVAL_MS - ROTATION_JITTER_MS, ROTATION_INTERVAL_MS + ROTATION_JITTER_MS)
    : randomizedNextAt(nowMs, ACTIVITY_MIN_INTERVAL_MS, ACTIVITY_MAX_INTERVAL_MS);
  const record = storedAuthRecord(cfg, {
    session_key: sessionKey,
    [attemptField]: new Date(nowMs).toISOString(),
    [nextField]: nextAt,
  });
  await writeStoredAuth(env, record, cfg.session_key || null, cfg.cookie_updated_at || null);
  return { claimed: true, reason: null, cfg: applyStoredAuth(cfg, record), record, session_key: sessionKey };
}

async function clearStoredAuth(env) {
  const stub = cookieStoreStub(env);
  if (!stub) throw new Error("COOKIE_STORE Durable Object 尚未綁定");
  const response = await stub.fetch("https://cookie-store.internal/auth", { method: "DELETE" });
  if (!response.ok) throw new Error(`Cookie store delete failed (${response.status})`);
}

async function warmGuest(env) {
  await cookieStoreStub(env).fetch("https://cookie-store.internal/guest/warm", { method: "POST" });
}

async function getRequestConfig(env) {
  const cfg = getConfig(env);
  const stored = await readStoredAuth(env);
  // Guests report and use the warmed build instead of the configured fallback.
  if (!stored && _geminiBlMemory.expiresAt > Date.now() && _geminiBlMemory.key === await authCacheKey(cfg)) {
    applyGeminiBuild(cfg, { gemini_bl: _geminiBlMemory.value, gemini_bl_checked_at: _geminiBlMemory.checkedAt }, "cache");
  }
  return applyStoredAuth(cfg, stored);
}

export class CookieStore {
  constructor(state, env) { this.state = state; this.env = env; }

  async fetch(request) {
    const url = new URL(request.url);
    if (request.method === "GET") {
      const auth = await this.state.storage.get("auth");
      return auth
        ? new Response(JSON.stringify(auth), { headers: { "Content-Type": "application/json" } })
        : new Response(JSON.stringify({ guest: await this.state.storage.get("guest") }), { status: 404 });
    }
    // Runs here rather than in the Cron invocation: parsing the 800 KB app
    // page does not fit the Free plan's 10 ms CPU budget.
    if (request.method === "POST" && url.pathname === "/guest/warm") {
      const guest = await this.state.storage.get("guest");
      if (!guest || Date.now() - guest.ts >= GUEST_WARM_INTERVAL_MS) {
        await this.state.storage.put("guest", await fetchGuestRecord(getConfig(this.env)));
      }
      return new Response(null, { status: 204 });
    }
    if (request.method === "PUT") {
      const auth = await request.json();
      const expectedSessionKey = request.headers.get("X-Expected-Session-Key");
      const expectedUpdatedAt = request.headers.get("X-Expected-Updated-At");
      if (expectedSessionKey || expectedUpdatedAt) {
        const current = await this.state.storage.get("auth");
        if (expectedSessionKey && current?.session_key && current.session_key !== expectedSessionKey) {
          return new Response(null, { status: 409 });
        }
        if (expectedUpdatedAt && current?.updated_at && current.updated_at !== expectedUpdatedAt) {
          return new Response(null, { status: 409 });
        }
      }
      await this.state.storage.put("auth", auth);
      return new Response(null, { status: 204 });
    }
    if (request.method === "POST" && url.pathname === "/maintenance/claim") {
      const input = await request.json();
      const kind = input?.kind === "activity" ? "activity" : "rotation";
      const scheduled = input?.scheduled === true;
      const sessionKey = String(input?.session_key || "");
      const nowMs = Date.now();
      const result = await this.state.storage.transaction(async (txn) => {
        const auth = await txn.get("auth");
        if (!auth) return { status: 404 };
        if (auth.session_key && sessionKey && auth.session_key !== sessionKey) return { status: 409 };
        const lockUntil = Date.parse(auth.maintenance_lock_until || "");
        if (Number.isFinite(lockUntil) && lockUntil > nowMs) {
          return { status: 200, body: { claimed: false, reason: "in_progress", record: auth } };
        }
        const attemptField = kind === "rotation" ? "last_rotation_attempt_at" : "last_activity_attempt_at";
        const nextField = kind === "rotation" ? "next_rotation_at" : "next_activity_at";
        const minimum = kind === "rotation" ? ROTATION_COOLDOWN_MS : ACTIVITY_MIN_INTERVAL_MS;
        const lastAttempt = Date.parse(auth[attemptField] || "");
        if (kind === "rotation") {
          const plannedAt = cookieRotationPlan(auth, nowMs).next_rotation_at;
          if (auth.next_rotation_at !== plannedAt) {
            auth.next_rotation_at = plannedAt;
            await txn.put("auth", auth);
          }
        }
        const nextAttempt = Date.parse(auth[nextField] || "");
        if (Number.isFinite(lastAttempt) && nowMs - lastAttempt < minimum) {
          return { status: 200, body: { claimed: false, reason: "cooldown", record: auth } };
        }
        if (scheduled && Number.isFinite(nextAttempt) && nextAttempt > nowMs) {
          return { status: 200, body: { claimed: false, reason: "not_due", record: auth } };
        }
        auth.session_key = sessionKey || auth.session_key || null;
        auth.maintenance_kind = kind;
        auth.maintenance_lock_until = new Date(nowMs + MAINTENANCE_LOCK_MS).toISOString();
        auth[attemptField] = new Date(nowMs).toISOString();
        auth[nextField] = kind === "rotation"
          ? randomizedNextAt(nowMs, ROTATION_INTERVAL_MS - ROTATION_JITTER_MS, ROTATION_INTERVAL_MS + ROTATION_JITTER_MS)
          : randomizedNextAt(nowMs, ACTIVITY_MIN_INTERVAL_MS, ACTIVITY_MAX_INTERVAL_MS);
        await txn.put("auth", auth);
        return { status: 200, body: { claimed: true, reason: null, record: auth } };
      });
      if (!result.body) return new Response(null, { status: result.status });
      return new Response(JSON.stringify(result.body), {
        status: result.status,
        headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
      });
    }
    if (request.method === "DELETE") {
      await this.state.storage.delete("auth");
      return new Response(null, { status: 204 });
    }
    return new Response(null, { status: 405 });
  }
}

// ─── 小工具 ──────────────────────────────────────────────────────────────────
function log(cfg, msg) {
  if (cfg && cfg.log_requests) {
    try { console.error(`[gemini-web2api] ${msg}`); } catch (_) {}
  }
}

function nowSec() {
  return Math.floor(Date.now() / 1000);
}

function timeoutSignal(ms) {
  if (typeof AbortSignal !== "undefined" && AbortSignal.timeout) {
    return AbortSignal.timeout(ms);
  }
  const ac = new AbortController();
  setTimeout(() => ac.abort(), ms);
  return ac.signal;
}

function randomBytes(n) {
  const arr = new Uint8Array(n);
  if (globalThis.crypto && globalThis.crypto.getRandomValues) {
    globalThis.crypto.getRandomValues(arr);
  } else {
    for (let i = 0; i < n; i++) arr[i] = Math.floor(Math.random() * 256);
  }
  return arr;
}

/** 生成 `n` 个十六进制字符的随机串(n/2 个随机字节)。 */
function randHex(n) {
  const bytes = randomBytes(Math.ceil(n / 2));
  let s = "";
  for (const b of bytes) s += b.toString(16).padStart(2, "0");
  return s.slice(0, n);
}

/** SAPISIDHASH 鉴权头(对 "<ts> <sapisid> <origin>" 做 SHA-1)。 */
// clients6 APIs get SAPISIDHASH plus the 1P/3P variants, as the web sends.
async function makeSapisidHashes(cfg) {
  const pairs = parseCookiePairs(cfg.cookie);
  const parts = [];
  for (const [label, value] of [["SAPISIDHASH", cfg.sapisid], ["SAPISID1PHASH", pairs.get("__Secure-1PAPISID")], ["SAPISID3PHASH", pairs.get("__Secure-3PAPISID")]]) {
    if (value) parts.push((await makeSapisidHash(value)).replace(/^SAPISIDHASH/, label));
  }
  return parts.join(" ");
}

async function makeSapisidHash(sapisid) {
  const ts = nowSec();
  const data = new TextEncoder().encode(`${ts} ${sapisid} https://gemini.google.com`);
  const buf = await globalThis.crypto.subtle.digest("SHA-1", data);
  const hex = [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
  return `SAPISIDHASH ${ts}_${hex}`;
}

function tokenEst(s) {
  return Math.floor((s ? s.length : 0) / 4);
}

const MAX_IMAGE_BYTES = 20 * 1024 * 1024;
const MAX_REQUEST_BYTES = 8 * 1024 * 1024;
const MAX_BUFFERED_BYTES = 16 * 1024 * 1024;
const MAX_GENERATION_BYTES = 32 * 1024 * 1024;
const MAX_FRAME_CHARS = 2 * 1024 * 1024;

function resourceLimit(message, status = 502) {
  return Object.assign(new Error(message), { code: "resource_limit", status });
}

// Check while reading, including when Content-Length is absent or inaccurate.
async function* readLimitedChunks(response, limit, status = 502, signal) {
  if (Number(response.headers.get("content-length")) > limit) {
    try { await response.body?.cancel(); } catch (_) {}
    throw resourceLimit(`body exceeds ${limit} bytes`, status);
  }
  if (!response.body) { signal?.throwIfAborted(); return; }
  const reader = response.body.getReader();
  const cancel = () => { void reader.cancel().catch(() => {}); };
  signal?.addEventListener("abort", cancel, { once: true });
  let total = 0;
  try {
    for (;;) {
      signal?.throwIfAborted();
      const { done, value } = await reader.read();
      signal?.throwIfAborted();
      if (done) break;
      total += value.byteLength;
      if (total > limit) throw resourceLimit(`body exceeds ${limit} bytes`, status);
      yield value;
    }
  } finally {
    signal?.removeEventListener("abort", cancel);
    try { await reader.cancel(); } catch (_) {}
    reader.releaseLock();
  }
}

async function readLimitedBytes(response, limit, status = 502) {
  const chunks = [];
  let total = 0;
  for await (const bytes of readLimitedChunks(response, limit, status)) { chunks.push(bytes); total += bytes.length; }
  if (chunks.length === 1) return chunks[0];
  const result = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) { result.set(chunk, offset); offset += chunk.length; }
  return result;
}

async function readLimitedText(response, limit = MAX_BUFFERED_BYTES, status = 502, signal) {
  const decoder = new TextDecoder();
  const parts = [];
  for await (const bytes of readLimitedChunks(response, limit, status, signal)) parts.push(decoder.decode(bytes, { stream: true }));
  parts.push(decoder.decode());
  return parts.join("");
}

function timingSafeEqual(a, b) {
  const enc = new TextEncoder();
  const ab = enc.encode(a), bb = enc.encode(b);
  const len = Math.max(ab.length, bb.length);
  let diff = ab.length ^ bb.length;
  for (let i = 0; i < len; i++) diff |= (ab[i] || 0) ^ (bb[i] || 0);
  return diff === 0;
}

// ─── Gemini StreamGenerate 协议 ────────────────────────────────────────────
// f.req 数组的已知槽位（来自 Gemini 前端 JS 逆向）
const SLOT = {
  PROMPT: 0, LANG: 1, META: 2, FLAGS_6: 6, FLAGS_7: 7,
  FLAGS_10: 10, FLAGS_11: 11, THINK_MODE: 17, FLAGS_18: 18,
  FLAGS_27: 27, FLAGS_30: 30, FLAGS_41: 41, FLAGS_53: 53,
  REQUEST_ID: 59, FLAGS_61: 61, ROUTE_ID: 64, FLAGS_68: 68,
  VARIANT_MODE: 75, MODE: 79, THINK_LEVEL: 80,
};

function buildPayload(prompt, modelId, thinkingLevel, fileRefs, extra, imageAspectRatio = "auto") {
  const inner = buildInner(prompt, modelId, thinkingLevel, fileRefs, extra, imageAspectRatio);
  const outer = [null, JSON.stringify(inner)];
  return new URLSearchParams({ "f.req": JSON.stringify(outer) }).toString();
}

// The request message shared by StreamGenerate (as JSON) and processSession
// (as protobuf, field = index + 1).
function buildInner(prompt, modelId, thinkingLevel, fileRefs, extra, imageAspectRatio = "auto") {
  const inner = new Array(102).fill(null);
  if (fileRefs && fileRefs.length) {
    // 每个上传文件表示为 [[fileRef, 1], filename](格式来自 gemini_webapi,
    // 已实测能被后端接受 —— 详见 test/live-image.mjs 的诊断)。
    const files = fileRefs.map((ref) => [[ref, 1], "image.png"]);
    inner[SLOT.PROMPT] = [prompt, 0, null, files, null, null, 0];
  } else {
    inner[SLOT.PROMPT] = [prompt, 0, null, null, null, null, 0];
  }
  inner[SLOT.LANG] = ["en"];
  inner[SLOT.META] = ["", "", "", null, null, null, null, null, null, ""];
  inner[SLOT.FLAGS_6] = [0];
  inner[SLOT.FLAGS_7] = 1;
  inner[SLOT.FLAGS_10] = 1;
  inner[SLOT.FLAGS_11] = 0;
  // 17 是旧版自动思考模式；现行网页的标准/延伸开关使用独立的 80。
  inner[SLOT.THINK_MODE] = [[4]];
  inner[SLOT.FLAGS_18] = 0;
  inner[SLOT.FLAGS_27] = 1;
  inner[SLOT.FLAGS_30] = [4];
  inner[SLOT.FLAGS_41] = [2];
  inner[SLOT.FLAGS_53] = 0;
  inner[SLOT.REQUEST_ID] = globalThis.crypto.randomUUID();
  inner[SLOT.FLAGS_61] = [];
  inner[SLOT.FLAGS_68] = 1;
  inner[SLOT.MODE] = modelId;
  if (thinkingLevel >= 1 && thinkingLevel <= 3) inner[SLOT.THINK_LEVEL] = thinkingLevel;
  if (extra) {
    for (const k of Object.keys(extra)) inner[Number(k)] = extra[k];
  }
  if (Object.hasOwn(IMAGE_ASPECT_RATIOS, imageAspectRatio)) {
    // Native Web image settings: prompt.uL[9].rL[6].xI[1].f0c[1].
    // Preserve prompt text, file attachments and all unrelated model fields.
    const settings = new Array(7).fill(null);
    settings[6] = [null, [null, imageAspectRatio]];
    inner[SLOT.PROMPT][9] = settings;
    inner[55] = [[IMAGE_ASPECT_RATIOS[imageAspectRatio]]];
  }
  return inner;
}

function accountPrefix(cfg) {
  return cfg.auth_user === null || cfg.auth_user === undefined || cfg.auth_user === ""
    ? ""
    : `/u/${cfg.auth_user}`;
}

function logicalCookieUrl(cfg, url) {
  try {
    const target = new URL(url);
    const configured = new URL(cfg.gemini_origin || "https://gemini.google.com");
    if (target.origin === configured.origin) {
      return new URL(`${target.pathname}${target.search}`, "https://gemini.google.com").href;
    }
    return target.href;
  } catch (_) {
    return url;
  }
}

function requestCookieHeader(cfg, url, names = null) {
  return cookieHeaderForUrl(
    normalizeCookieJar(cfg.cookie_jar, cfg.cookie),
    logicalCookieUrl(cfg, url),
    names,
  );
}

function applyAccountHeaders(headers, cfg) {
  if (cfg.auth_user !== null && cfg.auth_user !== undefined && cfg.auth_user !== "") {
    headers["X-Goog-AuthUser"] = String(cfg.auth_user);
  }
  return headers;
}

async function buildAppPageHeaders(cfg, cookie) {
  const headers = { "User-Agent": _UA, "Accept-Language": "en-US,en;q=0.9" };
  applyAccountHeaders(headers, cfg);
  const appUrl = `${cfg.gemini_origin || "https://gemini.google.com"}${accountPrefix(cfg)}/app`;
  const scopedCookie = requestCookieHeader(cfg, appUrl) || cookie;
  if (scopedCookie) headers.Cookie = scopedCookie;
  // Keep the SAPISIDHASH on the navigation as a compatibility fallback for
  // Worker egresses where Google does not associate the Cookie jar alone.
  if (cfg.sapisid) headers.Authorization = await makeSapisidHash(cfg.sapisid);
  return headers;
}

function getUrl(cfg) {
  const reqid = (nowSec() * 1000 + Math.floor(Math.random() * 1000)) % 10000000;
  const origin = cfg.gemini_origin || "https://gemini.google.com";
  return (
    origin + accountPrefix(cfg) +
    "/_/BardChatUi/data/assistant.lamda.BardFrontendService/StreamGenerate" +
    `?bl=${encodeURIComponent(cfg.gemini_bl)}&hl=en&_reqid=${reqid}&rt=c`
  );
}

async function buildHeaders(cfg, modelHeader) {
  const headers = {
    "Content-Type": "application/x-www-form-urlencoded",
    "Origin": "https://gemini.google.com",
    "Referer": `https://gemini.google.com${accountPrefix(cfg)}/app`,
    "Accept-Language": "en-US,en;q=0.9",
    "X-Same-Domain": "1",
    "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36",
  };
  applyAccountHeaders(headers, cfg);
  const scopedCookie = requestCookieHeader(cfg, getUrl(cfg));
  if (scopedCookie || cfg.cookie) headers["Cookie"] = scopedCookie || cfg.cookie;
  if (cfg.sapisid) headers["Authorization"] = await makeSapisidHash(cfg.sapisid);
  if (modelHeader) {
    headers["x-goog-ext-525001261-jspb"] = modelHeader;
    headers["x-goog-ext-73010989-jspb"] = "[0]";
    headers["x-goog-ext-73010990-jspb"] = "[0]";
  }
  return headers;
}

// ─── processSession(WebChannel + protobuf)──────────────────────────────────
// Gemini Web generates through geminiweb-pa processSession since build
// 20261125 (observed 2026-11-26). Its request is the protobuf form of the
// StreamGenerate f.req array (field = index + 1); StreamGenerate stays as the
// fallback. Requests without the page's X-Server-Token or a model header hang
// silently, so both are always sent.
const PROCESS_SESSION_URL = "https://geminiweb-pa.clients6.google.com/v1/processSession";
// Gemini sometimes answers with a canned failure instead of an error status.
// processSession did so in about 1 of 4 turns on 2026-11-26 (StreamGenerate
// less often), with no structural marker, so match the text.
const CANNED_FAILURES = ["sorry, something went wrong", "i seem to be encountering an error", "i encountered an error", "i'm having a hard time fulfilling"];
let _guestSessionModel = { header: null, ts: 0 };

// A packed repeated scalar (jspb [4,5,6,8]) rather than a nested message.
class PbPacked { constructor(values) { this.values = values; } }

function pbVarint(value, out) {
  let v = BigInt.asUintN(64, BigInt(value));
  do { let b = Number(v & 127n); v >>= 7n; if (v) b |= 128; out.push(b); } while (v);
}

// jspb array -> protobuf: element i is field i + 1; arrays are messages.
function pbEncode(fields) {
  const chunks = [];
  fields.forEach((value, i) => {
    if (value === null || value === undefined) return;
    const field = i + 1;
    const head = [];
    chunks.push(head);
    if (typeof value === "number" || typeof value === "boolean") {
      pbVarint(field << 3, head);
      pbVarint(Number(value), head);
      return;
    }
    let bytes;
    if (typeof value === "string") bytes = new TextEncoder().encode(value);
    else if (value instanceof Uint8Array) bytes = value;
    else if (value instanceof PbPacked) { bytes = []; for (const v of value.values) pbVarint(v, bytes); }
    else bytes = pbEncode(value);
    pbVarint((field << 3) | 2, head);
    pbVarint(bytes.length, head);
    chunks.push(bytes);
  });
  const out = new Uint8Array(chunks.reduce((total, chunk) => total + chunk.length, 0));
  let offset = 0;
  for (const chunk of chunks) { out.set(chunk, offset); offset += chunk.length; }
  return out;
}

// First value of each field: number (varint) or Uint8Array (length-delimited).
function pbFirst(bytes, wanted) {
  let i = 0;
  const varint = () => {
    let result = 0n, shift = 0n;
    for (;;) {
      if (i >= bytes.length) throw new Error("protobuf: truncated varint");
      const b = bytes[i++];
      result |= BigInt(b & 127) << shift;
      shift += 7n;
      if (!(b & 128)) return result;
    }
  };
  while (i < bytes.length) {
    const key = Number(varint());
    const field = key >> 3, wire = key & 7;
    let value;
    if (wire === 0) value = Number(varint());
    else if (wire === 2) {
      const length = Number(varint());
      if (i + length > bytes.length) throw new Error("protobuf: truncated field");
      value = bytes.subarray(i, i + length);
      i += length;
    } else if (wire === 1 || wire === 5) { i += wire === 1 ? 8 : 4; continue; }
    else throw new Error(`protobuf: unsupported wire type ${wire}`);
    if (field === wanted) return value;
  }
  return undefined;
}

function pbPath(bytes, ...fields) {
  for (const field of fields) {
    const value = bytes instanceof Uint8Array ? pbFirst(bytes, field) : undefined;
    bytes = value instanceof Uint8Array ? value : null;
  }
  return bytes;
}

function pbString(bytes, field) {
  const value = bytes instanceof Uint8Array ? pbFirst(bytes, field) : undefined;
  return value instanceof Uint8Array ? new TextDecoder().decode(value) : "";
}

// One backchannel item -> the frame shape readGeminiFrames yields.
// Layout: 2{7{1{1: final flag, 4{4: response (StreamGenerate inner)}}}}.
function parseProcessSessionItem(item) {
  // Items arrive as base64 or base64url, sometimes without padding.
  const b64 = String(item).replace(/-/g, "+").replace(/_/g, "/");
  const turn = pbPath(base64ToBytes(b64 + "=".repeat((4 - (b64.length % 4)) % 4)), 2, 7, 1);
  if (!turn) return null;
  const frame = { texts: [], actualModel: "", images: [], conversation: {}, done: pbFirst(turn, 1) === 1 };
  const inner = pbPath(turn, 4, 4);
  if (!inner) return frame;
  const ids = pbPath(inner, 2);
  if (ids) {
    const cid = pbString(ids, 1), rid = pbString(ids, 2);
    if (cid) frame.conversation.cid = cid.slice(0, 200);
    if (rid) frame.conversation.rid = rid.slice(0, 200);
  }
  const text = pbString(pbPath(inner, 5, 2), 1);
  if (text) frame.texts.push(text);
  // Where Google places the egress IP (field 6.1, e.g. a city name).
  const place = pbString(pbPath(inner, 6), 1);
  if (place) frame.location = place.slice(0, 120);
  const label = pbString(inner, 43);
  if (ACTUAL_MODEL_RE.test(label)) frame.actualModel = label;
  return frame;
}

// The server sends a keep-alive every 30 s; longer silence is a dead connection.
const BACKCHANNEL_IDLE_MS = 40 * 1000;
const MAX_BACKCHANNEL_RESUMES = 3;

// WebChannel backchannel: "<length>\n<JSON [[aid, [item]], ...]>" chunks.
async function* webChannelItems(response, signal) {
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "", total = 0;
  try {
    for (;;) {
      signal?.throwIfAborted();
      let timer;
      const { done, value } = await Promise.race([reader.read(), new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error("processSession went silent")), BACKCHANNEL_IDLE_MS);
      })]).finally(() => clearTimeout(timer));
      if (done) return;
      total += value.byteLength;
      if (total > MAX_GENERATION_BYTES) throw resourceLimit("processSession stream exceeds 32 MiB");
      buffer += decoder.decode(value, { stream: true });
      for (;;) {
        const newline = buffer.indexOf("\n");
        if (newline < 0) break;
        const length = Number(buffer.slice(0, newline));
        if (!Number.isSafeInteger(length) || length > MAX_FRAME_CHARS) throw new Error("processSession: invalid chunk length");
        if (buffer.length < newline + 1 + length) break;
        const chunk = buffer.slice(newline + 1, newline + 1 + length);
        buffer = buffer.slice(newline + 1 + length);
        for (const entry of JSON.parse(chunk)) {
          if (Array.isArray(entry)) yield [Number(entry[0]) || 0, Array.isArray(entry[1]) ? entry[1][0] : entry[1]];
        }
      }
    }
  } finally {
    try { await reader.cancel(); } catch (_) {}
  }
}

// Guests have no model catalog; GetUserStatus without a token returns their
// Auto row, which the web client also sends.
async function processSessionModelHeader(cfg, modelHeader) {
  if (modelHeader) return JSON.parse(modelHeader);
  if (_guestSessionModel.header && Date.now() - _guestSessionModel.ts < MODEL_CATALOG_TTL_SEC * 1000) {
    return [..._guestSessionModel.header];
  }
  const { raw } = await executeBatchRpc(cfg, MODEL_STATUS_RPC, "[]", "");
  const status = extractRpcPayload(raw, MODEL_STATUS_RPC);
  const row = (Array.isArray(status?.[15]) ? status[15] : []).find(validModelRow);
  if (!row) throw new Error("guest GetUserStatus returned no model");
  const { capacity, capacity_field } = computeAccountCapacity(status);
  const header = JSON.parse(buildModelSelectHeader(row[0].trim(), modelNumber(row), capacity, capacity_field));
  _guestSessionModel = { header, ts: Date.now() };
  return [...header];
}

function processSessionEligible(cfg, fileRefs, extra) {
  // ponytail: text only; uploads and image-tool settings stay on StreamGenerate
  // until their protobuf fields are verified against the web client.
  return cfg.process_session !== false && !fileRefs?.length
    && !(extra && (49 in extra || 55 in extra))
    && !Object.hasOwn(IMAGE_ASPECT_RATIOS, cfg.image_aspect_ratio);
}

async function* processSessionFrames(cfg, prompt, modelId, thinkingLevel, extra, modelHeader, signal) {
  const begun = Date.now();
  const tokens = await getPageTokens(cfg, signal);
  if (!tokens.api_key || !tokens.server_token) throw new Error("processSession page tokens missing");
  const header = await processSessionModelHeader(cfg, modelHeader);
  const mode = header.at(-1);
  const language = "en";
  const uuid = globalThis.crypto.randomUUID().toUpperCase();
  header[6] = language;
  header[8] = new PbPacked(Array.isArray(header[8]) ? header[8] : []);
  header[17] = [cfg.gemini_bl];

  // Same message as StreamGenerate; the overrides match the web client.
  const inner = buildInner(prompt, modelId === GUEST_MODE ? mode : modelId, thinkingLevel, null, extra);
  inner[SLOT.META] = null;
  // StreamGenerate's /app route pair; the web never sends it here, and Neon
  // turns carrying it hung.
  inner[SLOT.ROUTE_ID] = null;
  inner[SLOT.VARIANT_MODE] = null;
  inner[SLOT.FLAGS_6] = [1];
  inner[SLOT.THINK_MODE] = [[0]];
  inner[SLOT.FLAGS_30] = null;
  inner[49] ??= 0;
  inner[SLOT.REQUEST_ID] = uuid;
  inner[SLOT.FLAGS_68] = 2;
  inner[91] = 0;
  inner[96] = 0;
  inner[98] = 1;
  const request = pbEncode([[[1, header[4] || "", language, uuid], 0, null, null, null, null, null,
    [null, null, null, null, [pbEncode(inner), null, null, 1]]]]);
  const message = pbEncode([null, [1, null, null, null, null, null, null, null, [prompt]]]);

  const httpHeaders = [
    cfg.cookie ? ["Authorization", await makeSapisidHashes(cfg)] : null,
    cfg.cookie ? ["X-Goog-AuthUser", String(cfg.auth_user ?? 0)] : null,
    ["X-Goog-Api-Key", tokens.api_key],
    ["X-Server-Token", tokens.server_token],
    ["x-goog-ext-525001261-bin", encodeImageBase64(pbEncode(header))],
    ["x-goog-ext-73010989-bin", "CAA="],
    ["x-goog-ext-525005358-bin", encodeImageBase64(pbEncode([uuid, 1]))],
    ["x-goog-ext-73010990-bin", "CAAQABgA"],
    ["X-WebChannel-Content-Type", "application/x-protobuf"],
  ].filter((entry) => entry && entry[1]).map(([name, value]) => `${name}:${value}`).join("\r\n") + "\r\n";

  const baseHeaders = {
    "User-Agent": _UA,
    "Origin": "https://gemini.google.com",
    "Referer": "https://gemini.google.com/",
    "Accept-Language": "en-US,en;q=0.9",
  };
  const formHeaders = { ...baseHeaders, "Content-Type": "application/x-www-form-urlencoded" };
  const call = (url, init) => {
    const headers = { ...init.headers };
    const cookie = requestCookieHeader(cfg, url);
    if (cookie) headers.Cookie = cookie;
    return httpFetch(url, { timeoutMs: cfg.request_timeout_sec * 1000, socket: cfg.upstream_socket, signal, ...init, headers });
  };
  const zx = () => Math.random().toString(36).slice(2, 14);
  const rid = 10000 + Math.floor(Math.random() * 80000);

  const handshake = await call(`${PROCESS_SESSION_URL}?VER=8&RID=${rid}&CVER=22&X-HTTP-Session-Id=gsessionid`
    + `&%24httpHeaders=${encodeURIComponent(httpHeaders)}&zx=${zx()}&t=1`, { method: "POST", headers: formHeaders, body: "count=0" });
  const handshakeText = await readLimitedText(handshake, 65536, 502, signal);
  const sid = (/\["c","([^"]+)"/.exec(handshakeText) || [])[1];
  const gsessionid = handshake.headers.get("x-http-session-id") || "";
  if (!handshake.ok || !sid) throw new Error(`processSession handshake returned ${handshake.status}`);
  const session = `VER=8&gsessionid=${encodeURIComponent(gsessionid)}&SID=${encodeURIComponent(sid)}`;

  let aid = 0;
  const openBackchannel = async () => {
    const response = await call(`${PROCESS_SESSION_URL}?${session}&RID=rpc&AID=${aid}&CI=0&TYPE=xmlhttp&zx=${zx()}&t=1`, {
      method: "GET",
      headers: baseHeaders,
    });
    if (!response.ok) throw new Error(`processSession stream returned ${response.status}`);
    return response;
  };
  try {
    // Like the web client, open the backchannel while the turn is being sent.
    let [stream] = await Promise.all([
      openBackchannel(),
      call(`${PROCESS_SESSION_URL}?${session}&RID=${rid + 1}&AID=0&zx=${zx()}&t=1`, {
        method: "POST",
        headers: formHeaders,
        body: `count=2&ofs=0&req0___data__=${encodeURIComponent(encodeImageBase64(request))}`
          + `&req1___data__=${encodeURIComponent(encodeImageBase64(message))}`,
      }).then(async (sent) => {
        await readLimitedText(sent, 65536, 502, signal);
        if (!sent.ok) throw new Error(`processSession send returned ${sent.status}`);
      }),
    ]);
    const started = Date.now();
    let sawText = false, resumes = 0;
    // A backchannel that breaks off in the middle of an answer is reopened
    // after the last item received (AID); the server resends the rest.
    const items = async function* () {
      for (;;) {
        let broken = new Error("processSession stream ended before the answer was complete");
        try {
          if (stream) yield* webChannelItems(stream, signal);
        } catch (e) {
          if (e.code) throw e;
          broken = e;
        }
        signal?.throwIfAborted();
        if (!sawText || ++resumes > MAX_BACKCHANNEL_RESUMES) throw broken;
        log(cfg, `processSession resumes after item ${aid}: ${broken}`);
        stream = await openBackchannel().catch(() => null);
      }
    };
    for await (const [id, item] of items()) {
      if (id && id <= aid) continue;
      aid = id;
      resumes = 0;
      if (item === "noop") {
        // Keep-alives arrive every 30 s; after ~a minute without text, let
        // the caller use StreamGenerate.
        if (!sawText && Date.now() - started > 55000) throw new Error("processSession produced no text within 55 s");
        continue;
      }
      // WebChannel "close": the server ended this session; no text will follow.
      if (item === "close") throw Object.assign(new Error("processSession closed by the server"), { code: "session_retryable" });
      if (typeof item !== "string") continue;
      let frame;
      try {
        frame = parseProcessSessionItem(item);
      } catch (e) {
        // An unknown item must not fail the whole turn.
        log(cfg, `processSession skipped an undecodable item (${String(item).slice(0, 40)}): ${e}`);
        continue;
      }
      if (!frame) continue;
      if (frame.texts.length && !sawText) {
        sawText = true;
        log(cfg, `processSession first text after ${Date.now() - begun}ms${frame.location ? ` (Google locates egress in ${frame.location})` : ""}`);
      }
      yield frame;
      if (frame.done) return;
    }
  } finally {
    // Close the turn the way the web client does; best effort, also for a turn
    // that lost the race (its own signal is aborted), and never waited for.
    void call(`${PROCESS_SESSION_URL}?${session}&RID=${rid + 2}&AID=${aid}&zx=${zx()}&t=1`, {
      method: "POST",
      headers: formHeaders,
      body: `count=1&ofs=2&req0___data__=${encodeURIComponent(encodeImageBase64(pbEncode([null, null, null, [1]])))}`,
      timeoutMs: 5000,
      signal: undefined,
    }).then((closed) => closed.body?.cancel?.()).catch(() => {});
  }
}

// ─── Socket 上游(绕开 fetch)──────────────────────────────────────────────────
// Cloudflare Workers 的 fetch 子请求走共享出口、易被 Google 429。改用
// cloudflare:sockets 的 connect() 裸 TCP+TLS 自行拼 HTTP/1.1,出口路径不同,
// 常能避开限流。Node(测试)拿不到该模块 -> resolveConnect() 返回 null -> 回退 fetch。
let _connect; // undefined=未解析, null=不可用, function=可用
async function resolveConnect() {
  if (_connect !== undefined) return _connect;
  try {
    const mod = await import("cloudflare:sockets");
    _connect = mod.connect || null;
  } catch (_) {
    _connect = null;
  }
  return _connect;
}
// 测试注入(Node 用 tls 模拟 connect();传 null 可强制走 fetch)。
function __setConnect(fn) { _connect = fn === undefined ? null : fn; }

// 用裸 socket 发一个 HTTP/1.1 请求,返回类 Response 对象:{status, ok, headers, body, text()}。
// body 是已解码(去 chunked、identity 编码)的 ReadableStream<Uint8Array>,支持流式。
async function socketHttp(connect, url, { method = "GET", headers = {}, body, timeoutMs = 180000, signal } = {}) {
  signal?.throwIfAborted();
  const u = new URL(url);
  const secure = u.protocol !== "http:";
  const socket = connect({ hostname: u.hostname, port: u.port ? Number(u.port) : (secure ? 443 : 80) }, {
    secureTransport: secure ? "on" : "off", allowHalfOpen: false,
  });
  let reader, timer, closed = false, failure;
  const cleanup = () => {
    if (closed) return;
    closed = true;
    clearTimeout(timer);
    signal?.removeEventListener("abort", abort);
    if (reader) void reader.cancel().catch(() => {});
    try { Promise.resolve(socket.close()).catch(() => {}); } catch (_) {}
  };
  const abort = () => { failure = signal.reason || new Error("socket: aborted"); cleanup(); };
  signal?.addEventListener("abort", abort, { once: true });
  if (signal?.aborted) abort();
  if (timeoutMs) timer = setTimeout(() => { failure = new Error("socket: timed out"); cleanup(); }, timeoutMs);
  try {
    const enc = new TextEncoder();
    const decoder = new TextDecoder();
    // Reuse binary upload buffers instead of copying every image.
    const bodyBytes = body == null ? null : typeof body === "string" ? enc.encode(body)
      : body instanceof Uint8Array ? body : new Uint8Array(body);
    const reqHeaders = { Host: u.host, "Accept-Encoding": "identity", Connection: "close" };
    for (const [k, v] of Object.entries(headers)) {
      if (!/^(host|connection|accept-encoding|content-length)$/i.test(k)) reqHeaders[k] = v;
    }
    if (bodyBytes) reqHeaders["Content-Length"] = String(bodyBytes.length);
    let head = `${method} ${u.pathname}${u.search} HTTP/1.1\r\n`;
    for (const [k, v] of Object.entries(reqHeaders)) head += `${k}: ${v}\r\n`;
    const writer = socket.writable.getWriter();
    try {
      await writer.write(enc.encode(head + "\r\n"));
      if (bodyBytes) await writer.write(bodyBytes);
    } finally { writer.releaseLock(); }
    if (failure) throw failure;
    reader = socket.readable.getReader();
    let pending = new Uint8Array(0);
    const fill = async () => {
      while (!pending.length) {
        if (failure) throw failure;
        const { done, value } = await reader.read();
        if (failure) throw failure;
        if (done) return false;
        pending = value;
      }
      return true;
    };
    // Only HTTP framing lines are assembled. Body bytes are never concatenated.
    let lastLineBytes = 0;
    const readLine = async (limit = 8192, overflow = "socket: HTTP framing line exceeds 8192 bytes") => {
      const pieces = [];
      let length = 0;
      for (;;) {
        if (!(await fill())) throw new Error("socket: incomplete HTTP framing");
        const lf = pending.indexOf(10);
        const end = lf < 0 ? pending.length : lf + 1;
        length += end;
        if (length > limit) throw resourceLimit(overflow);
        pieces.push(decoder.decode(pending.subarray(0, end)));
        pending = pending.subarray(end);
        if (lf >= 0) {
          const line = pieces.join("");
          if (!line.endsWith("\r\n")) throw new Error("socket: invalid HTTP framing");
          lastLineBytes = length;
          return line.slice(0, -2);
        }
      }
    };
    const statusLine = await readLine();
    const match = /^HTTP\/1\.[01] (\d{3})\b/.exec(statusLine);
    if (!match) throw new Error("socket: invalid HTTP status");
    const status = Number(match[1]);
    const respHeaders = new Headers();
    let headerBytes = lastLineBytes;
    for (;;) {
      // Google's CSP header alone can exceed 8 KiB. Bound the entire header
      // section instead; retain the smaller limit for status/chunk framing.
      const line = await readLine(65536 - headerBytes, "socket: response headers exceed 64 KiB");
      headerBytes += lastLineBytes;
      if (!line) break;
      const colon = line.indexOf(":");
      if (colon > 0) respHeaders.append(line.slice(0, colon).trim(), line.slice(colon + 1).trim());
    }
    const chunked = /chunked/i.test(respHeaders.get("transfer-encoding") || "");
    const lengthHeader = respHeaders.get("content-length");
    const contentLength = lengthHeader == null ? null : Number(lengthHeader);
    if (contentLength !== null && (!Number.isSafeInteger(contentLength) || contentLength < 0)) {
      throw new Error("socket: invalid content length");
    }
    async function* bodyChunks() {
      try {
        if (method === "HEAD" || status === 204 || status === 304) return;
        let remaining = chunked ? 0 : contentLength;
        for (;;) {
          if (chunked && remaining === 0) {
            const sizeText = (await readLine()).split(";", 1)[0];
            if (!/^[0-9a-f]+$/i.test(sizeText)) throw new Error("socket: invalid chunk size");
            remaining = Number.parseInt(sizeText, 16);
            if (!Number.isSafeInteger(remaining)) throw new Error("socket: invalid chunk size");
            if (!remaining) {
              let trailerBytes = 0;
              for (;;) {
                const trailer = await readLine(65536 - trailerBytes, "socket: trailers exceed 64 KiB");
                trailerBytes += lastLineBytes;
                if (!trailer) return;
              }
            }
          }
          if (remaining === 0) return;
          if (!(await fill())) {
            if (remaining === null) return;
            throw new Error("socket: truncated HTTP body");
          }
          const count = remaining === null ? pending.length : Math.min(remaining, pending.length);
          const bytes = pending.subarray(0, count);
          pending = pending.subarray(count);
          if (remaining !== null) remaining -= count;
          yield bytes;
          if (chunked && remaining === 0 && await readLine() !== "") {
            throw new Error("socket: invalid chunk terminator");
          }
        }
      } finally { cleanup(); }
    }
    const iterator = bodyChunks();
    const stream = new ReadableStream({
      async pull(controller) {
        try {
          const { done, value } = await iterator.next();
          if (done) controller.close();
          else controller.enqueue(value);
        } catch (e) { controller.error(e); }
      },
      async cancel() {
        // Cancel pending reads before returning the iterator (which may be waiting).
        cleanup();
        await iterator.return();
      },
    }, { highWaterMark: 0 });
    const response = { status, ok: status >= 200 && status < 300, headers: respHeaders, body: stream };
    response.text = () => readLimitedText(response);
    return response;
  } catch (e) { cleanup(); throw e; }
}

// 统一上游入口:socket 优先,失败/不可用则回退 fetch。返回类 Response 对象。
async function httpFetch(url, { method = "GET", headers = {}, body, timeoutMs = 180000, socket = true, redirect, signal } = {}) {
  if (socket) {
    const connect = await resolveConnect();
    if (connect) {
      try {
        return await socketHttp(connect, url, { method, headers, body, timeoutMs, signal });
      } catch (e) {
        if (signal?.aborted || e.code === "resource_limit") throw e;
        // socket 连接层失败(非 HTTP 错误)-> 回退 fetch
      }
    }
  }
  return fetch(url, { method, headers, body, redirect, signal: signal ? AbortSignal.any([signal, timeoutSignal(timeoutMs)]) : timeoutSignal(timeoutMs) });
}

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const MAX_APP_REDIRECTS = 6;

function isGoogleRedirectTarget(url) {
  return url.protocol === "https:" && (url.hostname === "google.com" || url.hostname.endsWith(".google.com"));
}

async function fetchAppPage(cfg, headers, timeoutMs = 30000, maxRedirects = MAX_APP_REDIRECTS, signal) {
  const origin = cfg.gemini_origin || "https://gemini.google.com";
  const originUrl = new URL(origin);
  let url = `${origin}${accountPrefix(cfg)}/app`;
  const setCookieValues = [];
  let cookieJar = normalizeCookieJar(cfg.cookie_jar, headers.Cookie || cfg.cookie);
  let redirectHost = "";
  let response = null;
  // Status, host and path of each hop (no query strings) for diagnostics.
  const hops = [];

  for (let i = 0; i < maxRedirects; i++) {
    const scopedCookie = cookieHeaderForUrl(cookieJar, logicalCookieUrl(cfg, url));
    if (scopedCookie) headers.Cookie = scopedCookie;
    else delete headers.Cookie;
    response = await httpFetch(url, { headers, timeoutMs, socket: cfg.upstream_socket, redirect: "manual", signal });
    const hopUrl = new URL(url);
    hops.push(`${response.status} ${hopUrl.host}${hopUrl.pathname}`);
    const rotated = getSetCookieValues(response.headers);
    setCookieValues.push(...rotated);
    if (rotated.length) cookieJar = mergeCookieJar(cookieJar, rotated, logicalCookieUrl(cfg, url)).cookie_jar;
    if (!REDIRECT_STATUSES.has(response.status)) {
      return { response, html: await readLimitedText(response, MAX_BUFFERED_BYTES, 502, signal), setCookieValues, cookieJar, redirect_host: redirectHost, hops };
    }

    const location = response.headers.get("location");
    try { await response.body?.cancel(); } catch (_) {}
    if (!location) return { response, html: "", setCookieValues, cookieJar, redirect_host: "missing_location", hops };
    const next = new URL(location, url);
    redirectHost = next.hostname.replace(/[^a-z0-9.-]/gi, "_");
    const abuseCookie = next.searchParams.get("google_abuse");
    if (abuseCookie) {
      setCookieValues.push(abuseCookie);
      cookieJar = mergeCookieJar(cookieJar, [abuseCookie], logicalCookieUrl(cfg, url)).cookie_jar;
      next.searchParams.delete("google_abuse");
    }
    if (next.origin !== originUrl.origin && !isGoogleRedirectTarget(next)) {
      return { response, html: "", setCookieValues, cookieJar, redirect_host: redirectHost, hops };
    }
    if (next.origin !== originUrl.origin) {
      delete headers.Authorization;
      delete headers["X-Same-Domain"];
      delete headers.Origin;
    } else if (cfg.sapisid) {
      headers.Authorization = await makeSapisidHash(cfg.sapisid);
    }
    url = next.href;
  }

  return { response, html: "", setCookieValues, cookieJar, redirect_host: redirectHost || "too_many_redirects", hops };
}

// ─── 多模态:图片上传(Scotty 续传)───────────────────────────────────────────
// 说明:图片输入需要从面板匯入登录态。匿名会话上传文件能成功,但带图
// 生成会被后端以 BardErrorInfo[1100] 拒绝(权限门)。无 cookie 时不上传,
// 改为在 prompt 里追加一句提示,降级为纯文本。详见 test/live-image.mjs。

const _UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36";
const ROTATE_COOKIES_URL = "https://accounts.google.com/RotateCookies";
const ROTATE_COOKIES_BODY = '[000,"-0000000000000000000"]';
let _pageTokens = { key: "", tokens: null, ts: 0 };
const GEMINI_BL_CACHE_TTL_SEC = 3600;
const GEMINI_BL_CACHE_VERSION = "3";
let _geminiBlMemory = { key: "", value: "", expiresAt: 0, checkedAt: null };

async function authCacheKey(cfg) {
  const raw = [cfg.gemini_origin || "https://gemini.google.com", cfg.auth_user ?? "", cfg.cookie || "", cfg.xsrf_token || ""].join("\n");
  const digest = await globalThis.crypto.subtle.digest("SHA-256", new TextEncoder().encode(raw));
  return [...new Uint8Array(digest)].slice(0, 12).map((b) => b.toString(16).padStart(2, "0")).join("");
}

function extractGeminiBl(html) {
  // cfb2h is the authoritative build label, independent of Google's server
  // prefix. A page can still mention legacy builds elsewhere in its bundles.
  const cfb2h = /"cfb2h"\s*:\s*("(?:\\.|[^"\\])*")/.exec(html || "");
  if (cfb2h) {
    try {
      const build = JSON.parse(cfb2h[1]);
      if (/^[A-Za-z0-9][A-Za-z0-9._-]{0,255}$/.test(build)) return build;
    } catch (_) {}
  }
  for (const prefix of ["boq_gemini-web-uiserver_", "boq_assistant-bard-web-server_"]) {
    const build = new RegExp(`(${prefix}[A-Za-z0-9._-]+)`).exec(html || "");
    if (build) return build[1];
  }
  return "";
}

function extractPageTokens(html) {
  const tokens = {};
  for (const [key, pattern] of [
    ["push_id", /"qKIAYe":"([^"]+)"/],
    ["pctx", /"Ylro7b":"([^"]+)"/],
    ["at", /"SNlM0e":"([^"]+)"/],
    ["session_id", /"FdrFJe":"([^"]+)"/],
    ["language", /"TuX5cc":"([^"]+)"/],
    // processSession: browser API key and per-page server token.
    ["api_key", /"d2zJAe":"([^"]+)"/],
    ["server_token", /"PI9WOb":"([^"]+)"/],
  ]) {
    const match = pattern.exec(html || "");
    if (match) tokens[key] = match[1];
  }
  const bl = extractGeminiBl(html);
  if (bl) tokens.bl = bl;
  return tokens;
}

function pageShowsSignIn(html) {
  // Gemini includes localized sign-in strings inside large JavaScript bundles
  // even for authenticated users. Remove inert script/template markup before
  // looking for an actual sign-in link or form in the returned page.
  const markup = String(html || "")
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, "")
    .replace(/<template\b[^>]*>[\s\S]*?<\/template>/gi, "");
  return /<a\b[^>]*(?:aria-label\s*=\s*["']Sign in["']|href\s*=\s*["'][^"']*(?:accounts\.google\.com\/ServiceLogin|gemini\.google\.com\/signin))/i.test(markup)
    || /<form\b[^>]*action\s*=\s*["'][^"']*accounts\.google\.com/i.test(markup);
}

function hasAuthenticatedPageMarkers(tokens, html = "") {
  if (pageShowsSignIn(html)) return false;
  if (tokens && tokens.at) return true;
  if (!tokens || !tokens.push_id || !tokens.pctx) return false;

  // qKIAYe/Ylro7b also appear in the public guest shell. The explicit
  // sign-in controls were rejected above, so the remaining pair is usable.
  return true;
}

function extractXsrfToken(raw) {
  const normalized = String(raw || "").replace(/\\"/g, '"');
  const match = /\[\s*"xsrf"\s*,\s*"([^"]+)"/.exec(normalized);
  return match ? match[1] : "";
}

async function probeXsrfToken(cfg, geminiBl) {
  const probeCfg = {
    ...cfg,
    gemini_bl: geminiBl || cfg.gemini_bl,
    xsrf_token: "",
  };
  const response = await httpFetch(getUrl(probeCfg), {
    method: "POST",
    headers: await buildHeaders(probeCfg),
    body: buildPayload("Reply with one word: OK", 1, 1, null, null),
    timeoutMs: 30000,
    socket: cfg.upstream_socket,
  });
  const token = extractXsrfToken(await readLimitedText(response));
  log(cfg, `XSRF probe status=${response.status} token=${token ? "found" : "missing"}`);
  return token;
}

function geminiBuildInfo(cfg) {
  return {
    gemini_bl: cfg.gemini_bl,
    gemini_bl_source: cfg.gemini_bl_source || "configured",
    gemini_bl_checked_at: cfg.gemini_bl_checked_at || null,
  };
}

function applyGeminiBuild(cfg, build, source) {
  if (!build?.gemini_bl) return;
  cfg.gemini_bl = build.gemini_bl;
  cfg.gemini_bl_source = source === "cache" && !["upstream", "cache"].includes(build.gemini_bl_source || "upstream")
    ? build.gemini_bl_source : source || build.gemini_bl_source || "configured";
  cfg.gemini_bl_checked_at = build.gemini_bl_checked_at || null;
}

async function refreshGeminiBl(cfg, signal) {
  const key = await authCacheKey(cfg);
  const now = Date.now();
  const cfgCheckedAt = Date.parse(cfg.gemini_bl_checked_at || "");
  if (["upstream", "cache"].includes(cfg.gemini_bl_source)
    && Number.isFinite(cfgCheckedAt) && now - cfgCheckedAt < GEMINI_BL_CACHE_TTL_SEC * 1000) return cfg.gemini_bl;
  let stale = "";
  let staleCheckedAt = null;
  if (_geminiBlMemory.key === key && _geminiBlMemory.value) {
    stale = _geminiBlMemory.value;
    staleCheckedAt = _geminiBlMemory.checkedAt;
    if (_geminiBlMemory.expiresAt > now) {
      applyGeminiBuild(cfg, { gemini_bl: stale, gemini_bl_checked_at: staleCheckedAt }, "cache");
      return stale;
    }
  }

  const cache = globalThis.caches && globalThis.caches.default;
  const cacheKey = new Request(`https://gemini2api-cache.invalid/gemini-bl?v=${GEMINI_BL_CACHE_VERSION}&account=${key}`);
  if (cache) {
    try {
      const cached = await cache.match(cacheKey);
      if (cached) {
        const record = JSON.parse(await cached.text());
        if (record.bl) {
          stale = record.bl;
          staleCheckedAt = record.checkedAt || null;
          _geminiBlMemory = { key, value: record.bl, expiresAt: record.expiresAt || 0, checkedAt: staleCheckedAt };
          if (_geminiBlMemory.expiresAt > now) {
            applyGeminiBuild(cfg, { gemini_bl: record.bl, gemini_bl_checked_at: staleCheckedAt }, "cache");
            return record.bl;
          }
        }
      }
    } catch (_) {}
  }

  try {
    const headers = await buildAppPageHeaders(cfg, cfg.cookie);
    const page = await fetchAppPage(cfg, headers, undefined, undefined, signal);
    const bl = extractGeminiBl(page.html);
    if (page.response.ok && bl) {
      const checkedAt = new Date().toISOString();
      const expiresAt = Date.now() + GEMINI_BL_CACHE_TTL_SEC * 1000;
      const record = { bl, expiresAt, checkedAt };
      _geminiBlMemory = { key, value: bl, expiresAt, checkedAt };
      // The same page carries the tokens; do not load it a second time.
      _pageTokens = { key, tokens: { ...(cfg.xsrf_token ? { at: cfg.xsrf_token } : {}), ...extractPageTokens(page.html) }, ts: Date.now() };
      if (cache) {
        try {
          await cache.put(cacheKey, new Response(JSON.stringify(record), {
            headers: {
              "Content-Type": "application/json",
              "Cache-Control": "public, max-age=" + GEMINI_BL_CACHE_TTL_SEC,
            },
          }));
        } catch (e) {
          log(cfg, "GEMINI_BL cache write failed: " + e);
        }
      }
      applyGeminiBuild(cfg, { gemini_bl: bl, gemini_bl_checked_at: checkedAt }, "upstream");
      return bl;
    }
    log(cfg, "GEMINI_BL auto-detect returned no build (status=" + (page.response && page.response.status) + ")");
  } catch (e) {
    if (signal?.aborted || e.code === "resource_limit") throw e;
    log(cfg, "GEMINI_BL auto-detect failed: " + e);
  }

  if (stale) applyGeminiBuild(cfg, { gemini_bl: stale, gemini_bl_checked_at: staleCheckedAt }, "stale");
  return cfg.gemini_bl;
}

async function executeBatchRpc(cfg, rpcId, payload, accessToken = cfg.xsrf_token || "") {
  const origin = cfg.gemini_origin || "https://gemini.google.com";
  const reqid = (nowSec() * 1000 + Math.floor(Math.random() * 1000)) % 10000000;
  const sourcePath = `${accountPrefix(cfg)}/app`;
  const params = new URLSearchParams({
    rpcids: rpcId,
    "source-path": sourcePath,
    bl: cfg.gemini_bl,
    hl: cfg.gemini_language || "en",
    _reqid: String(reqid),
    rt: "c",
  });
  if (cfg.gemini_session_id) params.set("f.sid", cfg.gemini_session_id);
  const body = new URLSearchParams({
    "f.req": JSON.stringify([[[rpcId, payload, null, "generic"]]]),
  });
  if (accessToken) body.set("at", accessToken);
  const response = await httpFetch(`${origin}${accountPrefix(cfg)}/_/BardChatUi/data/batchexecute?${params}`, {
    method: "POST",
    headers: await buildHeaders(cfg),
    body: body.toString(),
    timeoutMs: 30000,
    socket: cfg.upstream_socket,
    signal: cfg.request_signal,
  });
  return { response, raw: await readLimitedText(response, MAX_BUFFERED_BYTES, 502, cfg.request_signal) };
}

async function verifySessionWithRpc(cfg, accessToken) {
  try {
    const { response, raw } = await executeBatchRpc(cfg, MODEL_STATUS_RPC, "[]", accessToken);
    if (!response.ok) return { valid: null, error: `get_user_status_${response.status}` };
    const result = extractRpcResults(raw, MODEL_STATUS_RPC)[0];
    if (!result) return { valid: null, error: "get_user_status_payload_missing" };
    if (result.rejectCode === 7) return { valid: false, error: "get_user_status_rejected" };
    if (result.payloadError || !Array.isArray(result.payload)) {
      return { valid: null, error: "get_user_status_payload_invalid" };
    }
    const statusCode = result.payload[14];
    if (statusCode != null && Number(statusCode) !== 1000) {
      return { valid: false, error: `get_user_status_${statusCode}` };
    }
    const rows = Array.isArray(result.payload[15]) ? result.payload[15] : [];
    if (!rows.some(validModelRow)) {
      return { valid: null, error: "get_user_status_models_missing", payload: result.payload };
    }
    return { valid: true, error: null, payload: result.payload };
  } catch (e) {
    return { valid: null, error: `get_user_status_unreadable:${String((e && e.message) || e)}` };
  }
}

async function syncGeminiActivity(cfg, discoverToken = true) {
  if (!cfg.cookie) return { ok: false, skipped: "no_cookie" };
  const accessToken = cfg.xsrf_token || (discoverToken ? (await getPageTokens(cfg)).at : "") || "";
  if (!accessToken) return { ok: false, skipped: "missing_page_token" };
  try {
    const { response, raw } = await executeBatchRpc(cfg, ACTIVITY_RPC, ACTIVITY_PAYLOAD, accessToken);
    if (!response.ok) return { ok: false, status: response.status, error: `activity_http_${response.status}` };
    const result = extractRpcResults(raw, ACTIVITY_RPC)[0];
    // A few Google edge responses are empty/plain acknowledgements. They are
    // acceptable only when there is no structured rejection; structured RPC
    // errors (including code 7) are always handled above.
    if (!result) {
      const plainAck = String(raw || "").trim();
      return plainAck === "ok" || plainAck === ""
        ? { ok: true, status: response.status }
        : { ok: false, status: response.status, error: "activity_payload_missing" };
    }
    if (result.rejectCode === 7) return { ok: false, status: response.status, error: "activity_unauthenticated" };
    if (result.payloadError) return { ok: false, status: response.status, error: "activity_payload_invalid" };
    return { ok: true, status: response.status };
  } catch (e) {
    return { ok: false, error: `activity_network:${String((e && e.message) || e)}` };
  }
}

async function runScheduledActivity(cfg, env) {
  const claim = await claimStoredMaintenance(env, cfg, "activity", true);
  if (!claim.claimed) return { status: claim.reason || "skipped" };
  const activeCfg = claim.cfg;
  const verification = activeCfg.xsrf_token
    ? await verifySessionWithRpc(activeCfg, activeCfg.xsrf_token)
    : { valid: null, error: "missing_page_token" };
  if (verification.valid === false) {
    const now = new Date(Date.now()).toISOString();
    const record = storedAuthRecord(activeCfg, {
      refresh_checked_at: now,
      refresh_status: "reauth_required",
      refresh_error: verification.error || "get_user_status_unauthenticated",
      last_activity_attempt_at: now,
      activity_status: "reauth_required",
      activity_error: verification.error || "get_user_status_unauthenticated",
    });
    await writeStoredAuth(env, record, claim.session_key || null, activeCfg.cookie_updated_at || null);
    return { status: "reauth_required", verification };
  }
  const result = await syncGeminiActivity(activeCfg, false);
  const now = new Date(Date.now()).toISOString();
  const record = storedAuthRecord(activeCfg, {
    last_activity_at: result.ok ? now : activeCfg.last_activity_at,
    activity_status: result.ok ? "ok" : (result.skipped || "retrying"),
    activity_error: result.ok ? null : (result.error || result.skipped || "activity_failed"),
  });
  await writeStoredAuth(env, record, claim.session_key || null, activeCfg.cookie_updated_at || null);
  return { status: record.activity_status, result };
}

async function fetchModelCatalog(cfg, key) {
  const origin = cfg.gemini_origin || "https://gemini.google.com";
  const headers = await buildHeaders(cfg);
  const page = await fetchAppPage(cfg, headers);
  const appResponse = page.response;
  const appHtml = page.html;
  if (!appResponse.ok) throw new Error(`Gemini /app returned ${appResponse.status}`);

  const tokens = extractPageTokens(appHtml);
  const pageToken = tokens.at || cfg.xsrf_token;
  if (cfg.cookie && !hasAuthenticatedPageMarkers(tokens, appHtml)) {
    throw new Error("Gemini no longer accepts the stored Cookie; re-import is required");
  }
  if (tokens.bl) {
    const checkedAt = new Date().toISOString();
    applyGeminiBuild(cfg, { gemini_bl: tokens.bl, gemini_bl_checked_at: checkedAt }, "upstream");
    _geminiBlMemory = {
      key,
      value: tokens.bl,
      expiresAt: Date.now() + GEMINI_BL_CACHE_TTL_SEC * 1000,
      checkedAt,
    };
  }
  if (Object.keys(tokens).length) _pageTokens = { key, tokens, ts: Date.now() };

  const reqid = (nowSec() * 1000 + Math.floor(Math.random() * 1000)) % 10000000;
  const sourcePath = `${accountPrefix(cfg)}/app`;
  const url = origin + accountPrefix(cfg) + "/_/BardChatUi/data/batchexecute" +
    `?rpcids=${MODEL_STATUS_RPC}&source-path=${encodeURIComponent(sourcePath)}` +
    `&bl=${encodeURIComponent(cfg.gemini_bl)}&hl=en&_reqid=${reqid}&rt=c`;
  const body = new URLSearchParams({
    "f.req": JSON.stringify([[[MODEL_STATUS_RPC, "[]", null, "generic"]]]),
  });
  if (pageToken) body.set("at", pageToken);
  const statusResponse = await httpFetch(url, {
    method: "POST",
    headers,
    body: body.toString(),
    timeoutMs: 30000,
    socket: cfg.upstream_socket,
  });
  const raw = await readLimitedText(statusResponse);
  if (!statusResponse.ok) throw new Error(`GetUserStatus returned ${statusResponse.status}`);
  const statusPayload = extractRpcPayload(raw, MODEL_STATUS_RPC);
  if (cfg.cookie && statusPayload?.[14] === UNAUTHENTICATED_STATUS) {
    throw new Error("GetUserStatus rejected the stored Cookie; re-import is required");
  }
  return buildModelCatalog(statusPayload, appHtml);
}

// Everything a guest turn needs before its first upstream byte: the build,
// processSession page tokens and the Auto model header. CookieStore keeps it
// warm (page tokens are reused for 10 minutes), so a cold runner starts at once.
const GUEST_WARM_INTERVAL_MS = 5 * 60 * 1000;

async function fetchGuestRecord(cfg) {
  const page = await fetchAppPage(cfg, await buildAppPageHeaders(cfg, ""), 10000);
  const tokens = extractPageTokens(page.html);
  if (!page.response.ok || !tokens.bl) throw new Error(`guest app page returned ${page.response.status} without a build`);
  cfg.gemini_bl = tokens.bl;
  _guestSessionModel = { header: null, ts: 0 };
  const header = await processSessionModelHeader(cfg, "").catch((e) => { log(cfg, `guest model lookup failed: ${e}`); return null; });
  return { key: await authCacheKey(cfg), ts: Date.now(), tokens, header };
}

function seedGuest(record) {
  if (!record?.tokens?.bl || (_pageTokens.key === record.key && _pageTokens.ts >= record.ts)) return;
  const { key, ts, tokens, header } = record;
  _pageTokens = { key, tokens, ts };
  _geminiBlMemory = { key, value: tokens.bl, expiresAt: ts + GEMINI_BL_CACHE_TTL_SEC * 1000, checkedAt: new Date(ts).toISOString() };
  if (header) _guestSessionModel = { header, ts };
}

async function getModelCatalog(cfg, force = false) {
  if (!cfg.cookie) return guestModelCatalog();
  const key = await authCacheKey(cfg);
  const now = Date.now();
  let stale = _modelCatalogMemory.key === key ? _modelCatalogMemory.models : null;
  if (!force && stale && _modelCatalogMemory.expiresAt > now) {
    applyGeminiBuild(cfg, _modelCatalogMemory.build, "cache");
    return stale;
  }

  const cache = globalThis.caches && globalThis.caches.default;
  const cacheKey = new Request(`https://gemini2api-cache.invalid/model-catalog?v=${MODEL_CATALOG_CACHE_VERSION}&account=${key}`);
  if (cache) {
    try {
      const cached = await cache.match(cacheKey);
      if (cached) {
        const record = JSON.parse(await cached.text());
        if (isModelCatalog(record.models)) {
          stale = record.models;
          _modelCatalogMemory = { key, models: record.models, expiresAt: record.expiresAt || 0, build: record.build || null };
          if (!force && _modelCatalogMemory.expiresAt > now) {
            applyGeminiBuild(cfg, record.build, "cache");
            return record.models;
          }
        }
      }
    } catch (_) {}
  }

  try {
    const models = await fetchModelCatalog(cfg, key);
    const expiresAt = Date.now() + MODEL_CATALOG_TTL_SEC * 1000;
    const build = geminiBuildInfo(cfg);
    _modelCatalogMemory = { key, models, expiresAt, build };
    if (cache) {
      try {
        await cache.put(cacheKey, new Response(JSON.stringify({ models, expiresAt, build }), {
          headers: {
            "Content-Type": "application/json",
            "Cache-Control": `public, max-age=${MODEL_CATALOG_TTL_SEC}`,
          },
        }));
      } catch (e) {
        log(cfg, `model catalog cache write failed: ${e}`);
      }
    }
    return models;
  } catch (e) {
    if (e.code === "resource_limit") throw e;
    if (cfg.cookie) {
      const reason = String((e && e.message) || e);
      log(cfg, `model catalog refresh failed; falling back to guest catalog: ${reason}`);
      const guestCfg = switchToGuest({ ...cfg }, reason);
      const models = await getModelCatalog(guestCfg, force);
      return models;
    }
    if (stale) {
      log(cfg, `model catalog refresh failed; using stale catalog: ${e}`);
      return stale;
    }
    log(cfg, `model catalog refresh failed; using guest auto routing: ${e}`);
    return guestModelCatalog();
  }
}

async function invalidateModelCatalog(...configs) {
  _modelCatalogMemory = { key: "", models: null, expiresAt: 0, build: null };
  const cache = globalThis.caches && globalThis.caches.default;
  if (!cache) return;
  try {
    await Promise.all(configs.map(async (cfg) => {
      const key = await authCacheKey(cfg);
      await cache.delete(new Request(`https://gemini2api-cache.invalid/model-catalog?v=${MODEL_CATALOG_CACHE_VERSION}&account=${key}`));
    }));
  } catch (_) {}
}

function base64ToBytes(b64) {
  const bin = atob(b64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return bytes;
}

// 解析 OpenAI image_url:data:URL(base64)或 http(s) URL。返回 {b64,mime} 或 {url} 或 null。
function parseImageUrl(url) {
  if (!url || typeof url !== "string") return null;
  const m = /^data:([^;,]+);base64,([\s\S]*)$/.exec(url);
  if (m) return { b64: m[2], mime: m[1] || "image/png" };
  if (/^https?:\/\//.test(url)) return { url };
  return null;
}

// 抓取 gemini.google.com/app 页面里的上传 token(带 10 分钟缓存)。
async function getPageTokens(cfg, signal) {
  const now = Date.now();
  const origin = cfg.gemini_origin || "https://gemini.google.com";
  const key = await authCacheKey(cfg);
  if (_pageTokens.key === key && _pageTokens.tokens && now - _pageTokens.ts < 600000) return _pageTokens.tokens;
  const headers = { "User-Agent": _UA };
  applyAccountHeaders(headers, cfg);
  const appUrl = `${origin}${accountPrefix(cfg)}/app`;
  const scopedCookie = requestCookieHeader(cfg, appUrl);
  if (scopedCookie || cfg.cookie) headers["Cookie"] = scopedCookie || cfg.cookie;
  if (cfg.sapisid) headers["Authorization"] = await makeSapisidHash(cfg.sapisid);
  const tokens = cfg.xsrf_token ? { at: cfg.xsrf_token } : {};
  try {
    const page = await fetchAppPage(cfg, headers, undefined, undefined, signal);
    Object.assign(tokens, extractPageTokens(page.html));
  } catch (e) {
    if (signal?.aborted || e.code === "resource_limit") throw e;
    log(cfg, `getPageTokens failed: ${e}`);
  }
  if (Object.keys(tokens).length) {
    _pageTokens = { key, tokens, ts: now };
  }
  return tokens;
}

// Scotty 续传上传一张图,返回文件引用(形如 "/contrib_service/ttl_1d/...")。
async function uploadImage(cfg, bytes, mime) {
  const tokens = await getPageTokens(cfg);
  const pushId = tokens.push_id || "feeds/mcudyrk2a4khkz";
  const pctx = tokens.pctx || "CgcSBWjK7pYx";

  const startHeaders = {
    "Push-ID": pushId,
    "X-Tenant-Id": "bard-storage",
    "X-Client-Pctx": pctx,
    "X-Goog-Upload-Header-Content-Length": String(bytes.length),
    "X-Goog-Upload-Header-Content-Type": mime,
    "X-Goog-Upload-Protocol": "resumable",
    "X-Goog-Upload-Command": "start",
    "Content-Type": "application/x-www-form-urlencoded;charset=utf-8",
    "User-Agent": _UA,
  };
  if (cfg.cookie) startHeaders["Cookie"] = cfg.cookie;
  if (cfg.sapisid) startHeaders["Authorization"] = await makeSapisidHash(cfg.sapisid);

  const r1 = await httpFetch("https://content-push.googleapis.com/upload/", { method: "POST", headers: startHeaders, body: "", timeoutMs: 30000, socket: cfg.upstream_socket });
  const uploadUrl = r1.headers.get("x-goog-upload-url");
  try { await r1.body?.cancel(); } catch (_) {}
  if (!uploadUrl) throw new Error(`no upload URL (status ${r1.status})`);

  const r2 = await httpFetch(uploadUrl, {
    method: "POST",
    headers: { "X-Goog-Upload-Command": "upload, finalize", "X-Goog-Upload-Offset": "0", "Content-Type": "application/octet-stream", "User-Agent": _UA },
    body: bytes,
    timeoutMs: 60000,
    socket: cfg.upstream_socket,
  });
  const fileRef = (await readLimitedText(r2, 64 * 1024)).trim();
  if (!fileRef.startsWith("/")) throw new Error(`invalid file ref: ${fileRef.slice(0, 120)}`);
  return fileRef;
}

// 把收集到的图片解析/上传成文件引用。返回 { fileRefs, droppedNote }。
// 无 cookie 时不上传(会被 1100 拒),改为返回一段提示文字追加到 prompt。
async function resolveImages(cfg, images) {
  if (!images || !images.length) return { fileRefs: null, droppedNote: "" };
  if (!cfg.cookie) {
    return { fileRefs: null, droppedNote: `\n\n[Note: ${images.length} image(s) were provided but ignored — image input requires a Cookie imported into the Worker console.]` };
  }
  const refs = [];
  for (const img of images) {
    try {
      let bytes, mime;
      if (img.url) {
        const r = await fetch(img.url, { signal: timeoutSignal(cfg.request_timeout_sec * 1000) });
        bytes = await readLimitedBytes(r, MAX_IMAGE_BYTES, 413);
        mime = img.mime || r.headers.get("content-type") || "image/png";
      } else {
        if (img.b64.length > 4 * Math.ceil(MAX_IMAGE_BYTES / 3)) throw resourceLimit("image exceeds 20 MiB", 413);
        bytes = base64ToBytes(img.b64);
        if (bytes.length > MAX_IMAGE_BYTES) throw resourceLimit("image exceeds 20 MiB", 413);
        mime = img.mime || "image/png";
      }
      refs.push(await uploadImage(cfg, bytes, mime));
    } catch (e) {
    if (e.code === "resource_limit") throw e;
      log(cfg, `image upload failed: ${e}`);
    }
  }
  return { fileRefs: refs.length ? refs : null, droppedNote: "" };
}

function stripArtifacts(text) {
  if (!text) return "";
  text = text.replace(
    /```(?:python|javascript|text)\?code_(?:reference|stdout)&code_event_index=\d+\n[\s\S]*?```\n?/g,
    ""
  );
  text = text.replace(/https?:\/\/googleusercontent\.com\/(?:[A-Za-z0-9_]+\/)+\d+\n*/g, "");
  return text;
}

// 整段清理:去掉残留标记并裁剪首尾空白。
function cleanText(text) {
  return stripArtifacts(text).trim();
}

// "3.5 Flash-Lite", "3.1 Pro", "4 Hydrogen": version + any family name.
const ACTUAL_MODEL_RE = /^(?:Gemini\s+)?\d+(?:\.\d+)?\s+[A-Z][A-Za-z]*\b[- A-Za-z0-9.()]{0,40}$/i;
const MAX_GENERATED_IMAGES = 16;
const IMAGE_LINK_TTL_MS = 60 * 60 * 1000;
const GENERATED_IMAGE_RPC = "c8o8Fe";

function nestedValue(value, path) {
  for (const key of path) value = value?.[key];
  return value;
}

function richContentField(candidate, index) {
  const rich = candidate?.[12];
  if (!Array.isArray(rich)) return null;
  const positional = rich[index];
  if (Array.isArray(positional) && positional.length) return positional;
  const sparse = rich[rich.length - 1];
  return sparse && !Array.isArray(sparse) && typeof sparse === "object" ? sparse[String(index + 1)] : null;
}

function isGeneratedImageUrl(value) {
  try {
    const url = new URL(value);
    return url.protocol === "https:" && !url.username && !url.password && (!url.port || url.port === "443")
      && (url.hostname === "googleusercontent.com" || url.hostname.endsWith(".googleusercontent.com")
        || url.hostname.endsWith(".ggpht.com") || /^lh[3-6]\.google\.com$/.test(url.hostname)
        || url.hostname === "work.fife.usercontent.google.com");
  } catch (_) { return false; }
}

function generatedImageKey(image) {
  return image.image_id || image.url;
}

function collectGeneratedImages(target, images) {
  for (const image of images || []) {
    const key = generatedImageKey(image);
    if (target.has(key) || target.size < MAX_GENERATED_IMAGES) target.set(key, image);
  }
}

function finishGeneratedImages(images, conversation) {
  return [...images.values()].map(image => ({ ...image, cid: image.cid || conversation.cid || "", rid: image.rid || conversation.rid || "" }));
}

function candidateGeneratedImages(candidate, metadata) {
  const source = nestedValue(richContentField(candidate, 7), [0]);
  if (!Array.isArray(source)) return [];
  const images = [];
  for (const data of source.slice(0, MAX_GENERATED_IMAGES)) {
    const url = nestedValue(data, [0, 3, 3]);
    if (typeof url !== "string" || url.length > 4096 || !isGeneratedImageUrl(url)) continue;
    images.push({
      url,
      alt: String(nestedValue(data, [0, 3, 2]) || "Generated image").slice(0, 500),
      image_id: String(nestedValue(data, [1, 0]) || "").slice(0, 1000),
      cid: String(metadata?.[0] || "").slice(0, 200),
      rid: String(metadata?.[1] || "").slice(0, 200),
      rcid: String(candidate?.[0] || "").slice(0, 200),
    });
  }
  return images;
}

// Decode the envelope and its payload once for both text and model metadata.
function parseGeminiLine(line) {
  const texts = [];
  const images = new Map();
  const conversation = {};
  let actualModel = "";
  if (!line.includes('"wrb.fr"')) return { texts, actualModel, images: [], conversation };
  try {
    const rows = JSON.parse(line);
    if (!Array.isArray(rows)) return { texts, actualModel, images: [], conversation };
    for (const row of rows) {
      if (!Array.isArray(row) || row[0] !== "wrb.fr" || typeof row[2] !== "string") continue;
      let inner;
      try { inner = JSON.parse(row[2]); } catch (_) { continue; }
      if (!Array.isArray(inner)) continue;
      if (typeof inner[1]?.[0] === "string" && inner[1][0]) conversation.cid = inner[1][0].slice(0, 200);
      if (typeof inner[1]?.[1] === "string" && inner[1][1]) conversation.rid = inner[1][1].slice(0, 200);
      const label = inner.find(v => typeof v === "string" && ACTUAL_MODEL_RE.test(v));
      if (label) actualModel = label;
      if (!Array.isArray(inner[4])) continue;
      for (const part of inner[4]) {
        collectGeneratedImages(images, candidateGeneratedImages(part, inner[1]));
        if (Array.isArray(part) && Array.isArray(part[1])) {
          for (const value of part[1]) if (typeof value === "string" && value) texts.push(value);
        }
      }
    }
  } catch (_) {}
  return { texts, actualModel, images: finishGeneratedImages(images, conversation), conversation };
}

function extractTextsFromLine(line) { return parseGeminiLine(line).texts; }
function extractActualModelFromLine(line) { return parseGeminiLine(line).actualModel; }

function extractResponseText(raw) {
  let lastText = "";
  for (const line of raw.split("\n")) {
    for (const text of extractTextsFromLine(line)) if (text.length > lastText.length) lastText = text;
  }
  return cleanText(lastText);
}

function extractActualModel(raw) {
  let actualModel = "";
  for (const line of raw.split("\n")) actualModel = extractActualModelFromLine(line) || actualModel;
  return actualModel;
}

// BardErrorInfo 1060: Google refuses Gemini for this Worker's egress region
// (seen from Cloudflare NRT while SJC worked). Retries and the guest
// fallback hit the same wall, so callers fail fast with this message.
function regionUnavailable() {
  return Object.assign(new Error("Gemini isn't available in this Worker's egress region (BardErrorInfo 1060); "
    + "set GENERATION_LOCATION (e.g. wnam) to run generation elsewhere"), { code: "region_unavailable" });
}

async function* readGeminiFrames(response, stats = { rawLength: 0, snippet: "" }, signal) {
  if (!response.body) { signal?.throwIfAborted(); return; }
  const reader = response.body.getReader();
  const cancel = () => { void reader.cancel().catch(() => {}); };
  signal?.addEventListener("abort", cancel, { once: true });
  const decoder = new TextDecoder();
  let parts = [], lineLength = 0, totalBytes = 0;
  try {
    for (;;) {
      signal?.throwIfAborted();
      const { done, value } = await reader.read();
      signal?.throwIfAborted();
      totalBytes += value?.byteLength || 0;
      if (totalBytes > MAX_GENERATION_BYTES) throw resourceLimit("upstream generation exceeds 32 MiB");
      const chunk = done ? decoder.decode() : decoder.decode(value, { stream: true });
      stats.rawLength += chunk.length;
      if (stats.snippet.length < 200) stats.snippet += chunk.slice(0, 200 - stats.snippet.length);
      let start = 0;
      while (start < chunk.length) {
        const newline = chunk.indexOf("\n", start);
        const end = newline < 0 ? chunk.length : newline;
        lineLength += end - start;
        if (lineLength > MAX_FRAME_CHARS) throw resourceLimit("upstream frame exceeds 2 Mi characters");
        const piece = chunk.slice(start, end);
        if (newline < 0) { parts.push(piece); break; }
        const line = parts.length ? parts.join("") + piece : piece;
        parts = []; lineLength = 0;
        if (line.includes('BardErrorInfo",[1060,')) throw regionUnavailable();
        if (line.includes('["e",')) stats.ended = true;
        const frame = parseGeminiLine(line);
        if (frame.texts.length || frame.actualModel || frame.images.length || frame.conversation.cid || frame.conversation.rid) yield frame;
        start = newline + 1;
      }
      if (done) break;
    }
    if (parts.length) {
      const frame = parseGeminiLine(parts.join(""));
      if (frame.texts.length || frame.actualModel || frame.images.length || frame.conversation.cid || frame.conversation.rid) yield frame;
    }
  } finally {
    signal?.removeEventListener("abort", cancel);
    try { await reader.cancel(); } catch (_) {}
    reader.releaseLock();
  }
}

// Compare against the catalog's display name; family names and protocol
// numbers change between Gemini generations (6 was Flash-Lite, now Auto).
function routeStatus(modelId, actualModel, expectedLabel = "") {
  if (!actualModel) return "unknown";
  if (modelId === GUEST_MODE || /^auto$/i.test(expectedLabel)) return "auto";
  if (!expectedLabel) return "unknown";
  const norm = (name) => String(name).trim().toLowerCase().replace(/^gemini\s+/, "");
  return norm(actualModel) === norm(expectedLabel) ? "matched" : "fallback";
}

function routeMetadata(modelId, actualModel, expectedLabel = "") {
  return { upstream_model: actualModel || null, route_status: routeStatus(modelId, actualModel, expectedLabel) };
}

async function buildRequestBody(cfg, prompt, modelId, thinkingLevel, fileRefs, extra, signal) {
  let body = buildPayload(prompt, modelId, thinkingLevel, fileRefs || null, extra, cfg.image_aspect_ratio);
  if (cfg.cookie) {
    const at = cfg.xsrf_token || (await getPageTokens(cfg, signal)).at;
    if (at) body += "&at=" + encodeURIComponent(at);
  }
  return body;
}

// ─── 生成引擎 ────────────────────────────────────────────────────────────────
// Observed 2026-12-30 as a guest: StreamGenerate refuses about half of all
// turns within 150 ms (BardErrorInfo 1007), processSession closes about a
// third as fast, and either one sometimes stays silent for a minute. The
// failures are per request, so another attempt at once usually succeeds.
const RACING_LANES = 3;
const GUEST_LANES_PER_RETRY = 4;

function emptyUpstream() {
  return Object.assign(new Error(EMPTY_UPSTREAM_ERROR), { code: "empty_upstream" });
}

// Hold frames back until they carry a real answer, so an attempt that is
// refused, empty or a canned failure can be replaced unseen.
async function* usableFrames(frames) {
  let held = [];
  for await (const frame of frames) {
    if (!held) { yield frame; continue; }
    held.push(frame);
    const text = (frame.texts.at(-1) || "").trimStart().toLowerCase();
    if (CANNED_FAILURES.some((canned) => text.startsWith(canned))) {
      throw Object.assign(new Error(`upstream canned failure: ${text.slice(0, 80)}`), { code: "session_retryable" });
    }
    // Text that may still grow into a canned failure ("", "Sorry") waits.
    if (frame.images.length || !CANNED_FAILURES.some((canned) => canned.startsWith(text))) {
      yield* held;
      held = null;
    }
  }
  if (!held) return;
  if (!held.some((frame) => frame.texts.some((text) => text.trim()))) throw emptyUpstream();
  yield* held;
}

async function* laneFrames(cfg, via, turn, info, signal) {
  if (via === "session") {
    yield* processSessionFrames(cfg, turn.prompt, turn.modelId, turn.thinkingLevel, turn.extra, turn.modelHeader, signal);
    return;
  }
  const resp = await httpFetch(getUrl(cfg), {
    method: "POST",
    headers: await buildHeaders(cfg, turn.modelHeader),
    body: await buildRequestBody(cfg, turn.prompt, turn.modelId, turn.thinkingLevel, turn.fileRefs, turn.extra, signal),
    timeoutMs: cfg.request_timeout_sec * 1000,
    socket: cfg.upstream_socket,
    redirect: "manual",
    signal,
  });
  info.status = resp.status;
  info.contentType = resp.headers?.get("content-type") ?? null;
  if (!resp.ok) {
    try { await resp.body?.cancel(); } catch (_) {}
    // A redirect (Google's "unusual traffic" page) or 429 is about the egress
    // IP, not the turn: it repeats for as long as this runner is used.
    const blocked = REDIRECT_STATUSES.has(resp.status) || resp.status === 429;
    throw Object.assign(new Error(`StreamGenerate returned ${resp.status}`), blocked ? { code: "egress_refused" } : {});
  }
  yield* readGeminiFrames(resp, info, signal);
}

/**
 * Frames of the first attempt that produces a usable answer.
 * Guests: a failed attempt is replaced at once, alternating processSession and
 * StreamGenerate, and a silent one is raced by the other transport after
 * HEDGE_DELAY_MS. Signed-in turns stay sequential, because every attempt
 * spends account quota: processSession (twice at most), then StreamGenerate.
 */
async function* generationFrames(cfg, turn, signal) {
  const guest = !cfg.cookie;
  let session = processSessionEligible(cfg, turn.fileRefs, turn.extra);
  let stream = !session || cfg.stream_generate_fallback;
  // While another location is left, moving there beats insisting here.
  let budget = Math.ceil(cfg.retry_attempts * GUEST_LANES_PER_RETRY / (cfg.can_move ? 2 : 1));
  const begun = Date.now();
  let sessionRetried = false, last = "", launched = 0, streamLaunched = 0, failures = 0, refused = false;
  let launchAt = Infinity, winner = null;
  const lanes = new Set();
  const canLaunch = () => !refused && (guest
    ? launched < budget
    : session || (stream && streamLaunched < cfg.retry_attempts));
  const launch = () => {
    last = session && !(stream && last === "session") ? "session" : "stream";
    launched++;
    if (last === "stream") streamLaunched++;
    const abort = new AbortController();
    const info = { status: 200, contentType: null, rawLength: 0, snippet: "" };
    const frames = usableFrames(laneFrames(cfg, last, turn, info, signal ? AbortSignal.any([signal, abort.signal]) : abort.signal));
    const lane = { via: last, abort, info, frames };
    lane.first = frames.next().then(({ value }) => ({ lane, value }), (error) => ({ lane, error }));
    lanes.add(lane);
    // With enough attempts running, add further ones slowly; keep the old ones,
    // which may only be thinking.
    launchAt = guest && cfg.hedge_delay_ms > 0 && (canLaunch() || cfg.can_move)
      ? Date.now() + cfg.hedge_delay_ms * (canLaunch() && lanes.size >= RACING_LANES ? 3 : 1) : Infinity;
  };
  const drop = (lane) => {
    lane.abort.abort();
    void lane.frames.return().catch(() => {});
  };
  try {
    launch();
    // Half of the guest turns Google accepts answer in about 1.5 s, the other
    // half in 5-8 s, at random. Start with two and keep the faster one.
    if (guest && session && cfg.hedge_delay_ms > 0 && canLaunch()) { last = ""; launch(); }
    for (;;) {
      const waits = [...lanes].map((lane) => lane.first);
      let timer;
      if (launchAt < Infinity) waits.push(new Promise((resolve) => { timer = setTimeout(resolve, Math.max(0, launchAt - Date.now())); }));
      const settled = await Promise.race(waits);
      clearTimeout(timer);
      signal?.throwIfAborted();
      if (!settled) {
        // Out of attempts and still silent: the next location is faster.
        if (!canLaunch()) throw new Error("no answer from this location");
        launch();
        continue;
      }
      const { lane, value, error } = settled;
      lanes.delete(lane);
      if (!error) {
        winner = lane;
        turn.info = lane.info;
        log(cfg, `answer via ${lane.via === "session" ? "processSession" : "StreamGenerate"} after ${Date.now() - begun}ms, ${launched} attempts`);
        for (const loser of lanes) drop(loser);
        lanes.clear();
        yield value;
        yield* lane.frames;
        if (lane.via === "stream" && !lane.info.ended) log(cfg, "StreamGenerate answer ended without its end marker");
        return;
      }
      drop(lane);
      if (error.code === "resource_limit") throw error;
      failures++;
      if (guest && session && lane.via === "stream" && ["region_unavailable", "egress_refused"].includes(error.code)) {
        // StreamGenerate stays refused from this egress. processSession may
        // still answer; give it a few tries, then let the 502 move the turn.
        stream = false;
        budget = Math.min(budget, launched + (cfg.can_move ? 3 : 6));
      } else if (error.code === "region_unavailable") refused = true;
      if (lane.via === "session") {
        if (error.code === "session_retryable" && !sessionRetried) { sessionRetried = true; last = ""; }
        else if (!guest || (stream && error.code !== "session_retryable")) session = false;
      }
      const more = canLaunch();
      log(cfg, `${lane.via === "session" ? "processSession" : "StreamGenerate"} attempt ${failures} failed: ${error}`
        + `${error.code === "empty_upstream" && lane.info.snippet ? ` snippet=${JSON.stringify(lane.info.snippet)}` : ""}`);
      if (!more && !lanes.size) {
        turn.info = lane.info;
        // With the fallback off, a 502 moves the turn to the next location.
        if (!stream) error.no_guest_fallback = true;
        throw error;
      }
      const delay = guest
        ? (failures < 3 ? 0 : Math.min(cfg.retry_delay_sec * 1000, 500, 100 * 2 ** (failures - 3)))
        : (lane.via === "session" ? 0 : cfg.retry_delay_sec * 1000);
      if (more) launchAt = Date.now() + delay;
      else if (!(guest && cfg.can_move)) launchAt = Infinity;
      else if (launchAt === Infinity) launchAt = Date.now() + (cfg.hedge_delay_ms || 2500);
    }
  } finally {
    for (const lane of lanes) drop(lane);
    if (winner) await winner.frames.return();
  }
}

// Errors no other attempt or account mode can fix.
function finalFailure(e, signal) {
  return signal?.aborted || e.code === "resource_limit" || e.code === "region_unavailable";
}

/** 非流式生成(带重试)。返回最终的响应文本。 */
async function generateResult(cfg, prompt, modelId, thinkingLevel, extra, fileRefs, modelHeader) {
  const signal = cfg.request_signal;
  let turn;
  try {
    await refreshGeminiBl(cfg, signal);
    for (let round = 1; ; round++) {
      turn = { prompt, modelId, thinkingLevel, extra, fileRefs, modelHeader };
      let lastText = "", actualModel = "", answering = false;
      const images = new Map();
      const conversation = {};
      try {
        for await (const frame of generationFrames(cfg, turn, signal)) {
          answering = true;
          Object.assign(conversation, frame.conversation);
          collectGeneratedImages(images, frame.images);
          if (frame.actualModel) actualModel = frame.actualModel;
          for (const text of frame.texts) if (text.length > lastText.length) lastText = text;
        }
        const { status, contentType, rawLength } = turn.info;
        return { text: cleanText(lastText), images: finishGeneratedImages(images, conversation), actualModel, status, contentType, rawLength };
      } catch (e) {
        // An answer that broke off halfway starts over; nothing was sent yet.
        if (!answering || finalFailure(e, signal) || round >= cfg.retry_attempts) throw e;
        log(cfg, `answer broke off; starting over: ${e}`);
      }
    }
  } catch (e) {
    if (finalFailure(e, signal)) throw e;
    if (cfg.cookie && !cfg.image_generation_only && !e.no_guest_fallback) {
      const reason = String(e?.message || e);
      log(cfg, `authenticated generation failed; falling back to guest: ${reason}`);
      return await generateResult(switchToGuest({ ...cfg }, reason), prompt, modelId, thinkingLevel, extra, fileRefs, modelHeader);
    }
    if (!cfg.cookie && e.code === "empty_upstream") {
      const { status, contentType, rawLength } = turn.info;
      return { text: "", images: [], actualModel: "", status, contentType, rawLength };
    }
    throw e;
  }
}

async function generate(cfg, prompt, modelId, thinkingLevel, extra, fileRefs, modelHeader) {
  return (await generateResult(cfg, prompt, modelId, thinkingLevel, extra, fileRefs, modelHeader)).text;
}

/**
 * 流式生成。每步 yield 一段文本增量(本次新追加的后缀)。
 * 只在尚未 yield 过任何内容时才重试,以避免重复输出。
 */
async function* generateStream(cfg, prompt, modelId, thinkingLevel, extra, fileRefs, onRoute, modelHeader, signal, onImages) {
  signal?.throwIfAborted();
  let yielded = false;
  try {
    await refreshGeminiBl(cfg, signal);
    signal?.throwIfAborted();
    let prevLength = 0, started = false, actualModel = "";
    const images = new Map();
    const conversation = {};
    for await (const frame of generationFrames(cfg, { prompt, modelId, thinkingLevel, extra, fileRefs, modelHeader }, signal)) {
      Object.assign(conversation, frame.conversation);
      collectGeneratedImages(images, frame.images);
      if (frame.actualModel && frame.actualModel !== actualModel) {
        actualModel = frame.actualModel;
        if (onRoute) onRoute(routeMetadata(modelId, actualModel));
      }
      for (const text of frame.texts) {
        if (text.length <= prevLength) continue;
        let delta = stripArtifacts(text.slice(prevLength));
        prevLength = text.length;
        if (!started) delta = delta.replace(/^\s+/, "");
        if (delta) {
          started = true;
          yielded = true;
          yield delta;
        }
      }
    }
    if (images.size) {
      // Image-only turns are successful and must not retry as a guest.
      yielded = true;
      if (onImages) await onImages(finishGeneratedImages(images, conversation));
    }
    if (!yielded) throw emptyUpstream();
  } catch (e) {
    if (yielded || finalFailure(e, signal)) throw e;
    if (cfg.cookie && !e.no_guest_fallback) {
      const reason = String(e?.message || e);
      log(cfg, `authenticated stream failed; falling back to guest: ${reason}`);
      yield* generateStream(switchToGuest({ ...cfg }, reason), prompt, modelId, thinkingLevel, extra, fileRefs, onRoute, modelHeader, signal, onImages);
      return;
    }
    // The API handlers report an empty stream themselves.
    if (e.code !== "empty_upstream") throw e;
  }
}

// ─── 工具调用 / 消息转换 ─────────────────────────────────────────────────────
function shimIsObj(v) {
  return !!v && typeof v === "object" && !Array.isArray(v);
}

function shimXmlEscapeAttr(v) {
  return String(v == null ? "" : v)
    .replace(/&/g, "&amp;")
    .replace(/"/g, "&quot;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

function shimDecodeXmlEntities(v) {
  return String(v == null ? "" : v)
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&");
}

function shimPromptCDATA(v) {
  return `<![CDATA[${String(v == null ? "" : v).replace(/\]\]>/g, "]]]]><![CDATA[>")}]]>`;
}

function shimDecodeCDATA(v) {
  const s = String(v == null ? "" : v).trim();
  const matches = [...s.matchAll(/<!\[CDATA\[([\s\S]*?)\]\]>/g)];
  if (matches.length) return matches.map((m) => m[1] || "").join("");
  return shimDecodeXmlEntities(s);
}

function shimParseJsonTolerant(value) {
  if (typeof value !== "string") return value;
  const trimmed = value.trim();
  if (!trimmed) return {};
  try { return JSON.parse(trimmed); } catch (_) {}
  try {
    return JSON.parse(
      trimmed
        .replace(/(['"])?([a-zA-Z0-9_]+)(['"])?\s*:/g, '"$2":')
        .replace(/:\s*'([^']*)'/g, ':"$1"')
    );
  } catch (_) {
    return undefined;
  }
}

function shimNormalizeToolDefs(tools) {
  const out = [];
  for (const tool of tools || []) {
    if (!tool) continue;
    if (Array.isArray(tool.functionDeclarations)) {
      for (const fn of tool.functionDeclarations) {
        if (!fn || !fn.name) continue;
        out.push({
          name: String(fn.name),
          description: String(fn.description || ""),
          parameters: fn.parameters || fn.parametersJsonSchema || {},
        });
      }
      continue;
    }
    const fn = tool.type === "function" ? (tool.function || tool) : (tool.function || tool);
    const name = fn.name != null ? fn.name : (tool.name || "");
    if (!name) continue;
    out.push({
      name: String(name),
      description: String(fn.description != null ? fn.description : (tool.description || "")),
      parameters: fn.parameters || fn.input_schema || tool.parameters || {},
    });
  }
  return out;
}

function shimBuildToolCallInstructions() {
  return `TOOL CALL FORMAT - FOLLOW EXACTLY:

<|DSML|tool_calls>
  <|DSML|invoke name="TOOL_NAME_HERE">
    <|DSML|parameter name="PARAMETER_NAME"><![CDATA[PARAMETER_VALUE]]></|DSML|parameter>
  </|DSML|invoke>
</|DSML|tool_calls>

RULES:
1) Use one <|DSML|tool_calls> wrapper.
2) Put one or more <|DSML|invoke> entries under that wrapper.
3) Put the tool name in the invoke name attribute.
4) All string values must use <![CDATA[...]]>, especially code, diffs, file contents, paths, names, prompts, and queries.
5) Every top-level argument must be a <|DSML|parameter name="ARG_NAME">...</|DSML|parameter> node.
6) Objects use nested XML elements inside the parameter body. Arrays may repeat <item> children.
7) Numbers, booleans, and null stay plain text.
8) Use only parameter names from the tool schema. Do not invent aliases.
9) Do not emit placeholder, blank, or whitespace-only required parameters.
10) If a required parameter value is unknown, ask the user or answer normally instead of outputting an empty tool call.
11) If you call a tool, output ONLY the DSML block. Do not wrap it in markdown fences.
12) Compatibility note: legacy tool_call/function_call code fences are accepted, but DSML is preferred.`;
}

function shimBuildToolPrompt(toolDefs, toolChoiceInstruction = "") {
  return (
    "# Tool Use\n\n" +
    "You have access to tools that are executed by the user's local environment. " +
    "These tools may read the user's local workspace or perform other local actions after you request them.\n" +
    "Some tools may create or modify local files. If the user asks to change local files and such a tool is available, request the local tool. Do not say you cannot modify local files solely because you are a remote model.\n\n" +
    `Available tools:\n${JSON.stringify(toolDefs, null, 2)}\n\n` +
    shimBuildToolCallInstructions() +
    toolChoiceInstruction
  );
}

function shimFormatPromptParamValue(value) {
  if (typeof value === "string") return shimPromptCDATA(value);
  if (value === null || typeof value === "number" || typeof value === "boolean") return String(value);
  if (Array.isArray(value)) return value.map((v) => `<item>${shimFormatPromptParamValue(v)}</item>`).join("");
  if (shimIsObj(value)) {
    return Object.entries(value).map(([k, v]) => {
      if (/^[A-Za-z_][A-Za-z0-9_.-]*$/.test(k)) return `<${k}>${shimFormatPromptParamValue(v)}</${k}>`;
      return `<field name="${shimXmlEscapeAttr(k)}">${shimFormatPromptParamValue(v)}</field>`;
    }).join("");
  }
  return "";
}

function shimFormatPromptToolCallBlock(name, input) {
  const args = shimIsObj(input) ? input : {};
  let out = `<|DSML|tool_calls><|DSML|invoke name="${shimXmlEscapeAttr(name || "")}">`;
  for (const [key, value] of Object.entries(args)) {
    out += `<|DSML|parameter name="${shimXmlEscapeAttr(key)}">${shimFormatPromptParamValue(value)}</|DSML|parameter>`;
  }
  return out + "</|DSML|invoke></|DSML|tool_calls>";
}

function shimParseTagAttributes(attrs) {
  const out = {};
  const re = /([A-Za-z_:][-A-Za-z0-9_:.]*)\s*=\s*(["'])([\s\S]*?)\2/g;
  let m;
  while ((m = re.exec(String(attrs || ""))) !== null) out[m[1]] = shimDecodeXmlEntities(m[3]);
  return out;
}

function shimNormalizeDSMLToolCallMarkup(text) {
  return String(text || "")
    .replace(/<\s*(\/?)\s*(?:\|DSML\|)?\s*(tool-calls|toolcalls|tool_calls|invoke|parameter)\b([^>]*)>/gi,
      (_m, close, name, rest) => {
        const n = String(name).toLowerCase().replace(/-/g, "_").replace(/^toolcalls$/, "tool_calls");
        return `<${close ? "/" : ""}${n}${rest}>`;
      });
}

function shimFindXmlElementBlocks(text, tag) {
  const blocks = [];
  const re = new RegExp(`<\\s*${tag}\\b([^>]*)>([\\s\\S]*?)<\\s*\\/\\s*${tag}\\s*>`, "gi");
  let m;
  while ((m = re.exec(String(text || ""))) !== null) {
    blocks.push({ attrs: m[1] || "", body: m[2] || "", raw: m[0], start: m.index, end: m.index + m[0].length });
  }
  return blocks;
}

function shimAppendMarkupValue(obj, key, value) {
  if (obj[key] === undefined) obj[key] = value;
  else if (Array.isArray(obj[key])) obj[key].push(value);
  else obj[key] = [obj[key], value];
}

function shimParseMarkupValue(body) {
  const raw = String(body == null ? "" : body).trim();
  if (!raw) return "";
  if (/^<!\[CDATA\[/i.test(raw)) return shimDecodeCDATA(raw);

  const childBlocks = [...raw.matchAll(/<\s*([A-Za-z_][A-Za-z0-9_.-]*|field)\b([^>]*)>([\s\S]*?)<\s*\/\s*\1\s*>/g)];
  if (childBlocks.length) {
    if (childBlocks.every((m) => m[1] === "item")) return childBlocks.map((m) => shimParseMarkupValue(m[3]));
    const obj = {};
    for (const m of childBlocks) {
      const attrs = shimParseTagAttributes(m[2] || "");
      const key = m[1] === "field" ? (attrs.name || "field") : m[1];
      shimAppendMarkupValue(obj, key, shimParseMarkupValue(m[3]));
    }
    return obj;
  }

  const decoded = shimDecodeCDATA(raw).trim();
  if (/^(true|false)$/i.test(decoded)) return /^true$/i.test(decoded);
  if (/^null$/i.test(decoded)) return null;
  if (/^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?$/.test(decoded)) {
    const n = Number(decoded);
    if (Number.isFinite(n)) return n;
  }
  if ((decoded.startsWith("{") && decoded.endsWith("}")) || (decoded.startsWith("[") && decoded.endsWith("]"))) {
    try { return JSON.parse(decoded); } catch (_) {}
  }
  return shimDecodeXmlEntities(decoded);
}

function shimParseDSMLToolCallsDetailed(text) {
  const raw = String(text || "");
  if (!/<\s*(?:\|DSML\|)?\s*(tool_calls|tool-calls|toolcalls|invoke|parameter)\b/i.test(raw)) {
    return { cleanText: raw.trim(), calls: [] };
  }
  let normalized = shimNormalizeDSMLToolCallMarkup(raw);
  let blocks = shimFindXmlElementBlocks(normalized, "tool_calls");
  if (!blocks.length && /<\s*invoke\b/i.test(normalized) && /<\s*\/\s*tool_calls\s*>/i.test(normalized)) {
    normalized = "<tool_calls>" + normalized;
    blocks = shimFindXmlElementBlocks(normalized, "tool_calls");
  }

  const calls = [];
  for (const block of blocks) {
    for (const invoke of shimFindXmlElementBlocks(block.body, "invoke")) {
      const attrs = shimParseTagAttributes(invoke.attrs);
      const name = String(attrs.name || "").trim();
      if (!name) continue;
      const input = {};
      for (const param of shimFindXmlElementBlocks(invoke.body, "parameter")) {
        const pAttrs = shimParseTagAttributes(param.attrs);
        const pName = String(pAttrs.name || "").trim();
        if (!pName) continue;
        shimAppendMarkupValue(input, pName, shimParseMarkupValue(param.body));
      }
      calls.push({ name, input });
    }
  }

  if (!calls.length) return { cleanText: raw.trim(), calls: [] };
  let clean = normalized;
  for (let i = blocks.length - 1; i >= 0; i--) clean = clean.slice(0, blocks[i].start) + clean.slice(blocks[i].end);
  return { cleanText: clean.trim(), calls };
}

function shimExtractToolNames(tools) {
  const names = shimNormalizeToolDefs(tools).map((t) => t.name).filter(Boolean);
  return names.length ? new Set(names) : null;
}

function shimSchemaForTool(name, tools) {
  const found = shimNormalizeToolDefs(tools).find((t) => t.name === name);
  return found && found.parameters && found.parameters.properties ? found.parameters : null;
}

function shimCoerceBySchema(value, schema) {
  if (!schema || value == null) return value;
  const type = Array.isArray(schema.type) ? schema.type[0] : schema.type;
  if (type === "boolean" && typeof value === "string" && /^(true|false)$/i.test(value.trim())) return /^true$/i.test(value.trim());
  if ((type === "number" || type === "integer") && typeof value === "string" && value.trim() !== "") {
    const n = Number(value);
    if (Number.isFinite(n)) return type === "integer" ? Math.trunc(n) : n;
  }
  if ((type === "object" || type === "array") && typeof value === "string") {
    const parsed = shimParseJsonTolerant(value);
    if (parsed !== undefined) return parsed;
  }
  return value;
}

function shimNormalizeCallInput(name, input, tools) {
  const args = shimIsObj(input) ? { ...input } : {};
  const schema = shimSchemaForTool(name, tools);
  if (!schema || !schema.properties) return args;
  for (const [key, propSchema] of Object.entries(schema.properties)) {
    if (args[key] !== undefined) args[key] = shimCoerceBySchema(args[key], propSchema);
  }
  return args;
}

function shimMakeOpenAIToolCall(name, args, tools) {
  const cleanName = String(name || "").trim();
  if (!cleanName) return null;
  return {
    id: `call_${randHex(8)}`,
    type: "function",
    function: {
      name: cleanName,
      arguments: JSON.stringify(shimNormalizeCallInput(cleanName, args, tools)),
    },
  };
}

function shimFilterCallsForTools(calls, tools) {
  const allowed = shimExtractToolNames(tools);
  if (!allowed) return calls;
  return calls.filter((call) => allowed.has(call.function.name));
}

function shimParseLegacyToolCalls(text, tools) {
  const toolCalls = [];
  const patterns = [
    /```tool_call\s*\n([\s\S]*?)\n```/g,
    /```function_call\s*\n([\s\S]*?)\n```/g,
  ];
  let clean = String(text || "");
  for (const re of patterns) {
    for (const m of clean.matchAll(new RegExp(re.source, re.flags))) {
      try {
        const data = JSON.parse(m[1].trim());
        const name = data.name || data.tool_name || (data.function || {}).name;
        const args = data.arguments != null ? data.arguments : (data.args != null ? data.args : (data.input != null ? data.input : {}));
        const call = shimMakeOpenAIToolCall(name, args, tools);
        if (call) toolCalls.push(call);
      } catch (_) {}
    }
    clean = clean.replace(new RegExp(re.source, re.flags), "").trim();
  }
  return [clean, shimFilterCallsForTools(toolCalls, tools)];
}

function shimParseJsonToolEnvelope(text, tools) {
  const source = String(text || "").trim();
  if (!source.startsWith("{") && !source.startsWith("[")) return null;
  const parsed = shimParseJsonTolerant(source);
  if (parsed === undefined) return null;
  const rawCalls = Array.isArray(parsed)
    ? parsed
    : (Array.isArray(parsed.tool_calls) ? parsed.tool_calls : (Array.isArray(parsed.function_calls) ? parsed.function_calls : (parsed.name || parsed.tool_name ? [parsed] : [])));
  const calls = [];
  for (const item of rawCalls) {
    if (!item || typeof item !== "object") continue;
    const fn = item.function && typeof item.function === "object" ? item.function : {};
    const name = item.name || item.tool_name || fn.name || item.function;
    const args = item.input != null ? item.input : (item.arguments != null ? item.arguments : (item.parameters != null ? item.parameters : (fn.arguments != null ? fn.arguments : {})));
    const call = shimMakeOpenAIToolCall(name, args, tools);
    if (call) calls.push(call);
  }
  return calls.length ? ["", shimFilterCallsForTools(calls, tools)] : null;
}

function buildToolChoiceInstruction(toolChoice) {
  if (toolChoice === "none") return "\n\nIMPORTANT: Do NOT call any tools. Respond with text only.";
  if (toolChoice === "required") return "\n\nIMPORTANT: You MUST call at least one tool. Do not respond with text only.";
  if (toolChoice && typeof toolChoice === "object") {
    const fn = (toolChoice.function || {}).name || toolChoice.name || "";
    if (fn) return `\n\nIMPORTANT: You MUST call the tool "${fn}". Do not call other tools.`;
    if (toolChoice.type === "allowed_tools" && Array.isArray(toolChoice.tools) && toolChoice.tools.length) {
      const names = toolChoice.tools
        .map((t) => typeof t === "string" ? t : ((t.function || t).name || ""))
        .filter(Boolean);
      if (names.length) return `\n\nIMPORTANT: You may call only these tools: ${names.map((n) => `"${n}"`).join(", ")}.`;
    }
  }
  return "";
}

/** OpenAI messages -> [promptString, images]。images 恒为 [](不支持图片输入)。 */
function messagesToPrompt(messages, tools, toolChoice) {
  const parts = [];
  const images = [];

  if (tools && toolChoice !== "none") {
    const toolDefs = shimNormalizeToolDefs(tools);
    if (toolDefs.length) {
      const constraint = buildToolChoiceInstruction(toolChoice);
      parts.push(shimBuildToolPrompt(toolDefs, constraint));
    }
  }

  for (const msg of messages) {
    const role = msg.role || "user";
    let content = msg.content != null ? msg.content : "";

    if (Array.isArray(content)) {
      const textParts = [];
      for (const c of content) {
        const t = c && c.type;
        if (t === "text" || t === "input_text") {
          textParts.push(c.text || "");
        } else if (t === "image_url") {
          const u = c.image_url && (c.image_url.url || c.image_url);
          const img = parseImageUrl(typeof u === "string" ? u : "");
          if (img) images.push(img);
        } else if (t === "image") {
          // 兼容 Anthropic 风格 {source:{type:"base64",media_type,data}}
          if (c.source && c.source.data) {
            images.push({ b64: c.source.data, mime: c.source.media_type || "image/png" });
          } else if (c.image_url) {
            const img = parseImageUrl(typeof c.image_url === "string" ? c.image_url : c.image_url.url || "");
            if (img) images.push(img);
          }
        }
      }
      content = textParts.join(" ");
    }

    if (role === "system") {
      parts.push(`[System instruction]: ${content}`);
    } else if (role === "assistant") {
      if (msg.tool_calls) {
        const tcStrs = msg.tool_calls.map((tc) => {
          const fn = tc.function || {};
          return shimFormatPromptToolCallBlock(fn.name || tc.name || "", shimParseJsonTolerant(fn.arguments || "{}") || {});
        });
        parts.push(`[Assistant]: ${content || ""}\n` + tcStrs.join("\n"));
      } else {
        parts.push(`[Assistant]: ${content}`);
      }
    } else if (role === "tool") {
      parts.push(`[Tool result for ${msg.name || ""}]: ${content}`);
    } else {
      parts.push(content ? content : "");
    }
  }

  return [parts.filter((p) => p).join("\n\n"), images];
}

/** 提取 ```tool_call``` 代码块 -> [cleanText, toolCalls]。 */
function parseToolCalls(text, tools) {
  const dsml = shimParseDSMLToolCallsDetailed(text);
  if (dsml.calls.length) {
    const calls = dsml.calls
      .map((call) => shimMakeOpenAIToolCall(call.name, call.input, tools))
      .filter(Boolean);
    return [dsml.cleanText, shimFilterCallsForTools(calls, tools)];
  }

  const [legacyClean, legacyCalls] = shimParseLegacyToolCalls(text, tools);
  if (legacyCalls.length) return [legacyClean, legacyCalls];

  const jsonCalls = shimParseJsonToolEnvelope(String(text || "").trim(), tools);
  if (jsonCalls) return jsonCalls;

  return [String(text || "").trim(), []];
}

// Google native API helpers
function toOpenAIStreamToolCallDeltas(toolCalls) {
  return (toolCalls || []).map((toolCall, index) => ({ index, ...toolCall }));
}

function buildToolPrompt(toolDefs) {
  return shimBuildToolPrompt(toolDefs);
}

function googleToolChoiceInstruction(req) {
  const fc = (req.toolConfig || {}).functionCallingConfig || {};
  const mode = fc.mode || "AUTO";
  const allowed = fc.allowedFunctionNames || [];
  if (mode === "NONE") return "\n\nIMPORTANT: Do NOT call any tools. Respond with text only.";
  if (mode === "ANY") {
    if (allowed.length) {
      const names = allowed.map((n) => `"${n}"`).join(", ");
      return `\n\nIMPORTANT: You MUST call one of these tools: ${names}. Do not respond with text only.`;
    }
    return "\n\nIMPORTANT: You MUST call at least one tool. Do not respond with text only.";
  }
  return "";
}

/** Google 的 contents/tools/systemInstruction -> [promptString, images]。 */
function googleContentsToPrompt(req) {
  const parts = [];
  const images = [];

  const fcMode = ((req.toolConfig || {}).functionCallingConfig || {}).mode || "AUTO";
  const tools = req.tools;
  const toolDefs = [];
  if (tools && fcMode !== "NONE") {
    for (const group of tools) {
      for (const fn of group.functionDeclarations || []) {
        const td = { name: fn.name || "", description: fn.description || "" };
        const params = fn.parameters || fn.parametersJsonSchema;
        if (params) td.parameters = params;
        toolDefs.push(td);
      }
    }
  }

  const sysInst = req.systemInstruction;
  if (sysInst) {
    const sysText = (sysInst.parts || []).filter((p) => p.text).map((p) => p.text).join(" ");
    if (sysText) {
      if (toolDefs.length) {
        parts.push(sysText + "\n\n" + buildToolPrompt(toolDefs) + googleToolChoiceInstruction(req));
      } else {
        parts.push(sysText);
      }
    }
  } else if (toolDefs.length) {
    parts.push(buildToolPrompt(toolDefs) + googleToolChoiceInstruction(req));
  }

  for (const content of req.contents || []) {
    const role = content.role || "user";
    const msgParts = [];
    for (const p of content.parts || []) {
      if (p.text) {
        msgParts.push(p.text);
      } else if (p.inlineData) {
        images.push({ b64: p.inlineData.data, mime: p.inlineData.mimeType || "image/png" });
      } else if (p.functionCall) {
        const fc = p.functionCall;
        msgParts.push(shimFormatPromptToolCallBlock(fc.name, fc.args || {}));
      } else if (p.functionResponse) {
        const fr = p.functionResponse;
        msgParts.push(`[Tool result for ${fr.name || ""}]: ${JSON.stringify(fr.response || {})}`);
      }
    }
    const text = msgParts.join("\n");
    if (role === "model") parts.push(`[Assistant]: ${text}`);
    else parts.push(text);
  }

  return [parts.filter((p) => p).join("\n\n"), images];
}

/** 提取 ```function_call``` 代码块(3 种格式)-> [cleanText, functionCalls]。 */
function parseGoogleFunctionCalls(text, tools) {
  const [openAIClean, openAIToolCalls] = parseToolCalls(text, tools);
  if (openAIToolCalls.length) {
    return [openAIClean, openAIToolCalls.map((tc) => ({
      name: tc.function.name,
      args: shimParseJsonTolerant(tc.function.arguments) || {},
    }))];
  }

  const functionCalls = [];
  const patterns = [
    /```function_call\s*\n([\s\S]*?)\n```/g,
    /(?:^|\n)function_call\s*\n(\{[^`]*?\})/g,
  ];
  let clean = text;
  for (const pat of patterns) {
    for (const m of clean.matchAll(new RegExp(pat.source, pat.flags))) {
      try {
        const data = JSON.parse(m[1].trim());
        if (data && "name" in data) {
          functionCalls.push({ name: data.name, args: data.args != null ? data.args : (data.arguments != null ? data.arguments : {}) });
        }
      } catch (_) { /* 跳过 */ }
    }
    clean = clean.replace(new RegExp(pat.source, pat.flags), "").trim();
  }
  if (!functionCalls.length && clean.trim().startsWith("{")) {
    try {
      const data = JSON.parse(clean.trim());
      if (data && "name" in data && ("args" in data || "arguments" in data)) {
        functionCalls.push({ name: data.name, args: data.args != null ? data.args : data.arguments });
        clean = "";
      }
    } catch (_) { /* skip */ }
  }
  return [clean, functionCalls];
}

// ─── HTTP 辅助函数 ──────────────────────────────────────────────────────────────
// CORS 对所有来源开放——这是 API 代理的常规设定；配合 API_KEYS 鉴权使用。
function corsHeaders() {
  return { "Access-Control-Allow-Origin": "*" };
}

function jsonResponse(data, status = 200, extra = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json", ...corsHeaders(), ...extra },
  });
}

function privateJsonResponse(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "Content-Type": "application/json",
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
    },
  });
}

function parseJson(text) {
  try {
    return JSON.parse(text);
  } catch (_) {
    return null;
  }
}

function headerApiKeyCandidates(request, includeAdmin = false) {
  const h = request.headers;
  const auth = h.get("authorization") || "";
  const bearer = /^Bearer\s+(.+)$/i.exec(auth);
  const candidates = [
    bearer ? bearer[1].trim() : null,
    h.get("x-api-key"),
    h.get("x-goog-api-key"),
    h.get("api-key"),
    h.get("apikey"),
  ];
  if (includeAdmin) candidates.push(h.get("x-admin-key"));
  return candidates.map((key) => typeof key === "string" ? key.trim() : key);
}

// 从多种来源取调用方 key:Bearer / API key headers / ?key=
// (分别兼容 OpenAI 客户端、Anthropic/Gemini 风格与常見代理客戶端)。任一匹配即放行。
function authorized(request, url, cfg) {
  const keys = cfg.api_keys || [];
  if (!keys.length) return true;
  const candidates = [
    ...headerApiKeyCandidates(request),
    url ? url.searchParams.get("key") : null,
  ];
  return candidates.some((k) => k && keys.some((valid) => timingSafeEqual(k, valid)));
}

function adminAuthorized(request, cfg) {
  const keys = cfg.api_keys || [];
  if (!keys.length) return false;
  const candidates = headerApiKeyCandidates(request, true);
  return candidates.some((key) => key && keys.some((valid) => timingSafeEqual(key, valid)));
}

/**
 * 构造一个 SSE 响应,响应体由 `producer(write)` 生成。
 * `await write(str)` 等待客户端读取，避免缓冲区无限增长。
 */
function sseResponse(producer, requestSignal) {
  const encoder = new TextEncoder();
  const { readable, writable } = new TransformStream();
  const writer = writable.getWriter();
  const abort = new AbortController();
  // Across a Durable Object boundary, a quiet response stream may not reject
  // a write until the next upstream chunk. Observe disconnects independently.
  const disconnect = () => {
    abort.abort(requestSignal.reason);
    void writer.abort(requestSignal.reason).catch(() => {});
  };
  requestSignal?.addEventListener("abort", disconnect, { once: true });
  if (requestSignal?.aborted) disconnect();
  // Rejects as soon as the client cancels, including while awaiting upstream I/O.
  void writer.closed.catch(reason => abort.abort(reason));
  void (async () => {
    try {
      abort.signal.throwIfAborted();
      await producer(s => writer.write(encoder.encode(s)), abort.signal);
    } catch (_) {
      // API producers emit their own error events when the client is connected.
    } finally {
      requestSignal?.removeEventListener("abort", disconnect);
      try { await writer.close(); } catch (_) {}
      writer.releaseLock();
    }
  })();
  return new Response(readable, {
    headers: {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache",
      "Connection": "keep-alive",
      ...corsHeaders(),
    },
  });
}

// ─── 处理函数 ──────────────────────────────────────────────────────────────────

// An empty upstream answer is an error (502 / SSE error event), never text in
// the response body, so clients do not take it for a normal reply. Common
// causes: Google treating the Cloudflare egress IP differently, or a stale
// GEMINI_BL; `wrangler tail` shows the upstream status.
const EMPTY_UPSTREAM_ERROR = "upstream Gemini returned an empty response";

// POST /v1/chat/completions
function base64Url(bytes) {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

async function imageLinkKey(cfg) {
  const seed = new TextEncoder().encode("gemini-generated-images-v1\n" + JSON.stringify([...(cfg.api_keys || [])].sort()));
  const digest = await crypto.subtle.digest("SHA-256", seed);
  return crypto.subtle.importKey("raw", digest, "AES-GCM", false, ["encrypt", "decrypt"]);
}

async function completionImages(cfg, images) {
  if (!images?.length) return [];
  if (!cfg.cookie || !cfg.api_keys?.length || !cfg.worker_origin) throw new Error("Generated images require a protected signed-in Worker");
  const key = await imageLinkKey(cfg);
  const session = await cookieSessionKey(cfg);
  const aad = new TextEncoder().encode("gemini-generated-image-v1:" + cfg.worker_origin);
  const expiresAt = Date.now() + IMAGE_LINK_TTL_MS;
  const result = [];
  for (const image of images.slice(0, MAX_GENERATED_IMAGES)) {
    if (!isGeneratedImageUrl(image.url)) continue;
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const payload = new TextEncoder().encode(JSON.stringify({ image, session, expires_at: expiresAt,
      gemini_bl: cfg.gemini_bl, gemini_session_id: cfg.gemini_session_id || "" }));
    if (payload.length > 9000) throw resourceLimit("generated image metadata is too large", 502);
    const encrypted = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv, additionalData: aad }, key, payload));
    const bytes = new Uint8Array(iv.length + encrypted.length);
    bytes.set(iv); bytes.set(encrypted, iv.length);
    result.push({ type: "image_url", image_url: { url: `${cfg.worker_origin}/v1/images/${base64Url(bytes)}` },
      alt: image.alt || "Generated image", expires_at: new Date(expiresAt).toISOString() });
  }
  return result;
}

function imageMarkdown(images) {
  return images.map((image, index) => `\n\n![Generated image ${index + 1}](${image.image_url.url})`).join("");
}

function imageApiModel(models) {
  const upstream = modelNameForCategory(models, 3);
  if (!upstream) return null;
  return {
    id: IMAGE_API_MODEL, object: "model", created: 1700000000, owned_by: "gemini-web-adapter",
    display_name: "Nano Banana Pro",
    description: "Nano Banana Pro · Gemini Web image-only API · uses the account's Pro route",
    supported_endpoints: ["/v1/images/generations"],
    supported_aspect_ratios: ["auto", ...Object.keys(IMAGE_ASPECT_RATIOS)],
    upstream_model: upstream,
  };
}

function encodeImageBase64(bytes) {
  const chunks = [];
  for (let offset = 0; offset < bytes.length; offset += 16384) {
    chunks.push(String.fromCharCode(...bytes.subarray(offset, offset + 16384)));
  }
  return btoa(chunks.join(""));
}

async function handleImageGeneration(req, cfg) {
  const invalid = message => jsonResponse({ error: { code: "invalid_image_request", message } }, 400);
  if (!req || typeof req !== "object" || Array.isArray(req)) return invalid("Provide a JSON image generation request.");
  if (typeof req.prompt !== "string" || !req.prompt.trim()) return invalid("prompt must be a non-empty string.");
  if (req.model !== undefined && req.model !== IMAGE_API_MODEL) return invalid("Use model gemini-nano-banana-pro with /v1/images/generations.");
  const count = req.n ?? 1;
  if (!Number.isInteger(count) || count < 1 || count > 4) return invalid("n must be an integer from 1 to 4.");
  const format = req.response_format ?? "url";
  if (!["url", "b64_json"].includes(format)) return invalid("response_format must be url or b64_json.");
  if (req.stream) return invalid("The image API returns a single image response; stream is not supported.");
  const aspectRatio = req.aspect_ratio ?? "auto";
  if (typeof aspectRatio !== "string" || (aspectRatio !== "auto" && !Object.hasOwn(IMAGE_ASPECT_RATIOS, aspectRatio))) {
    return invalid("aspect_ratio must be auto, 1:1, 9:16, 3:4, 4:3 or 16:9.");
  }
  for (const name of ["size", "quality", "background", "output_format"]) {
    if (req[name] !== undefined && req[name] !== "auto") return invalid(`${name} currently supports only auto; Gemini controls the actual image dimensions and format.`);
  }
  if (!cfg.cookie) return jsonResponse({ error: { code: "image_login_required", message: "Import a valid Gemini login before using the image API." } }, 401);
  const models = await getModelCatalog(cfg);
  const adapter = imageApiModel(models);
  if (!adapter) return jsonResponse({ error: { code: "image_model_unavailable", message: "The current session did not expose a Pro route for the image tool; verify the Cookie and account permissions." } }, 503);
  const model = resolveModel(adapter.upstream_model, cfg.default_model, models);
  const imageCfg = { ...cfg, image_generation_only: true, image_aspect_ratio: aspectRatio, retry_attempts: 1 };
  // Historical native image-tool routing documented in Gemini-API PR #209.
  // Use account-discovered IDs, never the PR's old hard-coded model signature.
  const extra = { ...model.extra, 17: [[1]], 49: IMAGE_TOOL_MODE };
  const data = [];
  let remainingBytes = MAX_IMAGE_API_BYTES;
  try {
    while (data.length < count) {
      cfg.request_signal?.throwIfAborted();
      const result = await generateResult(imageCfg, req.prompt.trim(), model.modeId, model.thinkingLevel, extra, null, model.header);
      if (!result.images?.length) return jsonResponse({ error: {
        code: "image_not_generated", message: "Gemini's image tool returned no generated image; no chat-mode fallback was attempted.",
        provider_message: result.text || null,
      } }, 422);
      const images = result.images.slice(0, count - data.length);
      if (format === "url") {
        for (const image of await completionImages(imageCfg, images)) data.push({ url: image.image_url.url, expires_at: image.expires_at });
      } else {
        for (const image of images) {
          const response = await downloadGeneratedImage(imageCfg, image);
          const bytes = await readLimitedBytes(response, Math.min(MAX_INLINE_IMAGE_BYTES, remainingBytes), 413, cfg.request_signal);
          remainingBytes -= bytes.length;
          data.push({ b64_json: encodeImageBase64(bytes), mime_type: response.headers.get("content-type").split(";")[0] });
        }
      }
    }
    return jsonResponse({ created: nowSec(), model: IMAGE_API_MODEL, upstream_model: adapter.upstream_model,
      image_mode: "tool_14", aspect_ratio: aspectRatio, data });
  } catch (error) {
    if (cfg.request_signal?.aborted) throw error;
    return jsonResponse({ error: { code: error.code || "image_generation_failed",
      message: error.code === "resource_limit" ? error.message : "Gemini image generation or download failed; no chat-mode fallback was attempted." } }, error.status || 502);
  }
}

function isImageProxyRequest(method, path) {
  return ["GET", "HEAD"].includes(method) && /^\/v1\/images\/[A-Za-z0-9_-]{40,14000}$/.test(path);
}

async function decodeImageLink(cfg, token) {
  if (!cfg.cookie || !cfg.api_keys?.length) return null;
  try {
    const binary = atob(token.replace(/-/g, "+").replace(/_/g, "/"));
    const bytes = Uint8Array.from(binary, (char) => char.charCodeAt(0));
    const aad = new TextEncoder().encode("gemini-generated-image-v1:" + cfg.worker_origin);
    const plain = await crypto.subtle.decrypt({ name: "AES-GCM", iv: bytes.slice(0, 12), additionalData: aad },
      await imageLinkKey(cfg), bytes.slice(12));
    const payload = JSON.parse(new TextDecoder().decode(plain));
    if (!Number.isFinite(payload.expires_at) || payload.expires_at <= Date.now()
      || payload.expires_at > Date.now() + IMAGE_LINK_TTL_MS
      || payload.session !== await cookieSessionKey(cfg)
      || !isGeneratedImageUrl(payload.image?.url)) return null;
    return payload;
  } catch (_) { return null; }
}

async function fetchGeneratedImage(cfg, initialUrl, allowTextLinks = false) {
  let url = initialUrl;
  for (let hop = 0; hop < 6; hop++) {
    if (!isGeneratedImageUrl(url)) throw new Error("Invalid generated image host");
    const headers = { "User-Agent": _UA, Origin: "https://gemini.google.com", Referer: "https://gemini.google.com/" };
    const cookie = requestCookieHeader(cfg, url);
    if (cookie) headers.Cookie = cookie;
    const response = await httpFetch(url, { headers, timeoutMs: 30000, socket: cfg.upstream_socket,
      redirect: "manual", signal: cfg.request_signal });
    if (REDIRECT_STATUSES.has(response.status)) {
      const location = response.headers.get("location");
      try { await response.body?.cancel(); } catch (_) {}
      if (!location) throw new Error("Missing image redirect");
      url = new URL(location, url).href;
      continue;
    }
    const mime = (response.headers.get("content-type") || "").split(";")[0].trim().toLowerCase();
    if (response.ok && ["image/png", "image/jpeg", "image/webp", "image/gif", "image/avif"].includes(mime)) return response;
    if (response.ok && allowTextLinks && ["text/plain", "text/html", "application/octet-stream"].includes(mime)) {
      url = (await readLimitedText(response, 8192, 502, cfg.request_signal)).trim();
      continue;
    }
    try { await response.body?.cancel(); } catch (_) {}
    throw new Error(`Generated image download failed (HTTP ${response.status}, ${mime || "no content type"})`);
  }
  throw new Error("Too many image redirects");
}

async function downloadGeneratedImage(cfg, image) {
  // HanaokaYuzu/Gemini-API uses c8o8Fe with these conversation identifiers
  // before following the text URL responses to the original image bytes.
  if (image.cid && image.rid && image.rcid && image.image_id && cfg.xsrf_token) {
    try {
      const payload = [[[null, null, null, [null, null, null, null, null, ""]], [image.image_id, 0],
        null, [19, ""], null, null, null, null, null, ""], [image.rid, image.rcid, image.cid, null, ""], 1, 0, 1];
      const { response, raw } = await executeBatchRpc(cfg, GENERATED_IMAGE_RPC, JSON.stringify(payload));
      if (!response.ok) throw new Error("Image RPC failed");
      const originalUrl = extractRpcPayload(raw, GENERATED_IMAGE_RPC)?.[0];
      if (!isGeneratedImageUrl(originalUrl)) throw new Error("Image RPC returned an invalid URL");
      const url = new URL(originalUrl);
      url.pathname += "=d-I";
      url.searchParams.set("alr", "yes");
      return await fetchGeneratedImage(cfg, url.href, true);
    } catch (error) {
      if (cfg.request_signal?.aborted) throw error;
      log(cfg, `Original image unavailable; downloading the preview instead (${error.message})`);
    }
  }
  const preview = new URL(image.url);
  preview.pathname = preview.pathname.includes("=s1024-rj")
    ? preview.pathname.replace("=s1024-rj", "=s2048-rj")
    : preview.pathname.includes("=s2048-rj") ? preview.pathname : preview.pathname + "=s2048-rj";
  try { return await fetchGeneratedImage(cfg, preview.href); }
  catch (error) {
    if (cfg.request_signal?.aborted || preview.href === image.url) throw error;
    return fetchGeneratedImage(cfg, image.url);
  }
}

async function handleImageProxy(request, cfg, token) {
  const payload = await decodeImageLink(cfg, token);
  if (!payload) return privateJsonResponse({ error: { code: "image_link_invalid", message: "Image link expired or is invalid; generate the image again." } }, 404);
  try {
    // The image RPC belongs to the same generation session/build. A later
    // download request may otherwise reload an older build from CookieStore.
    if (typeof payload.gemini_bl === "string" && /^[A-Za-z0-9][A-Za-z0-9._-]{0,255}$/.test(payload.gemini_bl)) cfg.gemini_bl = payload.gemini_bl;
    if (typeof payload.gemini_session_id === "string") cfg.gemini_session_id = payload.gemini_session_id;
    const upstream = await downloadGeneratedImage(cfg, payload.image);
    const size = Number(upstream.headers.get("content-length"));
    if (size > MAX_IMAGE_BYTES) {
      await upstream.body?.cancel();
      return privateJsonResponse({ error: { code: "image_too_large", message: "Image exceeds 20 MiB." } }, 413);
    }
    const headers = {
      ...corsHeaders(), "Content-Type": upstream.headers.get("content-type"),
      "Cache-Control": "private, max-age=" + Math.max(0, Math.min(300, Math.floor((payload.expires_at - Date.now()) / 1000))),
      "X-Content-Type-Options": "nosniff", "Referrer-Policy": "no-referrer",
      "Content-Security-Policy": "default-src 'none'; sandbox",
    };
    if (request.method === "HEAD") { await upstream.body?.cancel(); return new Response(null, { headers }); }
    if (!upstream.body) throw new Error("Empty image body");
    const reader = upstream.body.getReader();
    const onAbort = () => { void reader.cancel().catch(() => {}); };
    const cleanup = () => cfg.request_signal?.removeEventListener("abort", onAbort);
    cfg.request_signal?.addEventListener("abort", onAbort, { once: true });
    let received = 0;
    const body = new ReadableStream({
      async pull(controller) {
        try {
          cfg.request_signal?.throwIfAborted();
          const { done, value } = await reader.read();
          cfg.request_signal?.throwIfAborted();
          if (done) { cleanup(); controller.close(); reader.releaseLock(); return; }
          received += value.byteLength;
          if (received > MAX_IMAGE_BYTES) throw resourceLimit("image exceeds 20 MiB", 413);
          controller.enqueue(value);
        } catch (error) { cleanup(); await reader.cancel().catch(() => {}); controller.error(error); }
      },
      async cancel(reason) { cleanup(); await reader.cancel(reason).catch(() => {}); },
    }, { highWaterMark: 0 });
    return new Response(body, { headers });
  } catch (error) {
    if (cfg.request_signal?.aborted) throw error;
    log(cfg, `Generated image download failed: ${error.message}`);
    return privateJsonResponse({ error: { code: "image_download_failed", message: "Unable to download the generated image." } }, 502);
  }
}

async function handleChat(req, cfg) {
  const models = await getModelCatalog(cfg);
  const rm = resolveModel(req.model || cfg.default_model, cfg.default_model, models);
  if (rm.error) return jsonResponse({ error: { message: rm.error } }, 400);

  const tools = req.tools;
  const toolChoice = req.tool_choice != null ? req.tool_choice : "auto";
  const [prompt0, images] = messagesToPrompt(req.messages || [], tools, toolChoice);
  const { fileRefs, droppedNote } = await resolveImages(cfg, images);
  const prompt = prompt0 + droppedNote;
  if (!prompt.trim()) return jsonResponse({ error: { message: "empty prompt" } }, 400);

  const stream = req.stream || false;
  const cid = `chatcmpl-${randHex(12)}`;

  if (stream && (!tools?.length || toolChoice === "none")) {
    return sseResponse(async (write, signal) => {
      let got = false;
      let errMsg = "";
      let route = routeMetadata(rm.modeId, "");
      const chunk = (delta, finish) => write(`data: ${JSON.stringify({
        id: cid, object: "chat.completion.chunk", created: nowSec(), model: rm.name,
        ...route,
        choices: [{ index: 0, delta, finish_reason: finish }],
      })}\n\n`);
      try {
        for await (const delta of generateStream(cfg, prompt, rm.modeId, rm.thinkingLevel, rm.extra, fileRefs,
          (meta) => { route = routeMetadata(rm.modeId, meta.upstream_model, rm.label); }, rm.header, signal, async (images) => {
            const attachments = await completionImages(cfg, images);
            if (attachments.length) {
              got = true;
              await chunk({ content: imageMarkdown(attachments), images: attachments }, null);
            }
          })) {
          got = true;
          await chunk({ content: delta }, null);
        }
      } catch (e) {
        errMsg = `upstream error: ${e}`;
      } finally {
        if (!got || errMsg) {
          // OpenAI clients raise on an SSE error event; failure text in the
          // content would reach them as a normal answer.
          const message = errMsg || EMPTY_UPSTREAM_ERROR;
          log(cfg, `chat stream failed${got ? " after partial content" : ""}: ${message}`);
          await write(`data: ${JSON.stringify({ error: { message, type: "upstream_error" } })}\n\n`);
        } else {
          await chunk({}, "stop");
          await write("data: [DONE]\n\n");
        }
      }
    }, cfg.request_signal);
  }

  let result;
  let text;
  try {
    result = await generateResult(cfg, prompt, rm.modeId, rm.thinkingLevel, rm.extra, fileRefs, rm.header);
    text = result.text;
  } catch (e) {
    return jsonResponse({ error: { message: `upstream error: ${e}` } }, 502);
  }

  let toolCalls = null;
  if (tools && text && toolChoice !== "none") {
    const [clean, tc] = parseToolCalls(text, tools);
    text = clean;
    toolCalls = tc.length ? tc : null;
  }
  const attachments = await completionImages(cfg, result.images);
  if (attachments.length) text += imageMarkdown(attachments);
  if (!text && !toolCalls && !attachments.length) {
    log(cfg, `chat produced no content: ${EMPTY_UPSTREAM_ERROR}`);
    return jsonResponse({ error: { message: EMPTY_UPSTREAM_ERROR, type: "upstream_error" } }, 502);
  }
  const msg = { role: "assistant", content: text || null };
  if (attachments.length) msg.images = attachments;
  if (toolCalls) msg.tool_calls = toolCalls;
  const finish = toolCalls ? "tool_calls" : "stop";

  if (stream) {
    return sseResponse(async (write, signal) => {
      const delta = toolCalls
        ? { tool_calls: toOpenAIStreamToolCallDeltas(toolCalls) }
        : { role: "assistant", content: text || "" };
      if (attachments.length) {
        delta.images = attachments;
        if (toolCalls) delta.content = text;
      }
      await write(`data: ${JSON.stringify({
        id: cid, object: "chat.completion.chunk", created: nowSec(), model: rm.name,
        ...routeMetadata(rm.modeId, result.actualModel, rm.label),
        choices: [{ index: 0, delta, finish_reason: finish }],
      })}\n\n`);
      await write("data: [DONE]\n\n");
    }, cfg.request_signal);
  }

  return jsonResponse({
    id: cid, object: "chat.completion", created: nowSec(), model: rm.name,
    ...routeMetadata(rm.modeId, result.actualModel, rm.label),
    choices: [{ index: 0, message: msg, finish_reason: finish }],
    usage: {
      prompt_tokens: tokenEst(prompt),
      completion_tokens: tokenEst(text),
      total_tokens: tokenEst(prompt) + tokenEst(text),
    },
  });
}

// POST /v1/responses(Codex CLI 用)
async function handleResponses(req, cfg) {
  const models = await getModelCatalog(cfg);
  const rm = resolveModel(req.model || cfg.default_model, cfg.default_model, models);
  if (rm.error) return jsonResponse({ error: { message: rm.error } }, 400);

  const inputItems = req.input != null ? req.input : [];
  let tools = req.tools;
  const messages = [];
  if (req.instructions) messages.push({ role: "system", content: req.instructions });

  if (typeof inputItems === "string") {
    messages.push({ role: "user", content: inputItems });
  } else if (Array.isArray(inputItems)) {
    for (const item of inputItems) {
      if (typeof item === "string") {
        messages.push({ role: "user", content: item });
      } else if (item && typeof item === "object") {
        if (item.type === "function_call_output") {
          messages.push({ role: "tool", tool_call_id: item.call_id || "", name: item.name || "", content: item.output || "" });
        } else if (item.role === "assistant" || (item.type === "message" && item.role === "assistant")) {
          const cp = item.content != null ? item.content : [];
          let textAcc = "";
          const tcList = [];
          if (Array.isArray(cp)) {
            for (const c of cp) {
              if (c && typeof c === "object") {
                if (c.type === "output_text") textAcc += c.text || "";
                else if (c.type === "function_call") tcList.push(c);
              }
            }
          } else if (typeof cp === "string") {
            textAcc = cp;
          }
          const m = { role: "assistant", content: textAcc || null };
          if (tcList.length) {
            m.tool_calls = tcList.map((tc, i) => ({
              id: tc.call_id || `call_${i}`, type: "function",
              function: { name: tc.name || "", arguments: tc.arguments || "{}" },
            }));
          }
          messages.push(m);
        } else {
          const role = item.role || "user";
          let content = item.content != null ? item.content : "";
          if (Array.isArray(content)) {
            content = content.filter((c) => c.type === "text" || c.type === "input_text").map((c) => c.text || "").join(" ");
          }
          messages.push({ role, content });
        }
      }
    }
  }

  if (tools) {
    tools = tools.map((t) =>
      t.type === "function" && !("function" in t)
        ? { type: "function", function: { name: t.name, description: t.description || "", parameters: t.parameters || {} } }
        : t
    );
  }

  const toolChoice = req.tool_choice != null ? req.tool_choice : "auto";
  const [prompt0, images] = messagesToPrompt(messages, tools, toolChoice);
  const { fileRefs, droppedNote } = await resolveImages(cfg, images);
  const prompt = prompt0 + droppedNote;
  if (!prompt.trim()) return jsonResponse({ error: { message: "empty input" } }, 400);

  let result;
  let text;
  try {
    result = await generateResult(cfg, prompt, rm.modeId, rm.thinkingLevel, rm.extra, fileRefs, rm.header);
    text = result.text;
  } catch (e) {
    return jsonResponse({ error: { message: `upstream error: ${e}` } }, 502);
  }
  if (!text) {
    log(cfg, `responses produced no content: ${EMPTY_UPSTREAM_ERROR}`);
    return jsonResponse({ error: { message: EMPTY_UPSTREAM_ERROR, type: "upstream_error" } }, 502);
  }

  let toolCalls = null;
  if (tools && text && toolChoice !== "none") {
    const [clean, tc] = parseToolCalls(text, tools);
    text = clean;
    toolCalls = tc.length ? tc : null;
  }

  const rid = `resp_${randHex(16)}`;
  const mid = `msg_${randHex(12)}`;
  const output = [];
  if (toolCalls) {
    for (const tc of toolCalls) {
      output.push({ type: "function_call", id: tc.id, call_id: tc.id, name: tc.function.name, arguments: tc.function.arguments, status: "completed" });
    }
  }
  if (text || !toolCalls) {
    output.push({ type: "message", id: mid, role: "assistant", status: "completed", content: [{ type: "output_text", text: text || "", annotations: [] }] });
  }

  const usage = { input_tokens: tokenEst(prompt), output_tokens: tokenEst(text), total_tokens: tokenEst(prompt) + tokenEst(text) };

  if (req.stream) {
    return sseResponse(async (write, signal) => {
      const route = routeMetadata(rm.modeId, result.actualModel, rm.label);
      await write(`event: response.created\ndata: ${JSON.stringify({ type: "response.created", response: { id: rid, object: "response", status: "in_progress", model: rm.name, ...route, output: [] } })}\n\n`);
      for (const item of output) {
        if (item.type === "function_call") {
          await write(`event: response.function_call_arguments.done\ndata: ${JSON.stringify({ type: "response.function_call_arguments.done", item_id: item.id, call_id: item.call_id, name: item.name, arguments: item.arguments })}\n\n`);
        } else if (item.type === "message") {
          for (const [ci, cp] of item.content.entries()) {
            await write(`event: response.output_text.done\ndata: ${JSON.stringify({ type: "response.output_text.done", item_id: item.id, content_index: ci, text: cp.text })}\n\n`);
          }
        }
      }
      const respObj = { id: rid, object: "response", status: "completed", model: rm.name, ...route, output, usage };
      await write(`event: response.completed\ndata: ${JSON.stringify({ type: "response.completed", response: respObj })}\n\n`);
    }, cfg.request_signal);
  }

  return jsonResponse({ id: rid, object: "response", created_at: nowSec(), status: "completed", model: rm.name, ...routeMetadata(rm.modeId, result.actualModel, rm.label), output, usage });
}

// POST /v1beta/models/{model}:generateContent | :streamGenerateContent
async function handleGoogleGenerate(req, cfg, path, stream) {
  const m = /\/v1beta\/models\/([^:?]+)/.exec(path);
  const models = await getModelCatalog(cfg);
  const rm = resolveModel(m ? m[1] : cfg.default_model, cfg.default_model, models);
  if (rm.error) return jsonResponse({ error: { message: rm.error } }, 400);

  const fcMode = ((req.toolConfig || {}).functionCallingConfig || {}).mode || "AUTO";
  const hasTools = !!req.tools?.length && fcMode !== "NONE";
  const [prompt0, images] = googleContentsToPrompt(req);
  const { fileRefs, droppedNote } = await resolveImages(cfg, images);
  const prompt = prompt0 + droppedNote;
  if (!prompt.trim()) return jsonResponse({ error: { message: "empty content" } }, 400);

  log(cfg, `Google API: model=${rm.name} stream=${stream} tools=${hasTools} prompt_len=${prompt.length}`);

  if (stream && !hasTools) {
    return sseResponse(async (write, signal) => {
      let fullTextLength = 0;
      let failure = "";
      let route = routeMetadata(rm.modeId, "");
      try {
        for await (const delta of generateStream(cfg, prompt, rm.modeId, rm.thinkingLevel, rm.extra, fileRefs, (meta) => { route = routeMetadata(rm.modeId, meta.upstream_model, rm.label); }, rm.header, signal)) {
          if (!delta) continue;
          fullTextLength += delta.length;
          await write(`data: ${JSON.stringify({ candidates: [{ content: { parts: [{ text: delta }], role: "model" }, index: 0 }], modelVersion: rm.name, upstreamModel: route.upstream_model, routeStatus: route.route_status })}\n\n`);
        }
      } catch (e) {
        failure = `upstream error: ${e}`;
      }
      if (failure || !fullTextLength) {
        // Google API error shape instead of a STOP that looks like success.
        const message = failure || EMPTY_UPSTREAM_ERROR;
        log(cfg, `Google API stream failed: ${message}`);
        await write(`data: ${JSON.stringify({ error: { code: 502, message, status: "UNAVAILABLE" } })}\n\n`);
      } else {
        await write(`data: ${JSON.stringify({
          candidates: [{ finishReason: "STOP", index: 0 }],
          usageMetadata: { promptTokenCount: tokenEst(prompt), candidatesTokenCount: Math.floor(fullTextLength / 4), totalTokenCount: tokenEst(prompt) + Math.floor(fullTextLength / 4) },
          modelVersion: rm.name,
          upstreamModel: route.upstream_model,
          routeStatus: route.route_status,
        })}\n\n`);
      }
    }, cfg.request_signal);
  }

  let result;
  let text;
  try {
    result = await generateResult(cfg, prompt, rm.modeId, rm.thinkingLevel, rm.extra, fileRefs, rm.header);
    text = result.text;
  } catch (e) {
    return jsonResponse({ error: { message: `upstream error: ${e}` } }, 502);
  }
  if (!text) {
    log(cfg, `Google API produced no content: ${EMPTY_UPSTREAM_ERROR}`);
    return jsonResponse({ error: { code: 502, message: EMPTY_UPSTREAM_ERROR, status: "UNAVAILABLE" } }, 502);
  }

  const responseParts = [];
  if (hasTools && text) {
    const [clean, fcs] = parseGoogleFunctionCalls(text, req.tools);
    if (fcs.length) {
      if (clean) responseParts.push({ text: clean });
      for (const fc of fcs) responseParts.push({ functionCall: { name: fc.name, args: fc.args } });
    } else {
      responseParts.push({ text });
    }
  } else {
    responseParts.push({ text });
  }

  const responseObj = {
    candidates: [{ content: { parts: responseParts, role: "model" }, finishReason: "STOP", index: 0 }],
    usageMetadata: { promptTokenCount: tokenEst(prompt), candidatesTokenCount: tokenEst(text), totalTokenCount: tokenEst(prompt) + tokenEst(text) },
    modelVersion: rm.name,
    upstreamModel: result.actualModel || null,
    routeStatus: routeStatus(rm.modeId, result.actualModel, rm.label),
  };

  if (stream) {
    return sseResponse(async (write, signal) => { await write(`data: ${JSON.stringify(responseObj)}\n\n`); }, cfg.request_signal);
  }
  return jsonResponse(responseObj);
}

// GET /debug: compare a configured-Cookie Pro request with the same guest request.
function cookieRouteSummary(cfg, proRoute, pageTokenFound) {
  const verified = proRoute && proRoute.route_status === "matched";
  const status = !cfg.cookie
    ? "not_configured"
    : verified
      ? "pro_route_verified"
      : proRoute && proRoute.upstream_model
        ? "configured_but_pro_unavailable"
        : "unverified";
  return {
    configured: !!cfg.cookie,
    page_token_found: !!pageTokenFound,
    status,
    pro_route_verified: !!verified,
    actual_model: proRoute ? proRoute.upstream_model : null,
  };
}

async function probeModelRoute(cfg, name, detailed = false, models = null) {
  models = models || await getModelCatalog(cfg);
  const rm = resolveModel(name, cfg.default_model, models);
  const result = await generateResult(cfg, "Reply with one word: PONG", rm.modeId, rm.thinkingLevel, rm.extra, null, rm.header);
  const metadata = routeMetadata(rm.modeId, result.actualModel, rm.label);
  const route = {
    requested_model: name,
    ...metadata,
    available: metadata.route_status === "matched" || metadata.route_status === "auto",
  };
  return detailed ? {
    ...route,
    status: result.status,
    content_type: result.contentType,
    raw_length: result.rawLength,
    parsed: result.text.slice(0, 160),
  } : route;
}

async function inspectModelRoutes(cfg) {
  const models = await getModelCatalog(cfg);
  await refreshGeminiBl(cfg);
  let pageTokenFound = false;
  if (cfg.cookie) pageTokenFound = !!(await getPageTokens(cfg)).at;
  const pairs = await Promise.all(Object.keys(models).map(async (name) => {
    try {
      return [name, await probeModelRoute(cfg, name, false, models)];
    } catch (e) {
      return [name, { requested_model: name, upstream_model: null, route_status: "unknown", available: false, error: String((e && e.message) || e) }];
    }
  }));
  const routes = Object.fromEntries(pairs);
  const actualModels = [...new Set(Object.values(routes).map((r) => r.upstream_model).filter(Boolean))];
  const proName = modelNameForCategory(models, 3);
  return {
    models,
    routes,
    actual_models: actualModels,
    cookie: cookieRouteSummary(cfg, routes[proName], pageTokenFound),
  };
}

async function handleDebug(cfg) {
  await refreshGeminiBl(cfg);
  let pageTokenFound = false;
  if (cfg.cookie) pageTokenFound = !!(await getPageTokens(cfg)).at;
  const guestCfg = { ...cfg, cookie: "", sapisid: "", auth_user: null, xsrf_token: "" };
  const safeProbe = async (probeCfg) => {
    try {
      const models = await getModelCatalog(probeCfg);
      const name = probeCfg.cookie ? modelNameForCategory(models, 3) : defaultModelName(models);
      return await probeModelRoute(probeCfg, name, true, models);
    } catch (e) {
      return { upstream_model: null, route_status: "unknown", error: String((e && e.message) || e) };
    }
  };

  const [configuredProbe, guestProbe] = await Promise.all([safeProbe(cfg), safeProbe(guestCfg)]);
  return jsonResponse({
    note: "A_configured requests Pro with the configured Cookie and page token; B_guest requests gemini-auto without it. Compare upstream_model and route_status to verify whether Pro was actually granted.",
    bl: cfg.gemini_bl,
    geminiOrigin: cfg.gemini_origin,
    hasCookie: !!cfg.cookie,
    cookie: cookieRouteSummary(cfg, configuredProbe, pageTokenFound),
    socket: { configEnabled: cfg.upstream_socket, available: !!(await resolveConnect()) },
    A_configured: configuredProbe,
    A_bare: configuredProbe,
    B_guest: guestProbe,
  });
}

async function safeModelProbe(cfg, name, detailed = false, models = null) {
  try {
    return await probeModelRoute(cfg, name, detailed, models);
  } catch (e) {
    return {
      requested_model: name,
      upstream_model: null,
      route_status: "unknown",
      available: false,
      error: String((e && e.message) || e),
    };
  }
}

async function handleAdminStatus(cfg, env, url) {
  const verify = parseBool(url.searchParams.get("verify"), false);
  const live = parseBool(url.searchParams.get("live"), false);
  let inspection = null;
  let cookieVerification = null;

  if (live) {
    inspection = await inspectModelRoutes(cfg);
    cookieVerification = inspection.cookie;
  } else if (verify && cfg.cookie) {
    const models = await getModelCatalog(cfg);
    const pageTokenFound = !!(cfg.xsrf_token || (await getPageTokens(cfg)).at);
    const proRoute = await safeModelProbe(cfg, modelNameForCategory(models, 3), true, models);
    cookieVerification = cookieRouteSummary(cfg, proRoute, pageTokenFound);
  }

  return privateJsonResponse({
    status: "ok",
    version: VERSION,
    ...geminiBuildInfo(cfg),
    gemini_origin: cfg.gemini_origin,
    default_model: cfg.default_model,
    socket_enabled: cfg.upstream_socket,
    storage_available: !!cookieStoreStub(env),
    cookie: {
      ...cookieSummary(cfg),
      verification: cookieVerification,
    },
    models: inspection ? Object.entries(inspection.models).map(([id, model]) => ({
      id,
      description: model.desc,
      ...inspection.routes[id],
    })) : undefined,
  });
}

async function readRotationResponse(response, transport) {
  const result = {
    ok: !!response.ok,
    status: Number(response.status) || 0,
    set_cookie_values: getSetCookieValues(response.headers),
    transport,
  };
  try { await response.body?.cancel(); } catch (_) {}
  return result;
}

async function rotateGoogleCookies(cfg) {
  const cookie = requestCookieHeader(
    cfg,
    ROTATE_COOKIES_URL,
    ["__Secure-1PSID", "__Secure-1PSIDTS"],
  ) || cfg.cookie;
  const headers = {
    "Content-Type": "application/json",
    Origin: "https://accounts.google.com",
    Cookie: cookie,
  };
  let nativeResult = null;
  let nativeError = null;
  try {
    const response = await fetch(ROTATE_COOKIES_URL, {
      method: "POST",
      headers,
      body: ROTATE_COOKIES_BODY,
      redirect: "manual",
      signal: timeoutSignal(15000),
    });
    nativeResult = await readRotationResponse(response, "fetch");
    if (nativeResult.status !== 429 && nativeResult.status < 500) return nativeResult;
  } catch (e) {
    nativeError = e;
  }

  if (cfg.upstream_socket) {
    const connect = await resolveConnect();
    if (connect) {
      try {
        const response = await socketHttp(connect, ROTATE_COOKIES_URL, {
          method: "POST",
          headers,
          body: ROTATE_COOKIES_BODY,
          timeoutMs: 15000,
        });
        return await readRotationResponse(response, "socket");
      } catch (e) {
        if (!nativeResult) nativeError = e;
      }
    }
  }
  if (nativeResult) return nativeResult;
  throw nativeError || new Error("RotateCookies transport unavailable");
}

const _rotationLocks = new Map();

async function runCookieRotation(cfg, env, scheduled = false) {
  const sessionKey = await cookieSessionKey(cfg);
  const lockKey = sessionKey || "unknown-session";
  if (_rotationLocks.has(lockKey)) {
    return { ...(await _rotationLocks.get(lockKey)), shared: true };
  }
  const task = (async () => {
    const claim = await claimStoredMaintenance(env, cfg, "rotation", scheduled);
    if (!claim.claimed) return { ...claim, attempted: false };
    try {
      return {
        ...claim,
        attempted: true,
        result: await rotateGoogleCookies(claim.cfg),
      };
    } catch (e) {
      return {
        ...claim,
        attempted: true,
        result: {
          ok: false,
          status: 0,
          set_cookie_values: [],
          transport: null,
          error: String((e && e.message) || e),
        },
      };
    }
  })();
  _rotationLocks.set(lockKey, task);
  try {
    return await task;
  } finally {
    if (_rotationLocks.get(lockKey) === task) _rotationLocks.delete(lockKey);
  }
}

function reauthRequiredResponse(cfg) {
  return privateJsonResponse({
    status: "reauth_required",
    cookie: cookieSummary(cfg),
    changed_cookie_names: [],
    message: "Google 已不接受這份登入態；Worker 無法自行重新登入，請從瀏覽器重新匯入 Cookie。",
  });
}

function cookieJarChangedNames(before, after) {
  const signature = (cookie) => `${cookie.name}\n${cookie.domain}\n${cookie.path}`;
  const left = new Map(normalizeCookieJar(before).map((cookie) => [signature(cookie), JSON.stringify(cookie)]));
  const right = new Map(normalizeCookieJar(after).map((cookie) => [signature(cookie), JSON.stringify(cookie)]));
  const names = new Set();
  for (const cookie of normalizeCookieJar(before)) {
    if (right.get(signature(cookie)) !== JSON.stringify(cookie)) names.add(cookie.name);
  }
  for (const cookie of normalizeCookieJar(after)) {
    if (left.get(signature(cookie)) !== JSON.stringify(cookie)) names.add(cookie.name);
  }
  return [...names];
}

async function handleCookieRefresh(cfg, env, verifyPage = true) {
  if (!cookieStoreStub(env)) {
    return privateJsonResponse({
      error: { message: "COOKIE_STORE 尚未綁定；刷新後的 Cookie 無法持久保存。" },
    }, 503);
  }
  if (!cfg.cookie) {
    return privateJsonResponse({
      error: { message: "尚未設定 Cookie；請先從瀏覽器匯入。" },
    }, 400);
  }

  const scheduled = !verifyPage;
  const originalSessionKey = await cookieSessionKey(cfg);
  let activeCfg = cfg;
  let cookieJar = normalizeCookieJar(cfg.cookie_jar, cfg.cookie);
  let cookie = serializeCookieJar(cookieJar) || cfg.cookie;
  const changedCookieNames = [];
  let ignoredCookieCount = 0;
  let sessionExtended = false;
  let rotation = null;
  const rememberRotation = (merged) => {
    cookieJar = merged.cookie_jar;
    cookie = merged.cookie;
    ignoredCookieCount += merged.ignored_cookie_count;
    for (const name of merged.changed_cookie_names) {
      if (!changedCookieNames.includes(name)) changedCookieNames.push(name);
    }
  };
  const persistPageIssue = async (reason, hardFailure = false) => {
    const checkedAt = new Date(Date.now()).toISOString();
    const usableStatus = hardFailure ? "reauth_required" : "retrying";
    const record = storedAuthRecord(activeCfg, {
      cookie,
      cookie_jar: cookieJar,
      updated_at: activeCfg.cookie_updated_at || checkedAt,
      refresh_checked_at: checkedAt,
      refresh_status: usableStatus,
      refresh_error: reason,
    });
    record.session_key = await cookieSessionKey({ ...applyStoredAuth(activeCfg, record), session_key: null });
    await writeStoredAuth(env, record, originalSessionKey || null, cfg.cookie_updated_at || null);
    const refreshedCfg = applyStoredAuth(activeCfg, record);
    if (hardFailure) return reauthRequiredResponse(refreshedCfg);
    return privateJsonResponse({
      status: "retrying",
      cookie: cookieSummary(refreshedCfg),
      changed_cookie_names: changedCookieNames,
      ignored_cookie_count: ignoredCookieCount,
      message: "Cookie 仍保留；這次無法完成頁面驗證，下一輪會重試。",
    });
  };

  rotation = await runCookieRotation(cfg, env, scheduled);
  activeCfg = rotation.cfg || cfg;
  cookieJar = normalizeCookieJar(activeCfg.cookie_jar, activeCfg.cookie);
  cookie = serializeCookieJar(cookieJar) || activeCfg.cookie;

  if (rotation.shared || (!rotation.attempted && (rotation.reason === "in_progress" || rotation.reason === "session_changed"))) {
    return privateJsonResponse({
      status: "in_progress",
      cookie: cookieSummary(activeCfg),
      changed_cookie_names: [],
      ignored_cookie_count: 0,
      message: "同一份 Cookie 已有刷新工作執行中；本次沒有重複送出請求。",
    });
  }

  if (rotation.attempted) {
    const result = rotation.result;
    const checkedAt = activeCfg.last_rotation_attempt_at || new Date(Date.now()).toISOString();
    log(cfg, `Cookie rotation status=${result.status} transport=${result.transport || "none"} names=${(result.set_cookie_values || []).map((line) => line.split("=")[0]).join(",")}`);
    activeCfg = {
      ...activeCfg,
      rotation_http_status: result.status || null,
      rotation_transport: result.transport || null,
      rotation_error: null,
    };
    if (result.ok) {
      const merged = mergeCookieJar(cookieJar, result.set_cookie_values, ROTATE_COOKIES_URL);
      rememberRotation(merged);
      const rotatedSessionNames = ["__Secure-1PSIDTS", "__Secure-3PSIDTS"];
      sessionExtended = rotatedSessionNames.some((name) => merged.value_changed_cookie_names.includes(name)
        || merged.renewed_cookie_names.includes(name));
      activeCfg = {
        ...activeCfg,
        cookie,
        cookie_jar: cookieJar,
        cookie_updated_at: changedCookieNames.length ? checkedAt : activeCfg.cookie_updated_at,
        cookie_rotated_at: sessionExtended ? checkedAt : activeCfg.cookie_rotated_at,
        cookie_refresh_status: sessionExtended ? "refreshed" : "rotation_ok",
        cookie_refresh_error: null,
        rotation_status: sessionExtended ? "rotated" : "no_change",
      };
    } else {
      const rotationError = result.status ? `rotate_http_${result.status}` : "rotate_network_error";
      activeCfg = {
        ...activeCfg,
        rotation_status: result.status ? `http_${result.status}` : "network_error",
        rotation_error: result.error || rotationError,
      };
      log(cfg, `RotateCookies will retry later: ${rotationError}`);
    }
  } else {
    log(cfg, `Cookie rotation skipped: ${rotation.reason || "unknown"}`);
  }

  if (!verifyPage) {
    if (!rotation.attempted) {
      return privateJsonResponse({
        status: rotation.reason || "skipped",
        cookie: cookieSummary(activeCfg),
        changed_cookie_names: [],
        ignored_cookie_count: 0,
        message: rotation.reason === "not_due" ? "尚未到下一次 Cookie 輪替時間。" : "60 秒內已送過輪替請求，本次略過。",
      });
    }
    const result = rotation.result;
    const checkedAt = activeCfg.last_rotation_attempt_at || new Date(Date.now()).toISOString();
    let refreshStatus = cfg.cookie_refresh_status || "retrying";
    let refreshError = result.status ? `rotate_http_${result.status}` : "rotate_network_error";
    if (result.ok) {
      const previouslyVerified = ["verified", "refreshed", "rotation_ok"].includes(cfg.cookie_refresh_status);
      refreshStatus = sessionExtended ? "refreshed" : (previouslyVerified ? "verified" : "rotation_ok");
      refreshError = null;
    }
    const record = storedAuthRecord(activeCfg, {
      cookie,
      cookie_jar: cookieJar,
      updated_at: changedCookieNames.length ? checkedAt : (cfg.cookie_updated_at || checkedAt),
      refresh_checked_at: checkedAt,
      refresh_status: refreshStatus,
      refresh_error: refreshError,
    });
    record.session_key = await cookieSessionKey({ ...applyStoredAuth(activeCfg, record), session_key: null });
    await writeStoredAuth(env, record, originalSessionKey || null, cfg.cookie_updated_at || null);
    const refreshedCfg = applyStoredAuth(cfg, record);
    return privateJsonResponse({
      status: result.ok ? (sessionExtended ? "refreshed" : "no_rotation") : "retrying",
      cookie: cookieSummary(refreshedCfg),
      changed_cookie_names: changedCookieNames,
      ignored_cookie_count: ignoredCookieCount,
      message: result.ok
        ? (sessionExtended ? "排程已延長登入 session。" : "Google 接受輪替請求；本次沒有更新 PSIDTS，會在下一輪再試。")
        : "輪替暫時失敗；現有 Cookie 未被刪除，會在下一輪重試。",
    });
  }

  let detectedAuthUser = activeCfg.auth_user;
  let pageCfg = { ...activeCfg, cookie, cookie_jar: cookieJar };
  let page;
  try {
    page = await fetchAppPage(pageCfg, await buildAppPageHeaders(pageCfg, cookie));
  } catch (e) {
    log(cfg, `Cookie page validation failed: ${e}`);
    return await persistPageIssue("app_network_error", false);
  }
  let response = page.response;
  let tokens = extractPageTokens(page.html);
  const logPage = (candidateCfg, candidatePage, candidateTokens) => log(cfg, `Cookie page account=${candidateCfg.auth_user ?? "default"} status=${candidatePage.response.status} redirect=${candidatePage.redirect_host || "none"} bytes=${candidatePage.html.length} tokens=${Object.keys(candidateTokens).join(",")} authenticated=${hasAuthenticatedPageMarkers(candidateTokens, candidatePage.html)} signin=${/accounts\.google\.com\/ServiceLogin|gemini\.google\.com\/signin|aria-label=["']Sign in/i.test(candidatePage.html)} title=${JSON.stringify(((/<title[^>]*>([^<]{0,80})/i.exec(candidatePage.html) || [])[1] || ""))} hops=${(candidatePage.hops || []).join(" > ")}`);
  logPage(pageCfg, page, tokens);

  // Browser navigations use Cookie authentication, without an RPC SAPISIDHASH.
  // Gemini-API loads only 1PSID/1PSIDTS from local browsers to avoid mixed
  // Cookie authentication failures. Keep this candidate separate until RPC
  // verification succeeds, and do not carry the old SAPISID into its requests.
  if ((response.ok && !hasAuthenticatedPageMarkers(tokens, page.html)) || [401, 403].includes(response.status)) {
    if (cookieJar.some((item) => item.name === "__Secure-1PSID")) {
      const firstPartyJar = cookieJar.filter((item) => ["__Secure-1PSID", "__Secure-1PSIDTS"].includes(item.name));
      const firstPartyCookie = serializeCookieJar(firstPartyJar);
      for (const socket of [activeCfg.upstream_socket, false].filter((value, i, values) => values.indexOf(value) === i)) {
        const trialCfg = { ...activeCfg, cookie: firstPartyCookie, cookie_jar: firstPartyJar, sapisid: "", upstream_socket: socket };
        const trialHeaders = await buildAppPageHeaders(trialCfg, firstPartyCookie);
        delete trialHeaders.Authorization;
        const trialPage = await fetchAppPage(trialCfg, trialHeaders);
        const trialTokens = extractPageTokens(trialPage.html);
        logPage({ auth_user: `first_party_${socket ? "socket" : "fetch"}` }, trialPage, trialTokens);
        if (trialPage.response.ok && hasAuthenticatedPageMarkers(trialTokens, trialPage.html)) {
          page = trialPage;
          response = trialPage.response;
          tokens = trialTokens;
          pageCfg = trialCfg;
          break;
        }
      }
    }
  }

  if ((!response.ok || !tokens.at) && (activeCfg.auth_user === null || activeCfg.auth_user === undefined || activeCfg.auth_user === "")) {
    for (const authUser of ["0", "1", "2", "3"]) {
      const trialCfg = { ...pageCfg, auth_user: authUser };
      const trialPage = await fetchAppPage(trialCfg, await buildAppPageHeaders(trialCfg, trialCfg.cookie), 30000, 2);
      const trialTokens = extractPageTokens(trialPage.html);
      logPage(trialCfg, trialPage, trialTokens);
      page = trialPage;
      response = trialPage.response;
      tokens = trialTokens;
      if (response.ok && hasAuthenticatedPageMarkers(trialTokens, trialPage.html)) {
        pageCfg = trialCfg;
        detectedAuthUser = authUser;
        break;
      }
    }
  }
  const now = new Date(Date.now()).toISOString();

  // Verification must use the build from this page, not the build stored
  // before navigation. Otherwise a newly discovered build is never saved
  // when Google rejects verification requests carrying the older label.
  if (tokens.bl) applyGeminiBuild(pageCfg, { gemini_bl: tokens.bl, gemini_bl_checked_at: now }, "upstream");

  if (response.ok && !tokens.at && hasAuthenticatedPageMarkers(tokens, page.html)) {
    try {
      const at = await probeXsrfToken(pageCfg, tokens.bl || pageCfg.gemini_bl);
      if (at) tokens.at = at;
    } catch (e) {
      log(cfg, `XSRF probe failed: ${e}`);
    }
  }

  let rpcVerification = null;
  if (response.ok && tokens.at) {
    // A page token can still be issued to a signed-out shell.  Always verify
    // GetUserStatus before recording the Cookie as authenticated.
    rpcVerification = await verifySessionWithRpc(
      { ...pageCfg, cookie_jar: page.cookieJar || pageCfg.cookie_jar },
      tokens.at,
    );
  } else if (response.ok && activeCfg.xsrf_token) {
    rpcVerification = await verifySessionWithRpc(
      { ...pageCfg, cookie_jar: page.cookieJar || pageCfg.cookie_jar },
      activeCfg.xsrf_token,
    );
    if (rpcVerification.valid) tokens.at = activeCfg.xsrf_token;
  }

  // /app -> accounts.google.com/ServiceLogin -> v3/signin means Google treats
  // the Cookie as signed out; the sign-in markup there is not Gemini's.
  const signIn = pageShowsSignIn(page.html)
    || /^\d+ accounts\.google\.com\/(?:ServiceLogin|v\d+\/signin|signin)/.test(page.hops?.at(-1) || "");
  if (!response.ok || !tokens.at || rpcVerification?.valid !== true || signIn) {
    const redirectSuffix = page.redirect_host ? `_to_${page.redirect_host}` : "";
    const reason = signIn
      ? "sign_in_page"
      : !response.ok
        ? `app_${response.status}${redirectSuffix}`
        : !tokens.at
        ? "missing_page_token"
        : (rpcVerification?.error || "get_user_status_unverified");
    const hardFailure = rpcVerification?.valid === false
      || signIn
      || ([401, 403].includes(response.status) && rotation.result?.status === 401);
    return await persistPageIssue(reason, hardFailure);
  }

  const pageJar = normalizeCookieJar(page.cookieJar, pageCfg.cookie);
  for (const name of cookieJarChangedNames(cookieJar, pageJar)) {
    if (!changedCookieNames.includes(name)) changedCookieNames.push(name);
  }
  cookieJar = pageJar;
  cookie = serializeCookieJar(cookieJar) || cookie;
  const pagePsidtsChanged = ["__Secure-1PSIDTS", "__Secure-3PSIDTS"]
    .some((name) => changedCookieNames.includes(name) && cookieJar.some((item) => item.name === name));
  sessionExtended = sessionExtended || pagePsidtsChanged;
  const auth = parseAuthPayload({
    cookie,
    cookie_jar: cookieJar,
    sapisid: pageCfg.sapisid,
    auth_user: detectedAuthUser,
    xsrf_token: tokens.at,
    gemini_bl: tokens.bl || pageCfg.gemini_bl,
  }, true);
  let record = storedAuthRecord({
    ...activeCfg,
    cookie: auth.cookie,
    cookie_jar: auth.cookie_jar,
    sapisid: auth.sapisid,
    auth_user: auth.auth_user,
    xsrf_token: auth.xsrf_token,
    gemini_bl: auth.gemini_bl || activeCfg.gemini_bl,
    gemini_bl_checked_at: tokens.bl ? now : activeCfg.gemini_bl_checked_at,
    gemini_session_id: tokens.session_id || activeCfg.gemini_session_id,
    gemini_language: tokens.language || activeCfg.gemini_language,
  }, {
    ...auth,
    removed_cookie_count: activeCfg.removed_cookie_count || 0,
    updated_at: changedCookieNames.length ? now : (activeCfg.cookie_updated_at || now),
    refreshed_at: now,
    verified_at: now,
    rotated_at: sessionExtended ? now : activeCfg.cookie_rotated_at,
    refresh_checked_at: now,
    refresh_status: sessionExtended ? "refreshed" : "verified",
    refresh_error: null,
    gemini_session_id: tokens.session_id || activeCfg.gemini_session_id || "",
    gemini_language: tokens.language || activeCfg.gemini_language || "en",
  });
  const sessionKey = await cookieSessionKey({ ...applyStoredAuth(activeCfg, record), session_key: null });
  record.session_key = sessionKey;

  let refreshedCfg = applyStoredAuth(activeCfg, record);
  const activity = await syncGeminiActivity(refreshedCfg, false);
  record.last_activity_attempt_at = now;
  record.last_activity_at = activity.ok ? now : record.last_activity_at;
  record.next_activity_at = randomizedNextAt(Date.now(), ACTIVITY_MIN_INTERVAL_MS, ACTIVITY_MAX_INTERVAL_MS);
  record.activity_status = activity.ok ? "ok" : (activity.skipped || "retrying");
  record.activity_error = activity.ok ? null : (activity.error || activity.skipped || "activity_failed");
  await writeStoredAuth(env, record, originalSessionKey || null, cfg.cookie_updated_at || null);

  refreshedCfg = applyStoredAuth(activeCfg, record);
  await invalidateModelCatalog(cfg, refreshedCfg);
  _pageTokens = {
    key: await authCacheKey(refreshedCfg),
    tokens,
    ts: Date.now(),
  };
  const rotated = sessionExtended;
  return privateJsonResponse({
    status: rotated ? "refreshed" : "no_rotation",
    cookie: cookieSummary(refreshedCfg),
    changed_cookie_names: changedCookieNames,
    ignored_cookie_count: ignoredCookieCount,
    message: rotated
      ? `已保存 Google 輪替的 ${changedCookieNames.length} 個 Cookie。`
      : "登入態與 page token 均已驗證；Google 本次未更新 PSIDTS，會在下一輪繼續嘗試。",
  });
}

async function handleCookieImport(request, cfg, env) {
  if (!cookieStoreStub(env)) {
    return privateJsonResponse({
      error: { message: "COOKIE_STORE 尚未綁定；請使用仓库的 wrangler.toml 部署后再匯入。" },
    }, 503);
  }

  let body;
  try {
    body = await request.json();
  } catch (_) {
    return privateJsonResponse({ error: { message: "請提供 JSON 請求" } }, 400);
  }

  try {
    const input = body && Object.prototype.hasOwnProperty.call(body, "auth") ? body.auth : body;
    const auth = parseAuthPayload(input, true);
    const now = new Date(Date.now()).toISOString();
    const sessionKey = await cookieSessionKey({ ...cfg, ...auth, session_key: null });
    const record = {
      ...auth,
      updated_at: now,
      refreshed_at: null,
      verified_at: null,
      rotated_at: null,
      refresh_checked_at: null,
      refresh_status: null,
      refresh_error: null,
      last_rotation_attempt_at: null,
      next_rotation_at: null,
      rotation_status: null,
      rotation_http_status: null,
      rotation_transport: null,
      rotation_error: null,
      last_activity_at: null,
      last_activity_attempt_at: null,
      next_activity_at: null,
      activity_status: null,
      activity_error: null,
      session_key: sessionKey,
    };
    await writeStoredAuth(env, record);
    const importedCfg = applyStoredAuth(cfg, record);
    await invalidateModelCatalog(importedCfg);
    return privateJsonResponse({
      status: "imported",
      cookie: cookieSummary(importedCfg),
      message: "Cookie 已持久匯入；原文不會由管理 API 回傳。",
    });
  } catch (e) {
    return privateJsonResponse({ error: { message: String((e && e.message) || e) } }, 400);
  }
}

async function handleCookieDelete(cfg, env) {
  try {
    await clearStoredAuth(env);
    await invalidateModelCatalog(cfg);
    // Have guest mode ready now instead of at the next Cron run.
    await warmGuest(env).catch((e) => log(cfg, `guest warm-up failed: ${e}`));
    const anonymous = getConfig(env);
    return privateJsonResponse({
      status: "deleted",
      cookie: cookieSummary(anonymous),
      message: "已移除 Durable Object 中的 Cookie；Worker 目前為未登入狀態。",
    });
  } catch (e) {
    return privateJsonResponse({ error: { message: String((e && e.message) || e) } }, 503);
  }
}

function dashboardResponse(cfg) {
  const nonce = randHex(32);
  const boot = JSON.stringify({
    version: VERSION,
    defaultModel: cfg.default_model,
  }).replace(/</g, "\\u003c");

  const html = `<!doctype html>
<html lang="zh-Hant">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <meta name="color-scheme" content="dark">
  <title>GeminiWeb2API · Console</title>
  <link rel="icon" type="image/svg+xml" href="data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 32 32'%3E%3Cdefs%3E%3ClinearGradient id='g' x1='0' y1='0' x2='1' y2='1'%3E%3Cstop offset='0' stop-color='%23fbad41'/%3E%3Cstop offset='1' stop-color='%23f6821f'/%3E%3C/linearGradient%3E%3C/defs%3E%3Cpath d='M16 2 L19.5 12.5 L30 16 L19.5 19.5 L16 30 L12.5 19.5 L2 16 L12.5 12.5 Z' fill='url(%23g)'/%3E%3C/svg%3E">
  <style nonce="${nonce}">
    :root {
      --bg: #0a0e15;
      --panel: #111927;
      --panel-2: #0d1420;
      --line: #1e2c40;
      --line-hi: #31456293;
      --ink: #e7eef8;
      --muted: #8598b3;
      --faint: #71829c;
      --accent: #62b6ff;
      --accent-2: #9a8cff;
      --ok: #3ed598;
      --warn: #f6b95c;
      --err: #ff7373;
      --mono: ui-monospace, SFMono-Regular, "Cascadia Code", Menlo, Consolas, monospace;
      --radius: 14px;
    }
    * { box-sizing: border-box; }
    html, body { margin: 0; }
    body {
      min-width: 340px; min-height: 100vh; color: var(--ink);
      font: 15px/1.55 ui-sans-serif, system-ui, -apple-system, "Segoe UI", "Noto Sans TC", sans-serif;
      background:
        radial-gradient(1100px 500px at 15% -10%, rgba(98, 182, 255, .10), transparent 60%),
        radial-gradient(900px 500px at 90% -20%, rgba(154, 140, 255, .09), transparent 55%),
        var(--bg);
    }
    button, input, textarea, select { font: inherit; color: inherit; }
    button { cursor: pointer; }
    ::selection { background: rgba(98, 182, 255, .3); }

    .top {
      position: sticky; top: 0; z-index: 10;
      display: flex; align-items: center; gap: 18px; flex-wrap: wrap;
      padding: 12px 22px; border-bottom: 1px solid var(--line);
      background: rgba(10, 14, 21, .82); backdrop-filter: blur(12px);
    }
    .brand { display: flex; align-items: center; gap: 11px; }
    .brand .logo { width: 30px; height: 30px; flex: none; }
    .brand strong { font-size: 1rem; letter-spacing: .01em; }
    .brand a { color: inherit; text-decoration: none; }
    .brand a:hover { color: var(--accent); }
    .brand .author { display: inline-flex; align-items: center; gap: 5px; color: var(--muted); font-size: .82rem; }
    .brand .gh { width: 15px; height: 15px; flex: none; }
    .brand .ver {
      font: .75rem var(--mono); color: var(--accent);
      border: 1px solid rgba(98, 182, 255, .35); border-radius: 99px; padding: 1.5px 8px;
      background: rgba(98, 182, 255, .08);
    }
    .tabs { display: flex; gap: 4px; margin-inline: auto; padding: 4px; border: 1px solid var(--line); border-radius: 12px; background: var(--panel-2); }
    .tab {
      border: 0; background: transparent; color: var(--muted);
      padding: 7px 16px; border-radius: 9px; font-weight: 600; font-size: .9rem;
      transition: color .15s, background .15s;
    }
    .tab:hover { color: var(--ink); }
    .tab.active { color: var(--ink); background: linear-gradient(180deg, #1d2b41, #17233595); box-shadow: inset 0 0 0 1px var(--line-hi); }
    .keybox { display: flex; align-items: center; gap: 8px; }
    .keybox input {
      width: clamp(140px, 22vw, 230px); min-height: 36px; padding: 0 12px;
      border: 1px solid var(--line); border-radius: 10px; background: var(--panel-2);
      font-family: var(--mono); font-size: .9rem;
    }
    .keybox input:focus, textarea:focus, select:focus, .prompt input:focus, .cookie-field input:focus { outline: none; border-color: var(--accent); box-shadow: 0 0 0 3px rgba(98, 182, 255, .15); }
    .dot { width: 9px; height: 9px; border-radius: 50%; background: var(--faint); flex: none; box-shadow: 0 0 0 3px rgba(91, 108, 133, .15); }
    .dot.ok   { background: var(--ok);   box-shadow: 0 0 0 3px rgba(62, 213, 152, .16); }
    .dot.warn { background: var(--warn); box-shadow: 0 0 0 3px rgba(246, 185, 92, .16); }
    .dot.err  { background: var(--err);  box-shadow: 0 0 0 3px rgba(255, 115, 115, .16); }

    .btn {
      display: inline-flex; align-items: center; gap: 7px; min-height: 36px; padding: 0 15px;
      border: 1px solid var(--line-hi); border-radius: 10px; background: #16233795;
      color: var(--ink); font-weight: 600; font-size: .9rem;
      transition: filter .15s, transform .05s, border-color .15s;
    }
    .btn:hover { filter: brightness(1.18); border-color: #3f587c; }
    .btn:active { transform: translateY(1px); }
    .btn:disabled { opacity: .5; cursor: progress; filter: none; }
    .btn:focus-visible, .tab:focus-visible, .switch:focus-visible, .model-list button:focus-visible,
    .value-btn:focus-visible, .howto summary:focus-visible {
      outline: 2px solid var(--accent); outline-offset: 2px; border-radius: 6px;
    }
    .sr-only { position: absolute; width: 1px; height: 1px; margin: -1px; padding: 0; overflow: hidden; clip: rect(0 0 0 0); white-space: nowrap; border: 0; }
    .btn.primary {
      border: 0; color: #06121f;
      background: linear-gradient(135deg, var(--accent), var(--accent-2));
    }
    .btn.danger { color: var(--err); border-color: rgba(255, 115, 115, .4); background: rgba(255, 115, 115, .07); }
    .btn.danger.armed { color: #14060a; border-color: var(--err); background: var(--err); }
    .btn.sm { min-height: 30px; padding: 0 11px; font-size: .85rem; border-radius: 8px; }

    main { width: min(1160px, calc(100% - 36px)); margin: 26px auto 60px; }
    .panel { display: none; }
    .panel.active { display: block; animation: rise .22s ease; }
    @keyframes rise { from { opacity: 0; transform: translateY(6px); } to { opacity: 1; transform: none; } }
    .panel-head { display: flex; align-items: center; gap: 14px; flex-wrap: wrap; margin: 4px 2px 18px; }
    .panel-head h1 { margin: 0; font-size: 1.25rem; letter-spacing: .01em; }
    .panel-head p { margin: 0; color: var(--muted); font-size: .9rem; }
    .panel-tools { margin-left: auto; display: flex; align-items: center; gap: 12px; }
    .stamp { color: var(--faint); font-size: .75rem; font-family: var(--mono); }

    .stat-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(250px, 1fr)); gap: 14px; }
    .card {
      border: 1px solid var(--line); border-radius: var(--radius);
      background: linear-gradient(180deg, var(--panel), var(--panel-2));
      padding: 16px 18px;
    }
    .stat header { display: flex; align-items: center; justify-content: space-between; gap: 10px; }
    .stat header span { color: var(--muted); font-size: .75rem; font-weight: 600; letter-spacing: .06em; text-transform: uppercase; }
    .stat .value { margin-top: 9px; font-size: 1.18rem; font-weight: 700; letter-spacing: -.01em; overflow-wrap: anywhere; }
    .stat .value.mono { font-family: var(--mono); font-size: .95rem; font-weight: 600; }
    .value-btn { display: block; width: 100%; border: 0; background: none; padding: 0; text-align: left; color: inherit; cursor: pointer; overflow-wrap: anywhere; }
    .value-btn:hover { color: var(--accent); }
    .stat .sub { margin-top: 5px; color: var(--muted); font-size: .85rem; overflow-wrap: anywhere; }

    .card-head { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; margin-bottom: 12px; }
    .card-head h2 { margin: 0; font-size: 1rem; }
    .chip { font: .75rem var(--mono); color: var(--muted); border: 1px solid var(--line); border-radius: 99px; padding: 2px 9px; background: var(--panel-2); }
    .card-head .btn { margin-left: auto; }

    .model-list { list-style: none; margin: 0; padding: 0; max-height: 340px; overflow: auto; border-top: 1px solid var(--line); }
    .model-list li { display: flex; align-items: baseline; gap: 12px; padding: 9px 4px; border-bottom: 1px solid var(--line); }
    .model-list code { font: 600 .9rem var(--mono); color: var(--accent); flex: none; }
    .model-list span { color: var(--muted); font-size: .85rem; flex: 1; min-width: 120px; overflow-wrap: anywhere; }
    .model-list button { border: 0; background: none; color: var(--faint); font-size: .85rem; padding: 2px 6px; border-radius: 6px; }
    .model-list button:hover { color: var(--ink); background: var(--line); }
    .empty { color: var(--faint); font-size: .9rem; padding: 14px 4px; }

    .baseline { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; margin-top: 14px; color: var(--muted); font-size: .85rem; }
    .baseline code { font: .85rem var(--mono); color: var(--ink); background: var(--panel-2); border: 1px solid var(--line); border-radius: 8px; padding: 3px 10px; }
    .mt { margin-top: 16px; }
    .push-right { margin-left: auto; }

    .grid-2 { display: grid; grid-template-columns: minmax(0, 1.08fr) minmax(0, .92fr); gap: 16px; align-items: start; }
    @media (max-width: 880px) { .grid-2 { grid-template-columns: 1fr; } }
    textarea {
      width: 100%; border: 1px solid var(--line); border-radius: 11px; background: var(--panel-2);
      padding: 11px 13px; resize: vertical; font-family: var(--mono); font-size: .9rem; line-height: 1.5;
    }
    .hint { color: var(--faint); font-size: .85rem; margin: 9px 2px 13px; }
    .hint code { font-family: var(--mono); color: var(--muted); }
    .cookie-field { display: grid; gap: 7px; margin: 16px 0; font-size: .9rem; }
    .cookie-field > span { display: flex; align-items: baseline; gap: 9px; flex-wrap: wrap; }
    .cookie-field code { font-family: var(--mono); }
    .cookie-field small { color: var(--muted); font-size: .8rem; }
    .cookie-field input {
      width: 100%; min-width: 0; min-height: 44px; padding: 10px 13px;
      border: 1px solid var(--line); border-radius: 10px; background: var(--panel-2);
      font-family: var(--mono); font-size: .9rem;
    }
    .actions { display: flex; gap: 9px; flex-wrap: wrap; align-items: center; }
    .actions .danger { margin-left: auto; }
    .howto { margin: 0 0 13px; border: 1px solid var(--line); border-radius: 10px; background: var(--panel-2); font-size: .85rem; }
    .howto summary { padding: 9px 13px; cursor: pointer; color: var(--accent); font-weight: 600; list-style-position: inside; }
    .howto ol { margin: 0; padding: 0 16px 12px 36px; color: var(--muted); display: grid; gap: 6px; }
    .howto code { font-family: var(--mono); color: var(--ink); }
    .note { margin-top: 12px; font-size: .85rem; color: var(--muted); min-height: 1.2em; overflow-wrap: anywhere; }
    .note.bad { color: var(--err); }
    .note.good { color: var(--ok); }

    .kv { display: grid; grid-template-columns: max-content 1fr; gap: 7px 16px; margin: 0; font-size: .9rem; }
    .kv dt { color: var(--muted); }
    .kv dd { margin: 0; font-family: var(--mono); font-size: .85rem; overflow-wrap: anywhere; }
    .kv dd.good { color: var(--ok); }
    .kv dd.bad { color: var(--err); }
    .issues { margin: 12px 0 0; padding: 10px 12px; border: 1px solid rgba(246, 185, 92, .35); border-radius: 10px; background: rgba(246, 185, 92, .07); color: var(--warn); font-size: .85rem; }
    .issues ul { margin: 4px 0 0; padding-left: 18px; }

    .play-bar { display: flex; align-items: center; gap: 12px; flex-wrap: wrap; margin-bottom: 13px; }
    .play-bar label { color: var(--muted); font-size: .85rem; display: inline-flex; align-items: center; gap: 7px; }
    .play-bar [hidden] { display: none; }
    select {
      min-height: 36px; padding: 0 10px; border: 1px solid var(--line); border-radius: 10px;
      background: var(--panel-2); font-family: var(--mono); font-size: .9rem; max-width: 300px;
    }
    .switch { position: relative; width: 36px; height: 20px; appearance: none; border-radius: 99px; background: var(--line); transition: background .15s; cursor: pointer; flex: none; }
    .switch::after { content: ""; position: absolute; top: 2px; left: 2px; width: 16px; height: 16px; border-radius: 50%; background: var(--muted); transition: transform .15s, background .15s; }
    .switch:checked { background: rgba(98, 182, 255, .45); }
    .switch:checked::after { transform: translateX(16px); background: var(--accent); }
    .prompt { display: grid; gap: 10px; }
    .prompt input {
      width: 100%; min-height: 38px; padding: 0 13px; border: 1px solid var(--line);
      border-radius: 11px; background: var(--panel-2); font-family: var(--mono); font-size: .9rem;
    }
    .output {
      margin-top: 16px; border: 1px solid var(--line); border-radius: var(--radius);
      background: var(--panel-2); min-height: 190px; padding: 15px 17px;
      white-space: pre-wrap; overflow-wrap: anywhere; font-size: .95rem; line-height: 1.65;
    }
    .output.idle { color: var(--faint); }
    .generated-images { display: grid; grid-template-columns: repeat(auto-fit, minmax(min(100%, 260px), 1fr)); gap: 16px; white-space: normal; }
    .generated-images:empty { display: none; }
    .generated-images:not(:empty) { margin-top: 16px; }
    .generated-images figure { min-width: 0; margin: 0; }
    .generated-images img { display: block; width: 100%; height: auto; border-radius: 10px; background: var(--panel); }
    .generated-images figcaption { margin-top: 8px; color: var(--muted); font-size: .85rem; }
    .generated-images a { color: var(--accent); text-decoration: underline; }
    .out-meta { margin-top: 9px; color: var(--faint); font: .85rem var(--mono); min-height: 1.2em; }

    #toast {
      position: fixed; left: 50%; bottom: 26px; transform: translate(-50%, 20px);
      padding: 10px 18px; border-radius: 11px; border: 1px solid var(--line-hi);
      background: #172335; color: var(--ink); font-size: .9rem;
      opacity: 0; pointer-events: none; transition: opacity .2s, transform .2s; max-width: 84vw; z-index: 30;
    }
    #toast.show { opacity: 1; transform: translate(-50%, 0); }
    #toast.bad { border-color: rgba(255, 115, 115, .5); color: #ffc2c2; }
    @media (max-width: 760px) {
      .brand { min-width: 0; max-width: 100%; flex-wrap: wrap; row-gap: 8px; }
      .tabs { order: 3; width: 100%; margin: 2px 0 0; }
      .keybox { margin-left: auto; }
    }
  </style>
</head>
<body>
  <header class="top">
    <div class="brand">
      <svg class="logo" viewBox="0 0 32 32" aria-hidden="true">
        <defs><linearGradient id="spark" x1="0" y1="0" x2="1" y2="1">
          <stop offset="0" stop-color="#fbad41"/><stop offset="1" stop-color="#f6821f"/>
        </linearGradient></defs>
        <path d="M16 2 L19.5 12.5 L30 16 L19.5 19.5 L16 30 L12.5 19.5 L2 16 L12.5 12.5 Z" fill="url(#spark)"/>
      </svg>
      <a href="https://github.com/banana2556/gemini2api-cfworker" target="_blank" rel="noopener noreferrer"><strong>GeminiWeb2API</strong></a>
      <a class="author" href="https://github.com/banana2556" target="_blank" rel="noopener noreferrer"><svg class="gh" viewBox="0 0 16 16" aria-hidden="true"><path fill="currentColor" d="M8 .2a8 8 0 0 0-2.5 15.6c.4.1.5-.2.5-.4v-1.4c-2.1.5-2.6-.9-2.6-.9-.3-.8-.8-1-.8-1-.7-.5.1-.5.1-.5.8.1 1.2.8 1.2.8.7 1.2 1.9.9 2.3.7.1-.5.3-.9.5-1.1-1.7-.2-3.5-.9-3.5-3.9 0-.9.3-1.6.8-2.1-.1-.2-.4-1 .1-2.1 0 0 .7-.2 2.2.8a7.4 7.4 0 0 1 4 0c1.5-1 2.2-.8 2.2-.8.4 1.1.2 1.9.1 2.1.5.6.8 1.3.8 2.1 0 3-1.8 3.6-3.5 3.8.3.2.5.7.5 1.4v2.1c0 .2.1.5.5.4A8 8 0 0 0 8 .2Z"/></svg>@banana2556</a>
      <span class="ver" id="ver-chip">v—</span>
    </div>
    <nav class="tabs" role="tablist" aria-label="主要區域">
      <button class="tab active" data-tab="info" role="tab" aria-selected="true" aria-controls="panel-info">資訊面板</button>
      <button class="tab" data-tab="import" role="tab" aria-selected="false" aria-controls="panel-import" tabindex="-1">匯入面板</button>
      <button class="tab" data-tab="play" role="tab" aria-selected="false" aria-controls="panel-play" tabindex="-1">Playground</button>
    </nav>
    <div class="keybox">
      <span class="dot" id="conn-dot" title="連線狀態" aria-hidden="true"></span>
      <span class="sr-only" id="conn-text" role="status">尚未連線</span>
      <input id="api-key" type="password" placeholder="API Key" autocomplete="off" aria-label="API Key">
      <button class="btn primary" id="connect">連線</button>
    </div>
  </header>

  <main>
    <section class="panel active" id="panel-info" role="tabpanel">
      <div class="panel-head">
        <h1>資訊面板</h1>
        <p>Worker、排程與 Cookie 的即時狀態總覽。</p>
        <div class="panel-tools">
          <span class="stamp" id="info-stamp"></span>
          <button class="btn sm" id="refresh-info">重新整理</button>
        </div>
      </div>

      <div class="stat-grid">
        <article class="card stat" id="stat-worker">
          <header><span>Worker 狀態</span><i class="dot"></i></header>
          <div class="value">—</div><div class="sub">正在偵測…</div>
        </article>
        <article class="card stat" id="stat-cron">
          <header><span>Cron 運行狀態</span><i class="dot"></i></header>
          <div class="value">—</div><div class="sub">—</div>
        </article>
        <article class="card stat" id="stat-do">
          <header><span>Durable Object</span><i class="dot"></i></header>
          <div class="value">—</div><div class="sub">—</div>
        </article>
        <article class="card stat" id="stat-cookie">
          <header><span>Cookie 狀態</span><i class="dot"></i></header>
          <div class="value">—</div><div class="sub">—</div>
        </article>
        <article class="card stat" id="stat-build">
          <header><span>Gemini Build</span><i class="dot"></i></header>
          <button type="button" class="value mono value-btn" id="build-value" title="點擊複製" aria-label="複製 Gemini Build 字串">—</button><div class="sub">—</div>
        </article>
        <article class="card stat" id="stat-version">
          <header><span>版本</span><i class="dot"></i></header>
          <div class="value mono">—</div><div class="sub">gemini2api-cfworker</div>
        </article>
      </div>

      <div class="card mt">
        <div class="card-head">
          <h2>模型列表</h2>
          <span class="chip" id="model-count">0 個</span>
          <button class="btn sm" id="refresh-models">重新整理目錄</button>
        </div>
        <ul class="model-list" id="model-list"><li class="empty">尚未載入模型。</li></ul>
        <div class="baseline">
          API Base URL <code id="base-url">—</code>
          <button class="btn sm" id="copy-base">複製</button>
        </div>
      </div>
    </section>

    <section class="panel" id="panel-import" role="tabpanel">
      <div class="panel-head">
        <h1>匯入面板</h1>
        <p>填入 Gemini 的登入值，匯入後即可驗證帳號。</p>
      </div>
      <div class="grid-2">
        <div class="card">
          <div class="card-head"><h2>匯入 Cookie</h2></div>
          <details class="howto">
            <summary>如何取得這兩個值？</summary>
            <ol>
              <li>使用 Firefox 登入 <code>gemini.google.com</code>。</li>
              <li>按 F12 →「儲存空間」→「Cookie」，選取 Gemini 或 Google 對應的網域。</li>
              <li>找到 <code>__Secure-1PSID</code>，複製「值」欄位的完整內容，貼到第一格。</li>
              <li>找到 <code>__Secure-1PSIDTS</code>，複製完整值貼到第二格；找不到時可留空。</li>
              <li>若兩個值驗證失敗（Google 現在通常需要完整 Cookie）：在 Gemini 頁面按 F12 →「網路」並重新整理，點 <code>app</code> 請求，把請求標頭裡<strong>每一行</strong> <code>cookie:</code> 都複製起來貼到第一格（Chrome 會拆成好幾行）。</li>
            </ol>
          </details>
          <form id="cookie-import-form">
          <label class="cookie-field" for="import-1psid">
            <span><code>__Secure-1PSID</code><small>必填</small></span>
            <input id="import-1psid" type="password" required autocomplete="off" autocapitalize="none" spellcheck="false" aria-describedby="import-hint" placeholder="貼上 __Secure-1PSID 的值，或整串 Cookie">
          </label>
          <label class="cookie-field" for="import-1psidts">
            <span><code>__Secure-1PSIDTS</code><small>選填</small></span>
            <input id="import-1psidts" type="password" autocomplete="off" autocapitalize="none" spellcheck="false" aria-describedby="import-hint" placeholder="貼上 __Secure-1PSIDTS 的值；沒有可留空">
          </label>
          <p class="hint" id="import-hint">貼上兩個「值」即可；也可在第一格貼整串 Cookie（含 SID、SAPISID 等）。</p>
          <div class="actions">
            <button class="btn primary" id="do-import" type="submit">匯入並驗證</button>
            <button class="btn" id="do-refresh" type="button">手動重新整理</button>
            <button class="btn danger" id="do-delete" type="button">清除 Cookie</button>
          </div>
          </form>
          <p class="note" id="import-note" role="status"></p>
        </div>
        <div class="card">
          <div class="card-head">
            <h2>Cookie 資訊</h2>
            <button class="btn sm" id="reload-cookie">重新讀取</button>
          </div>
          <dl class="kv" id="cookie-kv"><dt>狀態</dt><dd>尚未載入（需要 API Key）</dd></dl>
          <p class="hint">保存期限是瀏覽器可保留 Cookie 的時間；Google 仍可能提前讓登入失效。</p>
          <div class="issues" id="cookie-issues" hidden></div>
        </div>
      </div>
    </section>

    <section class="panel" id="panel-play" role="tabpanel">
      <div class="panel-head">
        <h1>Playground</h1>
        <p>測試端點：<code id="play-endpoint">/v1/chat/completions</code></p>
      </div>
      <div class="card">
        <div class="play-bar">
          <label>模型
            <select id="play-model"><option value="">（尚未載入）</option></select>
          </label>
          <label id="play-aspect-control" hidden>圖片比例
            <select id="play-aspect-ratio">
              <option value="auto">自動</option>
              <option value="1:1">1:1 · 正方形</option>
              <option value="9:16">9:16 · 直式</option>
              <option value="3:4">3:4 · 直式</option>
              <option value="4:3">4:3 · 橫式</option>
              <option value="16:9">16:9 · 橫式</option>
            </select>
          </label>
          <label><input type="checkbox" class="switch" id="play-stream" checked><span id="play-stream-label">串流輸出</span></label>
          <button class="btn primary push-right" id="play-send">送出（Ctrl+Enter）</button>
        </div>
        <div class="prompt">
          <input id="play-system" aria-label="System prompt（選填）" placeholder="System prompt（選填）" spellcheck="false">
          <textarea id="play-input" rows="5" spellcheck="false" aria-label="訊息內容" placeholder="輸入訊息，或明確要求「生成一張圖片」…"></textarea>
        </div>
        <p class="hint" id="play-mode-hint">生成圖片需登入帳號有相應權限；圖片連結有效一小時，請及時下載保存。</p>
        <div class="output idle" id="play-output" aria-live="polite"><div id="play-text">回應會顯示在這裡。</div><div class="generated-images" id="play-images"></div></div>
        <div class="out-meta" id="play-meta"></div>
      </div>
    </section>
  </main>

  <div id="toast" role="status"></div>

  <script nonce="${nonce}">
    "use strict";
    var BOOT = ${boot};
    var KEY_STORE = "gemini-worker-api-key";
    var state = { key: "", models: [], buildRank: -1, buildCheckedAt: 0 };
    try { state.key = sessionStorage.getItem(KEY_STORE) || ""; } catch (_) {}

    function $(id) { return document.getElementById(id); }
    function headersFor(json) {
      var h = {};
      if (json) h["Content-Type"] = "application/json";
      if (state.key) { h["x-api-key"] = state.key; h["Authorization"] = "Bearer " + state.key; }
      return h;
    }
    async function api(path, opts) {
      var res = await fetch(path, opts || { headers: headersFor(false) });
      var data = null;
      try { data = await res.json(); } catch (_) {}
      if (!res.ok) {
        var msg = (data && data.error && (data.error.message || data.error.code)) || ("HTTP " + res.status);
        var err = new Error(msg); err.status = res.status; throw err;
      }
      return data;
    }

    var toastTimer = null;
    function toast(msg, bad) {
      var t = $("toast");
      t.textContent = msg;
      t.className = bad ? "show bad" : "show";
      clearTimeout(toastTimer);
      toastTimer = setTimeout(function () { t.className = ""; }, 3200);
    }
    function busy(btn, on) {
      if (!btn.dataset.label) btn.dataset.label = btn.textContent;
      btn.disabled = on;
      btn.textContent = on ? "處理中…" : btn.dataset.label;
    }
    async function copyText(value, label) {
      try { await navigator.clipboard.writeText(value); toast(label + " 已複製"); }
      catch (_) { toast("無法存取剪貼簿，請手動複製", true); }
    }
    function fmtTime(iso) {
      if (!iso) return "—";
      var d = new Date(iso);
      return isNaN(d) ? String(iso) : d.toLocaleString();
    }
    function fmtAgo(iso) {
      if (!iso) return null;
      var ms = Date.now() - new Date(iso).getTime();
      if (isNaN(ms)) return null;
      if (ms < 0) ms = 0;
      var m = Math.floor(ms / 60000);
      if (m < 1) return "剛剛";
      if (m < 60) return m + " 分鐘前";
      var h = Math.floor(m / 60);
      if (h < 24) return h + " 小時前";
      return Math.floor(h / 24) + " 天前";
    }
    function setStat(id, tone, value, sub) {
      var card = $(id);
      card.querySelector(".dot").className = "dot" + (tone ? " " + tone : "");
      var v = card.querySelector(".value");
      if (!v.id) v.textContent = value;
      var s = card.querySelector(".sub");
      if (sub !== undefined) s.textContent = sub;
      return v;
    }

    // ── 分頁切換（含 ARIA tab 鍵盤模式）──
    var tabs = Array.prototype.slice.call(document.querySelectorAll(".tab"));
    function activateTab(tab, focus) {
      tabs.forEach(function (t) {
        var on = t === tab;
        t.classList.toggle("active", on);
        t.setAttribute("aria-selected", on ? "true" : "false");
        t.tabIndex = on ? 0 : -1;
      });
      document.querySelectorAll(".panel").forEach(function (p) {
        p.classList.toggle("active", p.id === "panel-" + tab.dataset.tab);
      });
      if (focus) tab.focus();
    }
    tabs.forEach(function (tab, i) {
      tab.addEventListener("click", function () { activateTab(tab, false); });
      tab.addEventListener("keydown", function (e) {
        var next = null;
        if (e.key === "ArrowRight") next = tabs[(i + 1) % tabs.length];
        else if (e.key === "ArrowLeft") next = tabs[(i - 1 + tabs.length) % tabs.length];
        else if (e.key === "Home") next = tabs[0];
        else if (e.key === "End") next = tabs[tabs.length - 1];
        if (next) { e.preventDefault(); activateTab(next, true); }
      });
    });

    // ── 資訊面板 ──
    function renderGeminiBuild(data) {
      var bl = data.gemini_bl || "";
      if (!bl) return;
      var source = data.gemini_bl_source || "configured";
      var rank = source === "upstream" || source === "cache" ? 3 : source === "stored" ? 2 : source === "stale" ? 1 : 0;
      var checkedAt = Date.parse(data.gemini_bl_checked_at || "") || 0;
      if (rank < state.buildRank || (rank === state.buildRank && checkedAt < state.buildCheckedAt)) return;
      state.buildRank = rank;
      state.buildCheckedAt = checkedAt;
      $("build-value").textContent = bl;
      $("build-value").dataset.full = bl;
      var label = source === "upstream" ? "帳號上游查詢" : source === "cache" ? "帳號查詢快取"
        : source === "stored" ? "上次帳號驗證" : source === "stale" ? "舊快取，等待重新查詢" : "設定備援值，尚未查詢帳號上游";
      if (checkedAt) label += " · " + fmtTime(data.gemini_bl_checked_at);
      setStat("stat-build", rank >= 2 ? "ok" : "warn", "", label + "（點擊值可複製）");
    }

    async function loadHealth() {
      try {
        var h = await api("/health");
        setStat("stat-worker", "ok", "運作中", "健康檢查 /health 正常");
        setStat("stat-version", "ok", h.version || BOOT.version, "gemini2api-cfworker");
        $("ver-chip").textContent = "v" + (h.version || BOOT.version || "?");
        renderGeminiBuild(h);
        $("conn-dot").className = "dot ok";
        $("conn-text").textContent = state.key ? "已連線" : "服務正常，尚未輸入 API Key";
        return true;
      } catch (e) {
        setStat("stat-worker", "err", "離線", "健康檢查失敗：" + e.message);
        if (state.buildRank < 2) {
          setStat("stat-build", "err", "", "無法取得");
          $("build-value").textContent = "—";
        }
        $("conn-dot").className = "dot err";
        $("conn-text").textContent = "連線失敗：" + e.message;
        return false;
      }
    }

    function renderCookieKv(cookie) {
      var kv = $("cookie-kv");
      kv.textContent = "";
      if (!cookie) {
        var dt = document.createElement("dt"); dt.textContent = "狀態";
        var dd = document.createElement("dd"); dd.textContent = "尚未載入（需要 API Key）";
        kv.append(dt, dd);
        $("cookie-issues").hidden = true;
        return;
      }
      var yn = function (v) { return v ? "是" : "否"; };
      var rows = [
        ["已設定", yn(cookie.configured), cookie.configured ? "good" : "bad"],
        ["結構檢查", yn(cookie.structurally_valid), cookie.structurally_valid ? "good" : "bad"],
        ["儲存來源", cookie.source || "—"],
        ["匯入時間", fmtTime(cookie.updated_at)],
        ["最後檢查", fmtTime(cookie.refresh_checked_at)],
        ["最近驗證成功", fmtTime(cookie.refreshed_at)],
        ["最近延長 Session", fmtTime(cookie.rotated_at)],
        ["Cookie 保存期限", cookie.expiry_known ? fmtTime(cookie.session_expires_at) : "尚無到期資訊"],
        ["輪替依據", cookie.rotation_policy === "expiry_95_percent" ? "已知有效期間的 95%（" + cookie.rotation_expiry_cookie + "）" : cookie.rotation_policy === "retry" ? "輪替重試，每 10 分鐘" : "期限未知，每 10 分鐘"],
        ["下次輪替", fmtTime(cookie.next_rotation_at)],
        ["輪替傳輸", cookie.rotation_transport || "—"],
        ["上次刷新結果", cookie.refresh_status === "rotation_ok" ? "輪替成功，等待頁面驗證" : cookie.refresh_status === "retrying" ? "暫時失敗，將重試" : cookie.refresh_status === "verified" ? "登入有效" : cookie.refresh_status || "—", cookie.refresh_status === "reauth_required" ? "bad" : ""],
        ["刷新錯誤", cookie.refresh_error || "—", cookie.refresh_error ? "bad" : ""],
        ["Cookie 數量", (cookie.cookie_count != null ? cookie.cookie_count : "—") + (cookie.removed_cookie_count ? "（已過濾 " + cookie.removed_cookie_count + "）" : "")],
        ["大小", cookie.byte_length != null ? cookie.byte_length + " bytes" : "—"],
        ["SAPISID（選填）", cookie.sapisid_present ? "已提供" : "未提供，使用 Cookie 驗證"],
        ["Session Cookie", cookie.session_cookie || "—"],
        ["PSIDTS 可輪替 Cookie", cookie.psidts_present ? (cookie.psidts_cookie_names || []).join(", ") : "未提供"],
        ["XSRF Token", yn(cookie.xsrf_token_present)],
        ["Auth User", cookie.auth_user != null && cookie.auth_user !== "" ? String(cookie.auth_user) : "—"],
      ];
      rows.forEach(function (row) {
        var dt = document.createElement("dt"); dt.textContent = row[0];
        var dd = document.createElement("dd"); dd.textContent = row[1];
        if (row[2]) dd.className = row[2];
        kv.append(dt, dd);
      });
      var box = $("cookie-issues");
      var issues = cookie.issues || [];
      if (issues.length) {
        box.textContent = "";
        var head = document.createElement("strong"); head.textContent = "偵測到問題";
        var ul = document.createElement("ul");
        issues.forEach(function (msg) {
          var li = document.createElement("li"); li.textContent = String(msg); ul.append(li);
        });
        box.append(head, ul);
        box.hidden = false;
      } else {
        box.hidden = true;
      }
    }

    function applyAdmin(data) {
      renderGeminiBuild(data);
      var cookie = data.cookie || {};
      setStat("stat-do", data.storage_available ? "ok" : "err",
        data.storage_available ? "運作中" : "無法使用",
        "CookieStore（SQLite DO）· 來源：" + (cookie.source || "無"));

      if (!cookie.configured) {
        setStat("stat-cookie", "warn", "未設定", "尚未匯入 Cookie，僅能使用訪客路由");
        setStat("stat-cron", "idle", "待命", "每分鐘檢查排程，目前沒有可重新整理的 Cookie");
      } else {
        var healthy = cookie.structurally_valid;
        var rejected = cookie.refresh_status === "reauth_required";
        setStat("stat-cookie", rejected ? "err" : "warn",
          rejected ? "需要重匯入" : healthy ? "格式正常" : "格式異常",
          (cookie.session_cookie || "無 session") + " · " + (cookie.cookie_count || 0) + " 條" +
          ((cookie.issues || []).length ? " · " + cookie.issues.length + " 項問題" : "") + " · 即時登入狀態請手動刷新");
        var checkedAgo = fmtAgo(cookie.refresh_checked_at);
        if (!cookie.refresh_checked_at) {
          setStat("stat-cron", "warn", "尚未檢查", "每分鐘檢查排程 · 已知期限在 95% 時輪替，期限未知時每 10 分鐘輪替");
        } else if (cookie.refresh_status === "reauth_required") {
          setStat("stat-cron", "err", "需要重匯入",
            "排程最後檢查：" + checkedAgo + " · Google 已明確拒絕這份 Cookie");
        } else if (cookie.refresh_status === "retrying") {
          setStat("stat-cron", "warn", "等待重試",
            "最後檢查：" + checkedAgo + " · 現有 Cookie 已保留");
        } else {
          var dueAt = Date.parse(cookie.next_rotation_at || "");
          var overdue = Number.isFinite(dueAt) && Date.now() - dueAt > 30 * 60000;
          setStat("stat-cron", overdue ? "warn" : "ok", overdue ? "已逾期" : "正常",
            overdue ? "輪替時間已過；請按「手動重新整理」檢查登入狀態"
              : "下次輪替：" + fmtTime(cookie.next_rotation_at) + " · 每分鐘檢查排程");
        }
      }
      renderCookieKv(data.cookie || null);
    }

    async function loadAdmin() {
      if (!state.key) {
        setStat("stat-cron", "idle", "需要 API Key", "輸入管理金鑰後可查看排程狀態");
        setStat("stat-do", "idle", "需要 API Key", "輸入管理金鑰後可查看儲存狀態");
        setStat("stat-cookie", "idle", "需要 API Key", "輸入管理金鑰後可查看 Cookie 狀態");
        renderCookieKv(null);
        return;
      }
      try {
        applyAdmin(await api("/admin/status"));
      } catch (e) {
        var msg = e.status === 401 ? "API 金鑰無效" : e.message;
        setStat("stat-cron", "err", "讀取失敗", msg);
        setStat("stat-do", "err", "讀取失敗", msg);
        setStat("stat-cookie", "err", "讀取失敗", msg);
        throw e;
      }
    }

    function renderModels(models) {
      state.models = models || [];
      $("model-count").textContent = state.models.length + " 個";
      var list = $("model-list");
      list.textContent = "";
      if (!state.models.length) {
        var li = document.createElement("li");
        li.className = "empty";
        li.textContent = state.key ? "目前沒有可用模型。" : "輸入 API Key 並連線後載入模型。";
        list.append(li);
      } else {
        state.models.forEach(function (m) {
          var li = document.createElement("li");
          var code = document.createElement("code"); code.textContent = m.id;
          var desc = document.createElement("span"); desc.textContent = m.description || "";
          var btn = document.createElement("button"); btn.type = "button"; btn.textContent = "複製";
          btn.addEventListener("click", function () { copyText(m.id, "模型 ID"); });
          li.append(code, desc, btn);
          list.append(li);
        });
      }
      var sel = $("play-model");
      var prev = sel.value || BOOT.defaultModel || "";
      sel.textContent = "";
      if (!state.models.length) {
        var opt = document.createElement("option");
        opt.value = ""; opt.textContent = "（尚未載入）";
        sel.append(opt);
      } else {
        state.models.forEach(function (m) {
          var opt = document.createElement("option");
          opt.value = m.id; opt.textContent = m.id;
          sel.append(opt);
        });
        if (prev && state.models.some(function (m) { return m.id === prev; })) sel.value = prev;
      }
      syncPlayMode();
    }

    async function loadModels(force) {
      var data = await api("/v1/models" + (force ? "?refresh=1" : ""));
      renderGeminiBuild(data || {});
      renderModels((data && data.data) || []);
    }

    async function refreshAll(quiet, force) {
      var jobs = [loadHealth()];
      jobs.push(loadAdmin().catch(function (e) { if (!quiet) toast(e.message, true); }));
      jobs.push(loadModels(!!force).catch(function (e) {
        if (!quiet && state.key) toast("模型載入失敗：" + e.message, true);
      }));
      await Promise.all(jobs);
      $("info-stamp").textContent = "更新於 " + new Date().toLocaleTimeString();
    }

    // ── 匯入面板 ──
    function importNote(msg, bad) {
      var note = $("import-note");
      note.textContent = msg || "";
      note.className = "note" + (msg ? (bad ? " bad" : " good") : "");
    }
    async function importAction(btn, run) {
      if (!state.key) { toast("請先輸入 API Key 並連線", true); return; }
      busy(btn, true);
      try {
        var data = await run();
        if (data && data.cookie) renderCookieKv(data.cookie);
        importNote((data && data.message) || "完成（" + ((data && data.status) || "ok") + "）", false);
        await Promise.all([
          loadAdmin().catch(function () {}),
          loadModels(true).catch(function () {}),
        ]);
      } catch (e) {
        importNote(e.message, true);
        toast(e.message, true);
      } finally { busy(btn, false); }
    }

    $("cookie-import-form").addEventListener("submit", function (event) {
      event.preventDefault();
      if ($("do-import").disabled) return;
      var psid = $("import-1psid").value.trim();
      var psidts = $("import-1psidts").value.trim();
      if (!psid) {
        importNote("請先貼上 __Secure-1PSID 的值。", true);
        $("import-1psid").focus();
        return;
      }
      // A full Cookie header ("SID=...; SAPISID=...") goes to the server as-is.
      var fullCookie = psid.indexOf("=") !== -1 && (psid.indexOf(";") !== -1 || /^cookie:/i.test(psid));
      if (!fullCookie && [psid, psidts].some(function (value) { return value.indexOf(";") !== -1 || /^__Secure-[^=]+=/.test(value); })) {
        importNote("請只貼上各項的值，或在第一格貼上整串 Cookie。", true);
        return;
      }
      var auth = fullCookie ? psid : { "__Secure-1PSID": psid };
      if (!fullCookie && psidts) auth["__Secure-1PSIDTS"] = psidts;
      importAction($("do-import"), async function () {
        await api("/admin/cookie", {
          method: "PUT",
          headers: headersFor(true),
          body: JSON.stringify({ auth: auth }),
        });
        $("import-1psid").value = "";
        $("import-1psidts").value = "";
        state.buildRank = -1;
        state.buildCheckedAt = 0;
        return api("/admin/cookie/refresh", { method: "POST", headers: headersFor(false) });
      });
    });
    $("do-refresh").addEventListener("click", function () {
      importAction(this, function () {
        return api("/admin/cookie/refresh", { method: "POST", headers: headersFor(false) });
      });
    });
    var deleteArmTimer = null;
    function disarmDelete() {
      var btn = $("do-delete");
      clearTimeout(deleteArmTimer);
      btn.classList.remove("armed");
      btn.textContent = "清除 Cookie";
    }
    $("do-delete").addEventListener("click", function () {
      var btn = this;
      if (!state.key) { toast("請先輸入 API Key 並連線", true); return; }
      if (!btn.classList.contains("armed")) {
        btn.classList.add("armed");
        btn.textContent = "再按一次確認清除";
        importNote("清除後 Worker 將回到未登入狀態；6 秒內再按一次即執行。", true);
        deleteArmTimer = setTimeout(function () {
          disarmDelete();
          importNote("", false);
        }, 6000);
        return;
      }
      disarmDelete();
      importAction(btn, function () {
        // The shown build belonged to the removed account.
        state.buildRank = -1;
        state.buildCheckedAt = 0;
        return api("/admin/cookie", { method: "DELETE", headers: headersFor(false) });
      });
    });
    $("reload-cookie").addEventListener("click", function () {
      var btn = this; busy(btn, true);
      loadAdmin().catch(function (e) { toast(e.message, true); })
        .finally(function () { busy(btn, false); });
    });

    // ── Playground ──
    var playAbort = null;
    function isImagePlayMode() {
      return $("play-model").value === "gemini-nano-banana-pro";
    }
    function syncPlayMode() {
      var imageMode = isImagePlayMode();
      $("play-endpoint").textContent = imageMode ? "/v1/images/generations" : "/v1/chat/completions";
      var streamToggle = $("play-stream");
      if (imageMode && !streamToggle.disabled) {
        state.chatStream = streamToggle.checked;
        streamToggle.checked = false;
      } else if (!imageMode && streamToggle.disabled) streamToggle.checked = state.chatStream !== false;
      streamToggle.disabled = imageMode;
      $("play-system").disabled = imageMode;
      $("play-aspect-control").hidden = !imageMode;
      $("play-aspect-ratio").disabled = !imageMode;
      $("play-input").placeholder = imageMode ? "描述你想要的圖片，例如：窗邊橘貓，水彩插畫" : "輸入訊息，或明確要求「生成一張圖片」…";
      $("play-stream-label").textContent = imageMode ? "圖片 API 不使用串流" : "串流輸出";
      $("play-mode-hint").textContent = imageMode
        ? "專用圖片 API：可選擇網頁原生圖片比例，直接輸入畫面描述。連結有效一小時。"
        : "生成圖片需登入帳號有相應權限；圖片連結有效一小時，請及時下載保存。";
    }
    $("play-model").addEventListener("change", syncPlayMode);
    function renderPlayImages(images) {
      var gallery = $("play-images");
      (images || []).forEach(function (item) {
        var value = item && item.image_url && item.image_url.url;
        var url;
        try { url = new URL(value); } catch (_) { return; }
        if (url.origin !== location.origin || !url.pathname.startsWith("/v1/images/")) return;
        if (Array.prototype.some.call(gallery.querySelectorAll("a"), function (link) { return link.href === url.href; })) return;
        var figure = document.createElement("figure");
        var img = document.createElement("img");
        img.alt = item.alt || "Gemini 生成的圖片";
        img.loading = "lazy"; img.decoding = "async";
        var caption = document.createElement("figcaption");
        var link = document.createElement("a");
        link.href = url.href; link.target = "_blank"; link.rel = "noopener noreferrer";
        link.textContent = "開啟圖片／下載";
        var status = document.createElement("span");
        status.textContent = " · 載入中…";
        img.addEventListener("load", function () { status.textContent = " · 連結有效一小時"; });
        img.addEventListener("error", function () { status.textContent = " · 載入失敗，請開啟連結確認或重新生成"; });
        caption.append(link, status); figure.append(img, caption); gallery.append(figure);
        img.src = url.href;
      });
    }
    function renderPlayText(text) {
      // Render text as text, and only replace our own generated-image Markdown
      // with the structured gallery. Never interpret upstream HTML.
      $("play-text").textContent = text.replace(/!\\[Generated image \\d+\\]\\((https?:\\/\\/[^\\s)]+)\\)/g, function (match, value) {
        try { var url = new URL(value); return url.origin === location.origin && url.pathname.startsWith("/v1/images/") ? "" : match; }
        catch (_) { return match; }
      }).trim();
    }
    async function runPlayground() {
      var btn = $("play-send");
      var out = $("play-output");
      var textOut = $("play-text");
      var rawOutput = "";
      var meta = $("play-meta");
      var model = $("play-model").value;
      var imageMode = isImagePlayMode();
      var text = $("play-input").value.trim();
      if (!model) { toast("尚未載入模型，請先連線", true); return; }
      if (!text) { toast("請輸入訊息", true); return; }

      var messages = [];
      var sys = $("play-system").value.trim();
      if (sys) messages.push({ role: "system", content: sys });
      messages.push({ role: "user", content: text });
      var wantStream = !imageMode && $("play-stream").checked;

      playAbort = new AbortController();
      if (!btn.dataset.label) btn.dataset.label = btn.textContent;
      btn.textContent = "中止";
      btn.classList.add("danger");
      out.className = "output";
      textOut.textContent = "";
      $("play-images").replaceChildren();
      meta.textContent = wantStream ? "串流中…" : "等待回應…";
      var t0 = performance.now();
      try {
        var res = await fetch(imageMode ? "/v1/images/generations" : "/v1/chat/completions", {
          method: "POST",
          headers: headersFor(true),
          body: JSON.stringify(imageMode ? { model: model, prompt: text, n: 1, response_format: "url", aspect_ratio: $("play-aspect-ratio").value }
            : { model: model, messages: messages, stream: wantStream }),
          signal: playAbort.signal,
        });
        if (!res.ok) {
          var errData = null;
          try { errData = await res.json(); } catch (_) {}
          throw new Error((errData && errData.error && errData.error.message) || ("HTTP " + res.status));
        }
        var elapsed;
        if (wantStream && res.body) {
          var reader = res.body.getReader();
          var dec = new TextDecoder();
          var buf = "", finish = "", upstream = "", streamError = "";
          while (true) {
            var chunk = await reader.read();
            if (chunk.done) break;
            buf += dec.decode(chunk.value, { stream: true });
            var lines = buf.split("\\n");
            buf = lines.pop();
            lines.forEach(function (line) {
              line = line.trim();
              if (!line.startsWith("data:")) return;
              var payload = line.slice(5).trim();
              if (!payload || payload === "[DONE]") return;
              try {
                var j = JSON.parse(payload);
                if (j.error) streamError = j.error.message || "upstream error";
                if (j.upstream_model) upstream = j.upstream_model;
                var c = j.choices && j.choices[0];
                if (c && c.delta) {
                  if (c.delta.content) { rawOutput += c.delta.content; renderPlayText(rawOutput); }
                  if (c.delta.images) renderPlayImages(c.delta.images);
                }
                if (c && c.finish_reason) finish = c.finish_reason;
              } catch (_) {}
            });
          }
          if (streamError) throw new Error(streamError);
          elapsed = ((performance.now() - t0) / 1000).toFixed(1);
          meta.textContent = elapsed + "s · 串流" +
            (upstream ? " · 上游 " + upstream : "") +
            (finish ? " · " + finish : "");
        } else {
          var data = await res.json();
          elapsed = ((performance.now() - t0) / 1000).toFixed(1);
          if (imageMode) {
            renderPlayImages((data.data || []).map(function (image) {
              return { image_url: { url: image.url }, alt: "Gemini 生成的圖片" };
            }));
            meta.textContent = elapsed + "s · 圖片 API · " + (data.data || []).length + " 張圖片 · 比例 " + (data.aspect_ratio === "auto" ? "自動" : data.aspect_ratio || "自動");
          } else {
          var choice = data.choices && data.choices[0];
          rawOutput = (choice && choice.message && choice.message.content) || "";
          renderPlayText(rawOutput);
          if (choice && choice.message) renderPlayImages(choice.message.images);
          var usage = data.usage || {};
          meta.textContent = elapsed + "s" +
            " · 上游 " + (data.upstream_model || "unknown") +
            " · " + (data.route_status || "unknown") +
            (usage.total_tokens != null ? " · " + usage.total_tokens + " tokens" : "");
          }
        }
        if (!textOut.textContent && !$("play-images").children.length) { out.className = "output idle"; textOut.textContent = "(沒有文字或圖片內容)"; }
      } catch (e) {
        if (e && e.name === "AbortError") {
          var hasOutput = !!textOut.textContent || !!$("play-images").children.length;
          meta.textContent = "已中止" + (hasOutput ? "（保留已收到的內容）" : "");
          if (!hasOutput) { out.className = "output idle"; textOut.textContent = "請求已中止。"; }
        } else {
          out.className = "output idle";
          textOut.textContent = "請求失敗：" + e.message;
          meta.textContent = "失敗";
          toast(e.message, true);
        }
      } finally {
        playAbort = null;
        btn.classList.remove("danger");
        btn.textContent = btn.dataset.label;
      }
    }
    $("play-send").addEventListener("click", function () {
      if (playAbort) { playAbort.abort(); return; }
      runPlayground();
    });
    $("play-input").addEventListener("keydown", function (e) {
      if ((e.ctrlKey || e.metaKey) && e.key === "Enter") {
        e.preventDefault();
        if (!playAbort) runPlayground();
      }
    });

    // ── 其他 ──
    $("build-value").addEventListener("click", function () {
      if (this.dataset.full) copyText(this.dataset.full, "Gemini Build");
    });
    $("copy-base").addEventListener("click", function () {
      copyText(location.origin + "/v1", "API Base URL");
    });
    $("refresh-info").addEventListener("click", function () {
      var btn = this; busy(btn, true);
      refreshAll(false, true).finally(function () { busy(btn, false); });
    });
    $("refresh-models").addEventListener("click", function () {
      var btn = this; busy(btn, true);
      loadModels(true).catch(function (e) { toast(e.message, true); })
        .finally(function () { busy(btn, false); });
    });
    $("connect").addEventListener("click", function () {
      state.key = $("api-key").value.trim();
      state.buildRank = -1;
      state.buildCheckedAt = 0;
      try { sessionStorage.setItem(KEY_STORE, state.key); } catch (_) {}
      var btn = this; busy(btn, true);
      refreshAll(false, true).then(function () {
        if (state.key) toast("已更新狀態");
      }).finally(function () { busy(btn, false); });
    });
    $("api-key").addEventListener("keydown", function (e) {
      if (e.key === "Enter") $("connect").click();
    });

    // ── 啟動 ──
    $("ver-chip").textContent = "v" + (BOOT.version || "?");
    $("api-key").value = state.key;
    $("base-url").textContent = location.origin + "/v1";
    refreshAll(true);
    setInterval(function () {
      if (document.visibilityState === "visible") refreshAll(true);
    }, 60000);
  </script>
</body>
</html>`;

  return new Response(html, {
    headers: {
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": "no-store",
      "Content-Security-Policy": `default-src 'none'; script-src 'nonce-${nonce}'; style-src 'nonce-${nonce}'; connect-src 'self'; img-src 'self' data:; base-uri 'none'; form-action 'self'; frame-ancestors 'none'`,
      "Cross-Origin-Opener-Policy": "same-origin",
      "Referrer-Policy": "no-referrer",
      "Permissions-Policy": "camera=(), microphone=(), geolocation=()",
      "X-Content-Type-Options": "nosniff",
      "X-Frame-Options": "DENY",
    },
  });
}

// Generation runs in a per-request SQLite Durable Object when provisioned.
// Its CPU budget is separate from the Free plan's 10 ms ingress Worker budget.
// No conversations or response bodies are persisted to Durable Object storage.
function isGenerationRequest(method, path) {
  return method === "POST" && (path === "/v1/chat/completions" || path === "/v1/responses" || path === "/v1/images/generations"
    || /^\/v1beta\/models\/[^/]+:(?:streamGenerateContent|generateContent)$/.test(path));
}

let _runnerColoLogged = false;

// Set by the ingress while another GENERATION_LOCATION is left to try.
const FAILOVER_HEADER = "x-runner-failover";

// A stream that fails before its first token has already chosen status 200.
// Turn it back into a 502 so the ingress can move it to the next location.
async function failedStreamAs502(response) {
  if (!response.body || !/event-stream/.test(response.headers.get("content-type") || "")) return response;
  const reader = response.body.getReader();
  const first = await reader.read();
  const event = first.done ? "" : new TextDecoder().decode(first.value);
  const failure = event.startsWith('data: {"error"') ? parseJson(event.slice(6)) : null;
  if (failure) {
    void reader.cancel().catch(() => {});
    return jsonResponse(failure, 502);
  }
  return new Response(new ReadableStream({
    start(controller) { if (first.done) controller.close(); else controller.enqueue(first.value); },
    async pull(controller) {
      const { done, value } = await reader.read();
      if (done) controller.close(); else controller.enqueue(value);
    },
    cancel(reason) { return reader.cancel(reason); },
  }), response);
}

export class GenerationRunner {
  constructor(state, env) { this.state = state; this.env = env; }

  async fetch(request) {
    const path = new URL(request.url).pathname;
    if (!isGenerationRequest(request.method, path) && !isImageProxyRequest(request.method, path)) {
      return jsonResponse({ error: { message: "not found" } }, 404);
    }
    // Where generation (and its Google egress) really runs, once per isolate,
    // so GENERATION_LOCATION can be checked against BardErrorInfo 1060.
    if (!_runnerColoLogged && parseBool(this.env?.LOG_REQUESTS, CONFIG.LOG_REQUESTS)) {
      _runnerColoLogged = true;
      this.state.waitUntil?.(fetch("https://www.cloudflare.com/cdn-cgi/trace").then((r) => r.text())
        .then((t) => console.log(`[gemini-web2api] generation runner colo=${(/colo=(\w+)/.exec(t) || [])[1]} loc=${(/loc=(\w+)/.exec(t) || [])[1]} hint=${this.env?.GENERATION_LOCATION || "none"}`))
        .catch(() => {}));
    }
    // The internal argument cannot be set by an HTTP header or request body.
    const response = await handleWorkerFetch(request, this.env, this.state, true);
    return request.headers.has(FAILOVER_HEADER) ? failedStreamAs502(response) : response;
  }
}

// ─── 路由 ────────────────────────────────────────────────────────────────────
async function handleWorkerFetch(request, env, ctx, inGenerationRunner = false) {
    const url = new URL(request.url);
    const path = url.pathname;
    const method = request.method;
    const adminPath = path.startsWith("/admin/");
    const publicGet = method === "GET" && (path === "/" || path === "/health");
    const imageProxy = isImageProxyRequest(method, path);
    let cfg;

    if (!inGenerationRunner && env?.GENERATION_RUNNER && (isGenerationRequest(method, path) || imageProxy)) {
      // Reject bad keys before allocating an object. Cookie-store access and
      // full credential validation happen inside the runner, before body reads.
      const edgeCfg = getConfig(env);
      if (!imageProxy && !authorized(request, url, edgeCfg)) {
        return jsonResponse({ error: { message: "invalid api key" } }, 401);
      }
      try {
        const namespace = env.GENERATION_RUNNER;
        // GENERATION_LOCATION lists Durable Object location hints to try in
        // turn ("" = nearest), e.g. ",wnam". Google refuses some runner egress
        // IPs (BardErrorInfo 1060, closed sessions; Cloudflare SJC failed while
        // DFW worked for the same Tokyo caller), so a 502 moves to a new runner
        // at the next hint, and so does a runner that cannot answer at all
        // (lost object, Cookie store hiccup). A stream is only retried before
        // its first token.
        const hints = imageProxy ? [""] : edgeCfg.generation_location.split(",").map((hint) => hint.trim());
        const body = hints.length > 1 ? await request.arrayBuffer() : null;
        for (let i = 0; ; i++) {
          const stub = namespace.get(namespace.newUniqueId(), hints[i] ? { locationHint: hints[i] } : undefined);
          // Pass both streams through without JSON parsing, copying or pumping
          // SSE in this invocation.
          const attempt = body ? new Request(request, { body }) : request;
          if (body && i < hints.length - 1) attempt.headers.set(FAILOVER_HEADER, "1");
          let failure;
          try {
            const response = await stub.fetch(attempt, { signal: request.signal });
            if (![502, 503].includes(response.status) || i === hints.length - 1) return response;
            failure = `returned ${response.status}`;
            try { await response.body?.cancel(); } catch (_) {}
          } catch (e) {
            if (request.signal?.aborted || i === hints.length - 1) throw e;
            failure = `failed: ${e}`;
          }
          log(edgeCfg, `generation runner (${hints[i] || "nearest"}) ${failure}; retrying at ${hints[i + 1] || "nearest"}`);
        }
      } catch (e) {
        log(edgeCfg, `Generation runner unavailable: ${e}`);
        return jsonResponse({ error: {
          code: "generation_runner_unavailable",
          message: "Generation runner unavailable; check Durable Object bindings and quotas.",
        } }, 503);
      }
    }

    try {
      cfg = publicGet ? getConfig(env) : await getRequestConfig(env);
      cfg.request_signal = request.signal;
      cfg.worker_origin = url.origin;
      cfg.can_move = inGenerationRunner && request.headers.has(FAILOVER_HEADER);
    } catch (e) {
      const baseCfg = getConfig(env);
      log(baseCfg, `Cookie store unavailable; refusing fallback credentials: ${e}`);
      const error = { error: { code: "cookie_store_unavailable", message: "Cookie 儲存暫時無法讀取；為避免切換到錯誤帳號，本次請求已拒絕。" } };
      return adminPath ? privateJsonResponse(error, 503) : jsonResponse(error, 503);
    }

    if (method === "OPTIONS") {
      if (adminPath) return new Response(null, { status: 204, headers: { "Allow": "GET, POST, PUT, DELETE, OPTIONS" } });
      return new Response(null, {
        status: 204,
        headers: { ...corsHeaders(), "Access-Control-Allow-Methods": "GET, POST, OPTIONS", "Access-Control-Allow-Headers": "*" },
      });
    }

    if (adminPath) {
      if (!(cfg.api_keys || []).length) {
        return privateJsonResponse({ error: { message: "管理功能已停用；請先設定 API_KEYS。" } }, 403);
      }
      if (!adminAuthorized(request, cfg)) {
        return privateJsonResponse({ error: { message: "API 金鑰無效" } }, 401);
      }
    }

    // Only encrypted, expiring links issued for this Cookie session authorize
    // downloads without an API key header (ordinary image elements cannot send one).
    if (imageProxy) return handleImageProxy(request, cfg, path.slice("/v1/images/".length));

    if (!adminPath && path !== "/" && path !== "/health" && cfg.cookie && !(cfg.api_keys || []).length) {
      return jsonResponse({
        error: {
          code: "api_keys_required_with_cookie",
          message: "設定 Cookie 後必須設定 API_KEYS，避免公開使用登入帳號。",
        },
      }, 503);
    }

    // 鉴权:配置了 API_KEYS 时,除公开首页与健康检查外的 API 都需要有效 key
    // (含 /v1/* 与 /v1beta/*,防止 Google 原生端点被绕过白嫖)。
    if (!adminPath && path !== "/" && path !== "/health" && !authorized(request, url, cfg)) {
      return jsonResponse({ error: { message: "invalid api key" } }, 401);
    }

    try {
      if (adminPath) {
        if (path === "/admin/status" && method === "GET") return await handleAdminStatus(cfg, env, url);
        if (path === "/admin/cookie" && method === "PUT") return await handleCookieImport(request, cfg, env);
        if (path === "/admin/cookie" && method === "DELETE") return await handleCookieDelete(cfg, env);
        if (path === "/admin/cookie/refresh" && method === "POST") return await handleCookieRefresh(cfg, env);
        return privateJsonResponse({ error: { message: "not found" } }, 404);
      }

      if (method === "GET") {
        if (path === "/v1/models") {
          const refresh = parseBool(url.searchParams.get("refresh"), false);
          const models = await getModelCatalog(cfg, refresh);
          return jsonResponse({
            object: "list",
            dynamic: true,
            ...geminiBuildInfo(cfg),
            data: Object.entries(models).map(([n, c]) => ({
              id: n,
              object: "model",
              created: 1700000000,
              owned_by: "google",
              description: c.desc,
            })).concat(imageApiModel(models) || []),
          });
        }
        if (path.startsWith("/v1beta/models")) {
          const refresh = parseBool(url.searchParams.get("refresh"), false);
          const models = await getModelCatalog(cfg, refresh);
          return jsonResponse({
            dynamic: true,
            ...geminiBuildInfo(cfg),
            models: Object.entries(models).map(([n, c]) => ({
              name: `models/${n}`,
              displayName: n,
              description: c.desc,
              supportedGenerationMethods: ["generateContent", "streamGenerateContent"],
            })),
          });
        }
        if (path === "/" || path === "/health") {
          const wantsHtml = path === "/" && (
            url.searchParams.get("ui") === "1" ||
            (url.searchParams.get("ui") !== "0" && (request.headers.get("accept") || "").includes("text/html"))
          );
          if (wantsHtml) return dashboardResponse(cfg);
          const publicCfg = { ...cfg, cookie: "", sapisid: "", xsrf_token: "" };
          return jsonResponse({ status: "ok", version: VERSION, ...geminiBuildInfo(publicCfg), model_catalog: "dynamic",
            generation_runtime: env?.GENERATION_RUNNER ? "durable_object" : "worker" });
        }
        if (path === "/debug") {
          if (!cfg.enable_debug) return jsonResponse({ error: "debug endpoint disabled" }, 403);
          return await handleDebug(cfg);
        }
        return jsonResponse({ error: "not found" }, 404);
      }

      if (method === "POST") {
        const bodyText = await readLimitedText(request, MAX_REQUEST_BYTES, 413);
        const req = parseJson(bodyText);

        if (path === "/v1/images/generations") {
          if (req === null) return jsonResponse({ error: { message: "invalid JSON" } }, 400);
          return await handleImageGeneration(req, cfg);
        }
        if (path === "/v1/chat/completions") {
          if (req === null) return jsonResponse({ error: { message: "invalid JSON" } }, 400);
          return await handleChat(req, cfg);
        }
        if (path === "/v1/responses") {
          if (req === null) return jsonResponse({ error: { message: "invalid JSON" } }, 400);
          return await handleResponses(req, cfg);
        }
        if (path.includes(":generateContent")) {
          if (req === null) return jsonResponse({ error: { message: "invalid JSON" } }, 400);
          return await handleGoogleGenerate(req, cfg, path, false);
        }
        if (path.includes(":streamGenerateContent")) {
          if (req === null) return jsonResponse({ error: { message: "invalid JSON" } }, 400);
          return await handleGoogleGenerate(req, cfg, path, true);
        }
        return jsonResponse({ error: "not found" }, 404);
      }

      return jsonResponse({ error: "not found" }, 404);
    } catch (e) {
      log(cfg, `error: ${(e && e.stack) || e}`);
      if (e.code === "resource_limit") return jsonResponse({ error: { code: e.code, message: e.message } }, e.status);
      return adminPath
        ? privateJsonResponse({ error: { message: String((e && e.message) || e) } }, 500)
        : jsonResponse({ error: { message: String((e && e.message) || e) } }, 500);
    }
}

export default {
  fetch: handleWorkerFetch,

  async scheduled(_controller, env, ctx) {
    ctx.waitUntil((async () => {
      const cfg = await getRequestConfig(env);
      if (!cookieStoreStub(env)) return;
      if (!cfg.cookie) {
        await warmGuest(env);
        return;
      }
      const response = await handleCookieRefresh(cfg, env, false);
      const result = await response.json();
      log(cfg, `automatic Cookie refresh: ${result.status || result.error?.message || response.status}`);
      if (result.status === "reauth_required") return;
      const refreshedCfg = await getRequestConfig(env);
      const activity = await runScheduledActivity(refreshedCfg, env);
      log(refreshedCfg, `automatic activity heartbeat: ${activity.status}`);
    })().catch((e) => log(getConfig(env), `scheduled maintenance failed: ${e}`)));
  },
};

// Node 测试挂点。Cloudflare 会把具名 export 当成 Durable Object / Worker
// entrypoint，因此仅在 Node 环境挂到 globalThis，不进入线上导出表。
if (typeof process !== "undefined" && process.versions && process.versions.node) {
  globalThis.__GEMINI_WORKER_TEST__ = {
    MODEL_CATEGORY_ORDER, GUEST_MODE, SLOT, modelAlias, extractRpcPayload, extractRouteVariant, buildModelCatalog,
    computeAccountCapacity, buildModelSelectHeader,
    guestModelCatalog, defaultModelName, modelNameForCategory, resolveModel, getConfig, getRequestConfig, getModelCatalog, applyStoredAuth,
    parseAuthPayload, cookieSummary, authCacheKey,
    getSetCookieValues, importedCookieJar, normalizeCookieJar, cookieHeaderForUrl, serializeCookieJar, cookieRotationPlan,
    parseSetCookie, mergeCookieJar, mergeRotatedCookies, cookieSessionKey,
    buildPayload, getUrl, buildHeaders, cleanText, pbEncode, parseProcessSessionItem, processSessionEligible, completionImages, decodeImageLink, isGeneratedImageUrl,
    extractTextsFromLine, extractResponseText, extractActualModel, routeStatus, generate, generateResult, generateStream,
    messagesToPrompt, parseToolCalls, toOpenAIStreamToolCallDeltas, googleContentsToPrompt, parseGoogleFunctionCalls,
    makeSapisidHash, parseImageUrl, extractGeminiBl, extractPageTokens, hasAuthenticatedPageMarkers, extractXsrfToken, getPageTokens, refreshGeminiBl, uploadImage, resolveImages,
    __setConnect, httpFetch, socketHttp, timingSafeEqual, MAX_IMAGE_BYTES,
    readLimitedBytes, readLimitedText, readGeminiFrames, parseGeminiLine, MAX_REQUEST_BYTES, MAX_FRAME_CHARS, sseResponse,
  };
}
