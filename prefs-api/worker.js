// vicefan.github.io 채용 공고의 관심/별로에요/메모를 저장하는 Cloudflare Worker.
// 모든 요청은 x-prefs-pin 헤더의 6자리 PIN(시크릿 PREFS_PIN)으로 인증한다.
//
//   GET  /auth   PIN 확인만 한다.            → {"ok": true}
//   GET  /prefs  저장된 전체 목록.           → {"prefs": {job_id: {interest, dislike, note, updated_at}}}
//   POST /prefs  여러 개를 한 번에 저장.     ← {"items": [{id, interest, dislike, note, updated_at}]}
//                같은 공고는 updated_at이 더 크거나 같을 때만 덮어쓴다.

// --- PIN 잠금 정책 (diy-ubi와 동일) ---
// IP별: 틀린 PIN 5번마다 잠기고, 잠길 때마다 잠금 시간이 10배 (3초 → 30초 → 5분 → 50분 → 최대 1시간).
//       PIN을 맞히면 그 IP 기록은 지운다. 마지막 실패 후 24시간이 지나도 초기화.
// 전체: 10분 안에 틀린 PIN이 20번 들어오면 IP와 상관없이 10분 동안 모두 잠근다.
// PIN 헤더 없이 들어온 요청은 실패로 세지 않는다.
const FAILURES_PER_LOCK = 5;
const BASE_LOCK_SECONDS = 3;
const LOCK_GROWTH = 10;
const MAX_LOCK_SECONDS = 60 * 60;
const FAILURE_RESET_SECONDS = 24 * 60 * 60;
const GLOBAL_WINDOW_SECONDS = 10 * 60;
const GLOBAL_MAX_FAILURES = 20;
const GLOBAL_LOCK_SECONDS = 10 * 60;
const GLOBAL_KEY = "__global__";

const MAX_ID_LENGTH = 2000;
const MAX_NOTE_LENGTH = 5000;
const MAX_ITEMS = 2000;
const BATCH_SIZE = 50;

export default {
  async fetch(request, env) {
    const cors = corsHeaders(request, env);
    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: cors });
    }
    let response;
    try {
      response = await handle(request, env);
    } catch (error) {
      console.error(error);
      response = json({ detail: "서버 오류가 났습니다." }, 500);
    }
    for (const [key, value] of Object.entries(cors)) response.headers.set(key, value);
    return response;
  },
};

function corsHeaders(request, env) {
  const origin = request.headers.get("Origin") || "";
  const allowed = (env.ALLOWED_ORIGINS || "").split(",").map((item) => item.trim()).filter(Boolean);
  const headers = { Vary: "Origin" };
  if (allowed.includes(origin)) {
    headers["Access-Control-Allow-Origin"] = origin;
    headers["Access-Control-Allow-Methods"] = "GET, POST, OPTIONS";
    headers["Access-Control-Allow-Headers"] = "Content-Type, x-prefs-pin";
    headers["Access-Control-Max-Age"] = "86400";
  }
  return headers;
}

function json(body, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store", ...extraHeaders },
  });
}

function lockResponse(secondsLeft) {
  const seconds = Math.max(1, Math.ceil(secondsLeft));
  return json({ detail: `PIN 입력이 잠겼습니다. ${seconds}초 뒤에 다시 시도하세요.` }, 429, {
    "Retry-After": String(seconds),
  });
}

async function handle(request, env) {
  const pin = env.PREFS_PIN || "";
  if (!/^[0-9]{6}$/.test(pin)) {
    return json({ detail: "PREFS_PIN 시크릿에 6자리 숫자 PIN을 설정해야 합니다." }, 503);
  }
  const denied = await authenticate(request, env, pin);
  if (denied) return denied;

  const path = new URL(request.url).pathname.replace(/\/+$/, "") || "/";
  if (path === "/auth" && request.method === "GET") return json({ ok: true });
  if (path === "/prefs" && request.method === "GET") return json({ prefs: await readPrefs(env) });
  if (path === "/prefs" && request.method === "POST") return savePrefs(request, env);
  return json({ detail: "없는 주소입니다." }, 404);
}

// --- 인증 ---

function pinsMatch(supplied, expected) {
  if (supplied.length !== expected.length) return false;
  let diff = 0;
  for (let i = 0; i < expected.length; i++) diff |= supplied.charCodeAt(i) ^ expected.charCodeAt(i);
  return diff === 0;
}

async function authenticate(request, env, expectedPin) {
  const now = Date.now() / 1000;
  const clientKey = request.headers.get("CF-Connecting-IP") || "unknown";

  const globalRow = await getFailure(env, GLOBAL_KEY);
  if (globalRow && globalRow.locked_until > now) return lockResponse(globalRow.locked_until - now);
  const row = await getFailure(env, clientKey);
  if (row && row.locked_until > now) return lockResponse(row.locked_until - now);

  const supplied = request.headers.get("x-prefs-pin") || "";
  if (pinsMatch(supplied, expectedPin)) {
    if (row) await env.DB.prepare("DELETE FROM auth_failures WHERE client_key = ?").bind(clientKey).run();
    return null;
  }
  if (!supplied) return json({ detail: "6자리 PIN이 필요합니다." }, 401);

  const secondsLeft = await recordFailure(env, clientKey, row, globalRow, now);
  if (secondsLeft > 0) return lockResponse(secondsLeft);
  return json({ detail: "PIN이 맞지 않습니다." }, 401);
}

function getFailure(env, key) {
  return env.DB.prepare(
    "SELECT count, level, locked_until, last_failure FROM auth_failures WHERE client_key = ?",
  ).bind(key).first();
}

function putFailure(env, key, state) {
  return env.DB.prepare(
    `INSERT INTO auth_failures (client_key, count, level, locked_until, last_failure)
     VALUES (?, ?, ?, ?, ?)
     ON CONFLICT(client_key) DO UPDATE SET count = excluded.count, level = excluded.level,
       locked_until = excluded.locked_until, last_failure = excluded.last_failure`,
  ).bind(key, state.count, state.level, state.locked_until, state.last_failure);
}

async function recordFailure(env, clientKey, row, globalRow, now) {
  let state = row && now - row.last_failure <= FAILURE_RESET_SECONDS
    ? { ...row }
    : { count: 0, level: 0, locked_until: 0, last_failure: 0 };
  state.count += 1;
  state.last_failure = now;
  if (state.count >= FAILURES_PER_LOCK) {
    const lock = Math.min(BASE_LOCK_SECONDS * LOCK_GROWTH ** state.level, MAX_LOCK_SECONDS);
    state.level += 1;
    state.count = 0;
    state.locked_until = now + lock;
    console.warn(`${clientKey}: 틀린 PIN ${FAILURES_PER_LOCK}번, ${lock}초 잠금 (${state.level}단계)`);
  }

  // 전체 집계: '__global__' 행의 last_failure를 집계 창 시작 시각으로 쓴다.
  let global = globalRow && now - globalRow.last_failure <= GLOBAL_WINDOW_SECONDS
    ? { ...globalRow }
    : { count: 0, level: 0, locked_until: globalRow ? globalRow.locked_until : 0, last_failure: now };
  global.count += 1;
  if (global.count >= GLOBAL_MAX_FAILURES) {
    global.locked_until = now + GLOBAL_LOCK_SECONDS;
    global.count = 0;
    global.last_failure = now;
    console.warn(`틀린 PIN이 ${GLOBAL_WINDOW_SECONDS / 60}분 안에 ${GLOBAL_MAX_FAILURES}번 들어와 전체 접속을 잠급니다.`);
  }

  await env.DB.batch([putFailure(env, clientKey, state), putFailure(env, GLOBAL_KEY, global)]);
  const lockedUntil = Math.max(state.locked_until, global.locked_until);
  return lockedUntil > now ? lockedUntil - now : 0;
}

// --- 데이터 ---

async function readPrefs(env) {
  const { results } = await env.DB.prepare(
    "SELECT job_id, interest, dislike, note, updated_at FROM job_prefs",
  ).all();
  const prefs = {};
  for (const row of results) {
    prefs[row.job_id] = {
      interest: Boolean(row.interest),
      dislike: Boolean(row.dislike),
      note: row.note,
      updated_at: row.updated_at,
    };
  }
  return prefs;
}

function cleanItem(item) {
  if (!item || typeof item !== "object") return null;
  const { id, interest, dislike, note, updated_at: updatedAt } = item;
  if (typeof id !== "string" || !id || id.length > MAX_ID_LENGTH) return null;
  if (note !== undefined && typeof note !== "string") return null;
  if (!Number.isFinite(updatedAt) || updatedAt < 0) return null;
  return {
    id,
    interest: interest ? 1 : 0,
    dislike: interest ? 0 : dislike ? 1 : 0, // 관심과 별로에요는 동시에 켜질 수 없다.
    note: (note || "").slice(0, MAX_NOTE_LENGTH),
    updatedAt: Math.floor(updatedAt),
  };
}

async function savePrefs(request, env) {
  let body;
  try {
    body = await request.json();
  } catch {
    return json({ detail: "JSON 형식이 아닙니다." }, 400);
  }
  const rawItems = body && Array.isArray(body.items) ? body.items : null;
  if (!rawItems) return json({ detail: "items 배열이 필요합니다." }, 400);
  if (rawItems.length > MAX_ITEMS) return json({ detail: `한 번에 ${MAX_ITEMS}개까지 보낼 수 있습니다.` }, 413);
  const items = rawItems.map(cleanItem);
  const bad = items.findIndex((item) => item === null);
  if (bad !== -1) return json({ detail: `items[${bad}] 값이 올바르지 않습니다.` }, 422);

  const statements = items.map((item) =>
    env.DB.prepare(
      `INSERT INTO job_prefs (job_id, interest, dislike, note, updated_at) VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(job_id) DO UPDATE SET interest = excluded.interest, dislike = excluded.dislike,
         note = excluded.note, updated_at = excluded.updated_at
       WHERE excluded.updated_at >= job_prefs.updated_at`,
    ).bind(item.id, item.interest, item.dislike, item.note, item.updatedAt),
  );
  for (let i = 0; i < statements.length; i += BATCH_SIZE) {
    await env.DB.batch(statements.slice(i, i + BATCH_SIZE));
  }
  return json({ ok: true, saved: items.length });
}
