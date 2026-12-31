// 코단스 자기 서버 — 원격 중계·휴대폰 알림·잠긴 보관함·휴대폰 화면을 한 Worker로 (2026-12-10)
// 누구나 자기 Cloudflare 계정에 올려 쓴다. 저장소에는 PC가 잠근 바이트만 있고, 이 Worker도 내용을 읽지 못한다.
// 첫 연결 때 PC가 서버 키 지문을 등록(claim)하고, 그 뒤 새 방·짝짓기·보관함 첫 설정·휴대폰 입장은 그 키로 연다.
// 선택 바인딩: BUCKET(R2 보관함·/update), DOCS(첫 연결에 OTP), VAPID_PUBLIC·VAPID_PRIVATE_JWK(알림 키), SESSION_KEY(입장 쿠키 서명)

import { DurableObject } from "cloudflare:workers";

const VERSION = "0.91.1";
const SESSION_DAYS = 400;
const KEY_PATTERN = /^(devices|marks|files)\/[A-Za-z0-9_-]{1,100}\.bin$/;
const KEY_HASH_PATTERN = /^[0-9a-f]{64}$/;
const META_KEY = "meta.json";
const PART_BYTES = 1024 * 1024;
const FILE_LIMIT = 25 * 1024 * 1024;
const APP_ORIGIN = "http://tauri.localhost";
const BASE_HEADERS = {
  "X-Robots-Tag": "noindex, nofollow",
  "Cache-Control": "no-store",
  "Referrer-Policy": "no-referrer",
};

const encoder = new TextEncoder();

/* ── 도우미 ── */

const toHex = (buffer) =>
  [...new Uint8Array(buffer)].map((byte) => byte.toString(16).padStart(2, "0")).join("");

async function sha256(value) {
  return toHex(await crypto.subtle.digest("SHA-256", encoder.encode(value)));
}

async function hmac(secret, message) {
  const key = await crypto.subtle.importKey(
    "raw",
    encoder.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  return toHex(await crypto.subtle.sign("HMAC", key, encoder.encode(message)));
}

function sameText(a, b) {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let index = 0; index < a.length; index++) diff |= a.charCodeAt(index) ^ b.charCodeAt(index);
  return diff === 0;
}

const base64url = (bytes) =>
  btoa(String.fromCharCode(...new Uint8Array(bytes)))
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");

function cookieOf(request, name) {
  const pair = (request.headers.get("cookie") || "")
    .split(/;\s*/)
    .find((item) => item.startsWith(`${name}=`));
  return pair ? pair.slice(name.length + 1) : "";
}

function corsHeaders(request) {
  if (request.headers.get("origin") !== APP_ORIGIN) return {};
  return {
    "Access-Control-Allow-Origin": APP_ORIGIN,
    "Access-Control-Allow-Methods": "GET, PUT, POST, DELETE, OPTIONS",
    "Access-Control-Allow-Headers": "content-type, x-key, x-otp, x-server-key",
    "Access-Control-Max-Age": "86400",
  };
}

function reply(request, body, status = 200, extra = {}) {
  const headers = { ...BASE_HEADERS, ...corsHeaders(request), ...extra };
  if (body === null || body === undefined || status === 204) {
    return new Response(null, { status, headers });
  }
  const raw =
    body instanceof ArrayBuffer || ArrayBuffer.isView(body) || body instanceof ReadableStream;
  if (!raw) {
    headers["content-type"] = "application/json; charset=utf-8";
    body = JSON.stringify(body);
  }
  return new Response(body, { status, headers });
}

const notFound = () => new Response("없음", { status: 404, headers: BASE_HEADERS });

async function readSmallJson(request) {
  const raw = await request.text();
  if (raw.length > 8192) return null;
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

/* ── 서버 한 대의 설정과 보관함(Durable Object 하나) ── */

const serverOf = (env) => env.SERVER.get(env.SERVER.idFromName("server"));

/**
 * 서버 키 지문·입장 쿠키 서명 값·알림 키, 그리고 R2가 없을 때의 보관함 파일.
 * 파일은 1MB 조각으로 나눠 SQLite에 두고 읽을 때 합친다(한 값의 최대 크기가 2MB라서).
 */
export class CodhansServer extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    ctx.storage.sql.exec(`
      CREATE TABLE IF NOT EXISTS settings (
        name TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS objects (
        key TEXT PRIMARY KEY,
        size INTEGER NOT NULL,
        etag TEXT NOT NULL,
        uploaded INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS parts (
        key TEXT NOT NULL,
        part INTEGER NOT NULL,
        data BLOB NOT NULL,
        PRIMARY KEY (key, part)
      );
    `);
  }

  setting(name) {
    return this.ctx.storage.sql
      .exec("SELECT value FROM settings WHERE name = ?", name)
      .toArray()[0]?.value || "";
  }

  isClaimed() {
    return Boolean(this.setting("keyHash"));
  }

  /** 비어 있는 서버만 받는다. 쿠키 서명 값과 알림 키도 이때 만든다 */
  async claim(keyHash) {
    if (this.isClaimed()) return false;
    const pair = await crypto.subtle.generateKey(
      { name: "ECDSA", namedCurve: "P-256" },
      true,
      ["sign", "verify"],
    );
    const publicKey = base64url(await crypto.subtle.exportKey("raw", pair.publicKey));
    const privateJwk = await crypto.subtle.exportKey("jwk", pair.privateKey);
    const sessionKey = toHex(crypto.getRandomValues(new Uint8Array(32)));
    if (this.isClaimed()) return false;
    const values = {
      keyHash,
      sessionKey,
      vapidPublic: publicKey,
      vapidPrivate: JSON.stringify(privateJwk),
    };
    this.ctx.storage.transactionSync(() => {
      for (const [name, value] of Object.entries(values)) {
        this.ctx.storage.sql.exec("INSERT INTO settings (name, value) VALUES (?, ?)", name, value);
      }
    });
    return true;
  }

  keyMatches(hash) {
    const saved = this.setting("keyHash");
    return Boolean(saved) && typeof hash === "string" && sameText(hash, saved);
  }

  sessionSecret() {
    return this.setting("sessionKey");
  }

  vapid() {
    const publicKey = this.setting("vapidPublic");
    if (!publicKey) return null;
    return { publicKey, privateJwk: JSON.parse(this.setting("vapidPrivate")) };
  }

  /* 보관함 파일 */

  async putObject(key, buffer) {
    const bytes = new Uint8Array(buffer);
    const etag = toHex(await crypto.subtle.digest("MD5", bytes));
    this.ctx.storage.transactionSync(() => {
      this.ctx.storage.sql.exec("DELETE FROM parts WHERE key = ?", key);
      for (let part = 0; part * PART_BYTES < bytes.byteLength || part === 0; part++) {
        const slice = bytes.slice(part * PART_BYTES, (part + 1) * PART_BYTES);
        this.ctx.storage.sql.exec(
          "INSERT INTO parts (key, part, data) VALUES (?, ?, ?)",
          key,
          part,
          slice.buffer,
        );
      }
      this.ctx.storage.sql.exec(
        `INSERT INTO objects (key, size, etag, uploaded) VALUES (?, ?, ?, ?)
         ON CONFLICT(key) DO UPDATE SET size = excluded.size, etag = excluded.etag, uploaded = excluded.uploaded`,
        key,
        bytes.byteLength,
        etag,
        Date.now(),
      );
    });
    return etag;
  }

  getObject(key) {
    const head = this.ctx.storage.sql
      .exec("SELECT size, etag FROM objects WHERE key = ?", key)
      .toArray()[0];
    if (!head) return null;
    const bytes = new Uint8Array(head.size);
    let offset = 0;
    for (const row of this.ctx.storage.sql.exec(
      "SELECT data FROM parts WHERE key = ? ORDER BY part",
      key,
    )) {
      bytes.set(new Uint8Array(row.data), offset);
      offset += row.data.byteLength;
    }
    return { bytes: bytes.buffer, etag: head.etag };
  }

  deleteObject(key) {
    this.ctx.storage.transactionSync(() => {
      this.ctx.storage.sql.exec("DELETE FROM parts WHERE key = ?", key);
      this.ctx.storage.sql.exec("DELETE FROM objects WHERE key = ?", key);
    });
  }

  listObjects() {
    return this.ctx.storage.sql
      .exec("SELECT key, size, etag, uploaded FROM objects ORDER BY key")
      .toArray()
      .map((row) => ({
        key: row.key,
        size: row.size,
        etag: row.etag,
        at: new Date(row.uploaded).toISOString(),
      }));
  }
}

/** 서버 키 원문을 받아 지문으로 비교한다 */
async function serverKeyOk(env, key) {
  if (typeof key !== "string" || key.length < 16 || key.length > 256) return false;
  return serverOf(env).keyMatches(await sha256(key));
}

/* ── 보관함 저장소: R2가 있으면 R2, 없으면 서버 Durable Object ── */

function vaultOf(env) {
  if (env.BUCKET) {
    return {
      async get(key) {
        const object = await env.BUCKET.get(key);
        return object && { body: object.body, etag: object.etag };
      },
      put: (key, body) => env.BUCKET.put(key, body),
      delete: (key) => env.BUCKET.delete(key),
      async list() {
        const items = [];
        let cursor;
        do {
          const page = await env.BUCKET.list({ cursor, limit: 1000 });
          for (const object of page.objects) {
            items.push({
              key: object.key,
              size: object.size,
              etag: object.etag,
              at: object.uploaded,
            });
          }
          cursor = page.truncated ? page.cursor : undefined;
        } while (cursor);
        return items;
      },
    };
  }
  const server = serverOf(env);
  return {
    async get(key) {
      const object = await server.getObject(key);
      return object && { body: object.bytes, etag: object.etag };
    },
    put: async (key, body) =>
      server.putObject(key, body instanceof ArrayBuffer ? body : await new Response(body).arrayBuffer()),
    delete: (key) => server.deleteObject(key),
    list: () => server.listObjects(),
  };
}

async function loadMeta(vault) {
  const object = await vault.get(META_KEY);
  return object ? new Response(object.body).json() : null;
}

/* ── 출입 확인 ── */

/** DOCS(OTP 확인 Worker)가 붙은 서버만: 번호가 맞으면 그쪽이 303으로 답한다. 서비스 바인딩이라 주소는 아무것이나 된다 */
async function otpOk(env, code) {
  if (!/^\d{6}$/.test(code || "")) return false;
  const form = new FormData();
  form.set("code", code);
  form.set("next", "/");
  const response = await env.DOCS.fetch("https://docs/_in", {
    method: "POST",
    body: form,
    redirect: "manual",
  });
  return response.status === 303;
}

async function sessionSecret(env) {
  return env.SESSION_KEY || (await serverOf(env).sessionSecret());
}

async function signedIn(request, env) {
  const [expires, mac] = cookieOf(request, "hba").split(".");
  if (!mac || Number(expires) < Date.now() / 1000) return false;
  const secret = await sessionSecret(env);
  return Boolean(secret) && sameText(mac, await hmac(secret, `s:${expires}`));
}

/** 보관함 출입 키: 비밀번호로 푼 키에서 뽑은 값. 저장소는 그 값의 지문만 안다 */
async function keyOk(request, meta) {
  const key = request.headers.get("x-key");
  if (!key || !meta?.authHash) return false;
  return sameText(await sha256(key), meta.authHash);
}

/* ── 서버 연결(PC 앱) ── */

async function handleSetup(request, env, path) {
  const server = serverOf(env);
  if (path === "/setup/info" && request.method === "GET") {
    if (!(await serverKeyOk(env, request.headers.get("x-server-key")))) {
      return reply(request, { error: "key", claimed: await server.isClaimed() }, 401);
    }
    return reply(request, { version: VERSION, vault: env.BUCKET ? "r2" : "do", push: true });
  }
  if (path === "/setup/claim" && request.method === "POST") {
    const body = await readSmallJson(request);
    if (!KEY_HASH_PATTERN.test(body?.keyHash || "")) return reply(request, { error: "bad key" }, 400);
    if (await server.isClaimed()) return reply(request, { error: "claimed" }, 409);
    if (env.DOCS && !(await otpOk(env, request.headers.get("x-otp")))) {
      return reply(request, { error: "otp" }, 401);
    }
    if (!(await server.claim(body.keyHash))) return reply(request, { error: "claimed" }, 409);
    return reply(request, { ok: true }, 201);
  }
  return reply(request, { error: "not found" }, 404);
}

/* ── 휴대폰 입장 화면 ── */

function loginPage(message = "", next = "/") {
  const safeNext = /^\/(?!\/)[^\s"<>]*$/.test(next) ? next : "/";
  const html = `<!doctype html>
<html lang="ko">
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex">
<title>코단스 동기화 기록</title>
<link rel="stylesheet" href="/phone.css">
<body class="login">
<main>
  <h1>코단스 동기화 기록</h1>
  <p>PC 코단스의 「내 서버」 설정에 있는 서버 키를 입력합니다. 한 번 입력하면 이 기기에서는 ${SESSION_DAYS}일 동안 다시 묻지 않습니다.</p>
  ${message ? `<p class="warn">${message}</p>` : ""}
  <form method="post" action="/_in">
    <input type="hidden" name="next" value="${safeNext}">
    <input name="key" type="password" autocomplete="off" autocapitalize="off" spellcheck="false"
      placeholder="서버 키" required autofocus>
    <button>열기</button>
  </form>
</main>
</body>
</html>`;
  return new Response(html, {
    status: 401,
    headers: { ...BASE_HEADERS, "content-type": "text/html; charset=utf-8" },
  });
}

/** 배포 직후, PC가 등록하기 전의 첫 화면: 받은 적 없는 서버 키를 묻는 대신 PC에 붙여넣을 주소와 순서를 보인다 */
function welcomePage(origin) {
  const html = `<!doctype html>
<html lang="ko">
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex">
<title>코단스 서버 배포 완료</title>
<link rel="stylesheet" href="/phone.css">
<body class="login">
<main>
  <h1>코단스 서버 배포 완료</h1>
  <p>휴대폰과 다른 PC가 내 PC에 연결될 때 거치는 서버입니다. 아래 주소를 PC 코단스에 등록하면 사용할 수 있습니다.</p>
  <form class="address">
    <input id="address" value="${origin}" readonly aria-label="서버 주소">
    <button>주소 복사</button>
  </form>
  <ol>
    <li>PC 코단스에서 「AI」 → 「세션」 탭 위 휴대폰 아이콘(「원격 제어」) 선택</li>
    <li>「내 서버 연결」을 누르고 주소를 붙여넣은 뒤 「연결」 선택</li>
  </ol>
  <p>처음 등록한 PC가 이 서버의 주인이 되므로 배포한 직후에 등록해야 합니다.</p>
</main>
<script>
  document.querySelector("form").onsubmit = (event) => {
    event.preventDefault();
    const address = document.querySelector("#address");
    address.select();
    navigator.clipboard.writeText(address.value).then(() => {
      document.querySelector("button").textContent = "복사 완료";
    });
  };
</script>
</body>
</html>`;
  return new Response(html, {
    headers: { ...BASE_HEADERS, "content-type": "text/html; charset=utf-8" },
  });
}

async function handleLogin(request, env) {
  const form = await request.formData();
  const key = String(form.get("key") || "").trim();
  const next = String(form.get("next") || "/");
  if (!(await serverKeyOk(env, key))) return loginPage("서버 키 불일치", next);
  const expires = Math.floor(Date.now() / 1000) + SESSION_DAYS * 86400;
  const mac = await hmac(await sessionSecret(env), `s:${expires}`);
  return new Response(null, {
    status: 303,
    headers: {
      ...BASE_HEADERS,
      location: /^\/(?!\/)/.test(next) ? next : "/",
      "set-cookie": `hba=${expires}.${mac}; Max-Age=${SESSION_DAYS * 86400}; Path=/; HttpOnly; Secure; SameSite=Lax`,
    },
  });
}

/* ── 자료 창구 ── */

async function handleApi(request, env, path) {
  const vault = vaultOf(env);
  const meta = await loadMeta(vault);
  const byKey = await keyOk(request, meta);

  if (path === "/api/meta") {
    const byOwner = byKey || (await serverKeyOk(env, request.headers.get("x-server-key")));
    if (request.method === "GET") {
      if (!byOwner && !(await signedIn(request, env))) return reply(request, { error: "key" }, 401);
      return reply(request, { meta });
    }
    if (request.method === "PUT") {
      // 처음 만들 때는 서버 키로, 그 뒤 비밀번호를 바꿀 때는 지금 보관함 키로만
      if (meta ? !byKey : !byOwner) return reply(request, { error: "denied" }, 403);
      const next = await request.json();
      if (!next?.authHash || !next?.wrapPass || !next?.wrapRecovery) {
        return reply(request, { error: "bad meta" }, 400);
      }
      await vault.put(META_KEY, JSON.stringify(next));
      return reply(request, { ok: true });
    }
  }

  if (!byKey) return reply(request, { error: "key" }, 401);

  if (path === "/api/list" && request.method === "GET") {
    const items = (await vault.list()).filter((item) => KEY_PATTERN.test(item.key));
    return reply(request, { items });
  }

  const key = decodeURIComponent(path.slice("/api/o/".length));
  if (!path.startsWith("/api/o/") || !KEY_PATTERN.test(key)) {
    return reply(request, { error: "not found" }, 404);
  }
  if (request.method === "GET") {
    const object = await vault.get(key);
    if (!object) return reply(request, { error: "not found" }, 404);
    return reply(request, object.body, 200, {
      "content-type": "application/octet-stream",
      etag: object.etag,
    });
  }
  if (request.method === "PUT") {
    if (!env.BUCKET && Number(request.headers.get("content-length") || 0) > FILE_LIMIT) {
      return reply(request, { error: "too-big", limit: FILE_LIMIT }, 413);
    }
    const body = env.BUCKET ? request.body : await request.arrayBuffer();
    if (!env.BUCKET && body.byteLength > FILE_LIMIT) {
      return reply(request, { error: "too-big", limit: FILE_LIMIT }, 413);
    }
    await vault.put(key, body);
    return reply(request, { ok: true });
  }
  if (request.method === "DELETE") {
    await vault.delete(key);
    return reply(request, { ok: true });
  }
  return reply(request, { error: "method" }, 405);
}

/* ── 자동 업데이트 파일(공개, R2가 붙은 서버만) ── */

async function handleUpdate(env, path) {
  const object = await env.BUCKET.get(path.slice(1));
  if (!object) return notFound();
  const type = path.endsWith(".json")
    ? "application/json"
    : path.endsWith(".apk")
      ? "application/vnd.android.package-archive"
      : "application/octet-stream";
  return new Response(object.body, {
    headers: { ...BASE_HEADERS, "content-type": type, "content-length": String(object.size) },
  });
}

/* ── 웹 푸시: 내용 없는 알림만 보낸다. 무엇을 기다리는지는 휴대폰이 열고 PC에서 받는다 ── */

/** 설정에 넣은 알림 키가 있으면 그것(예전 구독 유지), 없으면 서버가 연결 때 만든 키 */
async function vapidKeys(env) {
  if (env.VAPID_PUBLIC && env.VAPID_PRIVATE_JWK) {
    return { publicKey: env.VAPID_PUBLIC, privateJwk: JSON.parse(env.VAPID_PRIVATE_JWK) };
  }
  return serverOf(env).vapid();
}

async function vapidHeader(keys, endpoint, subject) {
  const key = await crypto.subtle.importKey(
    "jwk",
    keys.privateJwk,
    { name: "ECDSA", namedCurve: "P-256" },
    false,
    ["sign"],
  );
  const head = base64url(encoder.encode(JSON.stringify({ typ: "JWT", alg: "ES256" })));
  const claims = {
    aud: new URL(endpoint).origin,
    exp: Math.floor(Date.now() / 1000) + 12 * 3600,
    sub: subject,
  };
  const body = base64url(encoder.encode(JSON.stringify(claims)));
  const signature = await crypto.subtle.sign(
    { name: "ECDSA", hash: "SHA-256" },
    key,
    encoder.encode(`${head}.${body}`),
  );
  return `vapid t=${head}.${body}.${base64url(signature)}, k=${keys.publicKey}`;
}

/** 보냈으면 true, 구독이 사라졌으면 "gone" */
async function sendPush(keys, sub, subject) {
  const response = await fetch(sub.endpoint, {
    method: "POST",
    headers: {
      Authorization: await vapidHeader(keys, sub.endpoint, subject),
      TTL: "3600",
      Urgency: "high",
      "Content-Length": "0",
    },
  });
  if (response.status === 404 || response.status === 410) return "gone";
  return response.ok;
}

/* ── 원격 이어 하기: 방 ── */

const ROOM_PATTERN = /^[A-Za-z0-9_-]{16,64}$/;
const DEV_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;
const FRAME_LIMIT = 512 * 1024;
const SNAP_LIMIT = 1024 * 1024;
const QUEUE_LIMIT = 300;
const QUEUE_DAYS = 7;
const HELLO_MS = 5000;
const FAIL_LIMIT = 5;
const LOCK_MS = 60_000;
const OPEN = 1;
const PUSH_GAP_MS = 60_000;
const PUSH_LIMIT = 4096;

const byteLength = (value) => encoder.encode(value).byteLength;

/** 방 하나 = PC 하나. PC와 기기 소켓을 잇고, PC가 없을 때 기기 말을 쌓아 둔다. 내용(d)은 열지 않는다. */
export class AgentRoom extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    ctx.blockConcurrencyWhile(async () => {
      ctx.storage.sql.exec(`
        CREATE TABLE IF NOT EXISTS devices (
          dev TEXT PRIMARY KEY,
          token_hash TEXT NOT NULL,
          name TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS snaps (
          dev TEXT PRIMARY KEY,
          d TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS inbox (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          dev TEXT NOT NULL,
          d TEXT NOT NULL,
          at INTEGER NOT NULL
        );
        CREATE TABLE IF NOT EXISTS pushes (
          dev TEXT PRIMARY KEY,
          sub TEXT NOT NULL,
          sent INTEGER NOT NULL DEFAULT 0
        );
      `);
      // 기기마다 마지막으로 붙은 때(같은 이름 기기 구분용)
      const columns = ctx.storage.sql.exec("PRAGMA table_info(devices)").toArray();
      if (!columns.some((column) => column.name === "seen")) {
        ctx.storage.sql.exec("ALTER TABLE devices ADD COLUMN seen INTEGER NOT NULL DEFAULT 0");
      }
    });
    this.env = env;
  }

  async fetch(request) {
    if (request.headers.get("upgrade") !== "websocket") {
      return new Response("websocket only", { status: 426 });
    }
    const pair = new WebSocketPair();
    const [client, server] = Object.values(pair);
    // 태그는 받을 때만 붙일 수 있어 역할은 인증 뒤 attachment에 적는다. origin은 알림 서명의 sub로 쓴다
    this.ctx.acceptWebSocket(server, ["rc"]);
    server.serializeAttachment({
      role: null,
      dev: null,
      at: Date.now(),
      origin: new URL(request.url).origin,
    });
    await this.scheduleAlarm();
    return new Response(null, { status: 101, webSocket: client });
  }

  /* 소켓 고르기 */

  liveSockets(except) {
    return this.ctx
      .getWebSockets("rc")
      .filter((ws) => ws !== except && ws.readyState === OPEN);
  }

  socketsOf(role, dev, except) {
    return this.liveSockets(except).filter((ws) => {
      const info = ws.deserializeAttachment();
      return info?.role === role && (dev === undefined || info.dev === dev);
    });
  }

  pcOnline(except) {
    return this.socketsOf("pc", undefined, except).length > 0;
  }

  send(ws, message) {
    try {
      ws.send(JSON.stringify(message));
    } catch {
      // 닫히는 중인 소켓: 다음 접속 때 상태를 다시 받는다
    }
  }

  drop(ws, code, why) {
    this.send(ws, { t: "err", why });
    try {
      ws.close(code, why);
    } catch {
      // 이미 닫힘
    }
  }

  tellDevices(message, except) {
    for (const ws of this.socketsOf("dev", undefined, except)) this.send(ws, message);
  }

  tellDeviceList(except) {
    const online = new Set(
      this.socketsOf("dev", undefined, except).map((ws) => ws.deserializeAttachment().dev),
    );
    const pushing = new Set(
      this.ctx.storage.sql.exec("SELECT dev FROM pushes").toArray().map((row) => row.dev),
    );
    const list = this.ctx.storage.sql
      .exec("SELECT dev, name, seen FROM devices ORDER BY name")
      .toArray()
      .map((row) => ({
        dev: row.dev,
        name: row.name,
        seen: row.seen || 0,
        online: online.has(row.dev),
        push: pushing.has(row.dev),
      }));
    for (const ws of this.socketsOf("pc", undefined, except)) this.send(ws, { t: "devs", list });
  }

  /* 알람: 인증 마감(5초)과 쌓인 말 보관 기한(7일)을 하나로 */

  async scheduleAlarm() {
    const now = Date.now();
    const pending = this.liveSockets()
      .map((ws) => ws.deserializeAttachment())
      .filter((info) => !info?.role)
      .map((info) => info.at + HELLO_MS + 100);
    const oldest = this.ctx.storage.sql.exec("SELECT MIN(at) AS at FROM inbox").one().at;
    const times = [...pending];
    if (oldest) times.push(oldest + QUEUE_DAYS * 86_400_000);
    if (!times.length) return;
    const next = Math.max(Math.min(...times), now + 100);
    const current = await this.ctx.storage.getAlarm();
    if (!current || current > next || current < now) await this.ctx.storage.setAlarm(next);
  }

  async alarm() {
    const now = Date.now();
    for (const ws of this.liveSockets()) {
      const info = ws.deserializeAttachment();
      if (!info?.role && now - info.at >= HELLO_MS) this.drop(ws, 4001, "hello-timeout");
    }
    this.pruneInbox(now);
    await this.scheduleAlarm();
  }

  pruneInbox(now = Date.now()) {
    this.ctx.storage.sql.exec("DELETE FROM inbox WHERE at < ?", now - QUEUE_DAYS * 86_400_000);
    this.ctx.storage.sql.exec(
      "DELETE FROM inbox WHERE id NOT IN (SELECT id FROM inbox ORDER BY id DESC LIMIT ?)",
      QUEUE_LIMIT,
    );
  }

  /* 인증 */

  /** 이미 있는 방은 방 secret으로, 새 방은 서버 키까지 맞아야 만든다. 통과면 "", 아니면 까닭 */
  async pcRefusal(frame) {
    const hash = await sha256(frame.secret);
    const saved = await this.ctx.storage.get("secretHash");
    if (saved) return sameText(hash, saved) ? "" : "auth";
    if (!(await serverKeyOk(this.env, frame.serverKey))) return "server-key";
    const raced = await this.ctx.storage.get("secretHash");
    if (raced) return sameText(hash, raced) ? "" : "auth";
    await this.ctx.storage.put("secretHash", hash);
    return "";
  }

  async hello(ws, frame) {
    const lockUntil = (await this.ctx.storage.get("lockUntil")) || 0;
    if (lockUntil > Date.now()) return this.drop(ws, 4029, "locked");

    let refusal = "auth";
    if (frame.role === "pc" && typeof frame.secret === "string" && frame.secret.length >= 16) {
      refusal = await this.pcRefusal(frame);
    } else if (
      frame.role === "dev" &&
      DEV_PATTERN.test(frame.dev || "") &&
      typeof frame.token === "string"
    ) {
      const row = this.ctx.storage.sql
        .exec("SELECT token_hash FROM devices WHERE dev = ?", frame.dev)
        .toArray()[0];
      refusal = row && sameText(await sha256(frame.token), row.token_hash) ? "" : "auth";
    }

    if (refusal) {
      const fails = ((await this.ctx.storage.get("fails")) || 0) + 1;
      if (fails >= FAIL_LIMIT) {
        await this.ctx.storage.put({ fails: 0, lockUntil: Date.now() + LOCK_MS });
      } else {
        await this.ctx.storage.put("fails", fails);
      }
      return this.drop(ws, 4003, refusal);
    }
    await this.ctx.storage.put("fails", 0);
    const { origin } = ws.deserializeAttachment();

    if (frame.role === "pc") {
      // PC는 하나만: 새로 붙은 쪽이 이긴다(재시작·네트워크 바뀜)
      for (const old of this.socketsOf("pc", undefined, ws)) this.drop(old, 4000, "replaced");
      ws.serializeAttachment({ role: "pc", dev: null, at: Date.now(), origin });
      this.send(ws, { t: "ok", role: "pc" });
      this.tellDeviceList();
      this.flushInbox(ws);
      this.tellDevices({ t: "pc", on: true });
      return;
    }

    for (const old of this.socketsOf("dev", frame.dev, ws)) this.drop(old, 4000, "replaced");
    ws.serializeAttachment({ role: "dev", dev: frame.dev, at: Date.now(), hidden: false, origin });
    this.ctx.storage.sql.exec("UPDATE devices SET seen = ? WHERE dev = ?", Date.now(), frame.dev);
    this.send(ws, { t: "ok", role: "dev" });
    const on = this.pcOnline();
    this.send(ws, { t: "pc", on });
    if (!on) {
      const snap = this.ctx.storage.sql
        .exec("SELECT d FROM snaps WHERE dev = ?", frame.dev)
        .toArray()[0];
      if (snap) this.send(ws, { t: "snap", d: JSON.parse(snap.d) });
    }
    this.tellDeviceList();
  }

  flushInbox(pc) {
    this.pruneInbox();
    const rows = this.ctx.storage.sql
      .exec("SELECT id, dev, d, at FROM inbox ORDER BY id")
      .toArray();
    for (const row of rows) this.send(pc, { t: "msg", dev: row.dev, d: JSON.parse(row.d), at: row.at });
    if (rows.length) {
      this.ctx.storage.sql.exec("DELETE FROM inbox WHERE id <= ?", rows[rows.length - 1].id);
    }
  }

  /* 프레임 */

  async webSocketMessage(ws, message) {
    if (typeof message !== "string") return this.send(ws, { t: "err", why: "text-only" });
    if (message.length > FRAME_LIMIT || byteLength(message) > FRAME_LIMIT) {
      return this.send(ws, { t: "err", why: "too-big" });
    }
    let frame;
    try {
      frame = JSON.parse(message);
    } catch {
      return this.send(ws, { t: "err", why: "bad-json" });
    }
    const info = ws.deserializeAttachment();

    if (!info?.role) {
      if (frame?.t !== "hello") return this.drop(ws, 4003, "hello-first");
      return this.hello(ws, frame);
    }
    if (info.role === "pc") return this.fromPc(ws, frame);
    return this.fromDevice(ws, info.dev, frame);
  }

  fromPc(ws, frame) {
    switch (frame?.t) {
      case "to": {
        const targets = frame.dev === "*"
          ? this.socketsOf("dev")
          : this.socketsOf("dev", String(frame.dev));
        for (const target of targets) this.send(target, { t: "msg", d: frame.d });
        return;
      }
      case "snap": {
        const known = this.ctx.storage.sql
          .exec("SELECT dev FROM devices WHERE dev = ?", String(frame.dev))
          .toArray().length;
        if (!known) return this.send(ws, { t: "err", why: "no-dev" });
        const body = JSON.stringify(frame.d ?? null);
        if (byteLength(body) > SNAP_LIMIT) return this.send(ws, { t: "err", why: "too-big" });
        this.ctx.storage.sql.exec(
          "INSERT INTO snaps (dev, d) VALUES (?, ?) ON CONFLICT(dev) DO UPDATE SET d = excluded.d",
          frame.dev,
          body,
        );
        return;
      }
      case "allow-dev": {
        if (!DEV_PATTERN.test(frame.dev || "") || !/^[0-9a-f]{64}$/.test(frame.tokenHash || "")) {
          return this.send(ws, { t: "err", why: "bad-dev" });
        }
        const name = String(frame.name || "기기").slice(0, 100);
        this.ctx.storage.sql.exec(
          `INSERT INTO devices (dev, token_hash, name) VALUES (?, ?, ?)
           ON CONFLICT(dev) DO UPDATE SET token_hash = excluded.token_hash, name = excluded.name`,
          frame.dev,
          frame.tokenHash,
          name,
        );
        this.tellDeviceList();
        return;
      }
      case "push":
        return this.pushDevices(ws.deserializeAttachment().origin);
      case "remove-dev": {
        const dev = String(frame.dev);
        this.ctx.storage.sql.exec("DELETE FROM devices WHERE dev = ?", dev);
        this.ctx.storage.sql.exec("DELETE FROM snaps WHERE dev = ?", dev);
        this.ctx.storage.sql.exec("DELETE FROM pushes WHERE dev = ?", dev);
        for (const target of this.socketsOf("dev", dev)) this.drop(target, 4004, "removed");
        this.tellDeviceList();
        return;
      }
      default:
        this.send(ws, { t: "err", why: "unknown" });
    }
  }

  /** PC가 「응답 대기가 생겼다」고 알리면, 화면을 보고 있지 않은 기기에만 내용 없는 알림을 보낸다 */
  async pushDevices(origin) {
    const keys = await vapidKeys(this.env);
    if (!keys) return;
    const watching = new Set(
      this.socketsOf("dev")
        .map((ws) => ws.deserializeAttachment())
        .filter((info) => !info.hidden)
        .map((info) => info.dev),
    );
    const now = Date.now();
    const rows = this.ctx.storage.sql.exec("SELECT dev, sub, sent FROM pushes").toArray();
    for (const row of rows) {
      if (watching.has(row.dev) || now - row.sent < PUSH_GAP_MS) continue;
      this.ctx.storage.sql.exec("UPDATE pushes SET sent = ? WHERE dev = ?", now, row.dev);
      try {
        if ((await sendPush(keys, JSON.parse(row.sub), origin)) === "gone") {
          this.ctx.storage.sql.exec("DELETE FROM pushes WHERE dev = ?", row.dev);
          this.tellDeviceList();
        }
      } catch {
        // 푸시 서비스가 잠깐 안 받으면 다음 응답 대기 때 다시 보낸다
      }
    }
  }

  async fromDevice(ws, dev, frame) {
    if (frame?.t === "vis") {
      ws.serializeAttachment({ ...ws.deserializeAttachment(), hidden: Boolean(frame.hidden) });
      return;
    }
    if (frame?.t === "push-sub") {
      const sub = frame.sub;
      if (sub === null) {
        this.ctx.storage.sql.exec("DELETE FROM pushes WHERE dev = ?", dev);
      } else {
        const body = JSON.stringify(sub);
        const endpoint = typeof sub?.endpoint === "string" ? sub.endpoint : "";
        if (!endpoint.startsWith("https://") || body.length > PUSH_LIMIT) {
          return this.send(ws, { t: "err", why: "bad-sub" });
        }
        this.ctx.storage.sql.exec(
          "INSERT INTO pushes (dev, sub) VALUES (?, ?) ON CONFLICT(dev) DO UPDATE SET sub = excluded.sub",
          dev,
          body,
        );
      }
      this.tellDeviceList();
      return;
    }
    if (frame?.t !== "up") return this.send(ws, { t: "err", why: "unknown" });
    const [pc] = this.socketsOf("pc");
    if (pc) return this.send(pc, { t: "msg", dev, d: frame.d });
    this.ctx.storage.sql.exec(
      "INSERT INTO inbox (dev, d, at) VALUES (?, ?, ?)",
      dev,
      JSON.stringify(frame.d ?? null),
      Date.now(),
    );
    this.pruneInbox();
    await this.scheduleAlarm();
  }

  async webSocketClose(ws, code, reason) {
    const info = ws.deserializeAttachment();
    try {
      ws.close(code, reason);
    } catch {
      // 이미 닫힘
    }
    if (info?.role === "pc" && !this.pcOnline(ws)) this.tellDevices({ t: "pc", on: false }, ws);
    if (info?.role === "dev") this.tellDeviceList(ws);
  }

  async webSocketError(ws) {
    await this.webSocketClose(ws, 1011, "error");
  }
}

/* ── 원격 이어 하기: 짝짓기 칸 ── */

const PAIR_MS = 5 * 60_000;
const PAIR_READS = 10;

/**
 * 6자리 번호 하나에 사는 칸. PC 공개키 → 기기 답 → 잠긴 기기 키 순으로 한 번씩만 오간다.
 * 번호는 5분, 기기가 답한 뒤에는 숫자 확인에 다시 5분을 준다(기기 화면의 남은 시간과 같다).
 */
export class AgentPair extends DurableObject {
  async alarm() {
    await this.clear();
  }

  async clear() {
    await this.ctx.storage.deleteAlarm();
    await this.ctx.storage.deleteAll();
  }

  /** 알람이 늦어도 시간이 지난 칸은 없는 것으로 본다 */
  async state() {
    const offer = await this.ctx.storage.get("offer");
    if (offer && Date.now() > (offer.until || offer.at + PAIR_MS)) {
      await this.clear();
      return null;
    }
    return offer || null;
  }

  async putOffer(pcPub, name) {
    if (await this.state()) return { status: 409 };
    const until = Date.now() + PAIR_MS;
    await this.ctx.storage.put("offer", { pcPub, name, at: Date.now(), until, reads: 0 });
    await this.ctx.storage.setAlarm(until);
    return { status: 201 };
  }

  async getOffer() {
    const offer = await this.state();
    if (!offer) return { status: 404 };
    offer.reads += 1;
    if (offer.reads > PAIR_READS) {
      await this.clear();
      return { status: 429 };
    }
    await this.ctx.storage.put("offer", offer);
    return { status: 200, body: { pcPub: offer.pcPub, name: offer.name } };
  }

  async putAnswer(devPub, devName) {
    const offer = await this.state();
    if (!offer) return { status: 404 };
    if (await this.ctx.storage.get("answer")) return { status: 409 };
    offer.until = Date.now() + PAIR_MS;
    await this.ctx.storage.put({ offer, answer: { devPub, devName } });
    await this.ctx.storage.setAlarm(offer.until);
    return { status: 201, body: { left: PAIR_MS } };
  }

  async getAnswer() {
    const offer = await this.state();
    if (!offer) return { status: 404 };
    const answer = await this.ctx.storage.get("answer");
    if (!answer) return { status: 204 };
    return { status: 200, body: { ...answer, left: offer.until - Date.now() } };
  }

  async putDone(room, box) {
    if (!(await this.state())) return { status: 404 };
    if (!(await this.ctx.storage.get("answer"))) return { status: 409 };
    if (await this.ctx.storage.get("done")) return { status: 409 };
    await this.ctx.storage.put("done", { room, box });
    return { status: 201 };
  }

  async getDone() {
    if (!(await this.state())) return { status: 404 };
    const done = await this.ctx.storage.get("done");
    if (!done) return { status: 204 };
    await this.clear();
    return { status: 200, body: done };
  }
}

/* ── 원격 이어 하기: 창구 ── */

const PAIR_CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, PUT, POST, OPTIONS",
  "Access-Control-Allow-Headers": "content-type, x-server-key",
  "Access-Control-Max-Age": "86400",
};
const PUB_PATTERN = /^[A-Za-z0-9_-]{40,200}$/;
const BOX_PATTERN = /^[A-Za-z0-9_-]{16,4096}$/;

function pairReply(status, body) {
  const headers = { ...BASE_HEADERS, ...PAIR_CORS };
  if (body === undefined || status === 204) return new Response(null, { status, headers });
  headers["content-type"] = "application/json; charset=utf-8";
  return new Response(JSON.stringify(body), { status, headers });
}

const shortName = (value) => String(value || "").slice(0, 100);

async function handlePair(request, env, path) {
  if (request.method === "OPTIONS") return pairReply(204);
  const match = path.match(/^\/rc\/pair\/(\d{6})(?:\/(answer|done))?$/);
  if (!match) return pairReply(404, { error: "not found" });
  const [, code, step = "offer"] = match;
  const cell = env.AGENT_PAIR.get(env.AGENT_PAIR.idFromName(`pair:${code}`));
  const writing = request.method === "PUT" || request.method === "POST";
  const body = writing ? await readSmallJson(request) : null;
  if (writing && !body) return pairReply(400, { error: "bad body" });

  let result;
  if (step === "offer" && request.method === "PUT") {
    if (!(await serverKeyOk(env, request.headers.get("x-server-key")))) {
      return pairReply(401, { error: "server-key" });
    }
    if (!PUB_PATTERN.test(body.pcPub || "")) return pairReply(400, { error: "bad key" });
    result = await cell.putOffer(body.pcPub, shortName(body.name));
  } else if (step === "offer" && request.method === "GET") {
    result = await cell.getOffer();
  } else if (step === "answer" && request.method === "POST") {
    if (!PUB_PATTERN.test(body.devPub || "")) return pairReply(400, { error: "bad key" });
    result = await cell.putAnswer(body.devPub, shortName(body.devName));
  } else if (step === "answer" && request.method === "GET") {
    result = await cell.getAnswer();
  } else if (step === "done" && request.method === "POST") {
    if (!ROOM_PATTERN.test(body.room || "") || !BOX_PATTERN.test(body.box || "")) {
      return pairReply(400, { error: "bad box" });
    }
    result = await cell.putDone(body.room, body.box);
  } else if (step === "done" && request.method === "GET") {
    result = await cell.getDone();
  } else {
    return pairReply(405, { error: "method" });
  }
  return pairReply(result.status, result.body ?? (result.status === 204 ? undefined : {}));
}

function handleRoom(request, env, url) {
  const room = url.searchParams.get("room") || "";
  if (!ROOM_PATTERN.test(room)) return new Response("bad room", { status: 400, headers: BASE_HEADERS });
  if (request.headers.get("upgrade") !== "websocket") {
    return new Response("websocket only", { status: 426, headers: BASE_HEADERS });
  }
  return env.AGENT_ROOM.get(env.AGENT_ROOM.idFromName(room)).fetch(request);
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const path = url.pathname;

    if (path.startsWith("/rc/pair/")) return handlePair(request, env, path);
    if (path === "/rc/ws") return handleRoom(request, env, url);
    if (path === "/rc/push-key") {
      const keys = await vapidKeys(env);
      return reply(request, { key: keys?.publicKey || "" });
    }
    if (request.method === "OPTIONS") return reply(request, null, 204);
    if (path.startsWith("/setup/")) return handleSetup(request, env, path);
    if (path.startsWith("/update/")) return env.BUCKET ? handleUpdate(env, path) : notFound();
    if (path.startsWith("/api/")) return handleApi(request, env, path);
    if (path === "/_in" && request.method === "POST") return handleLogin(request, env);
    if (request.method !== "GET" && request.method !== "HEAD") return notFound();
    if (path === "/phone.css") return env.ASSETS.fetch(request);
    // 원격 화면은 짝지은 기기 키로 지켜진다 — 서버 키 없이 열고, QR 주소의 #pair가 입장 화면에서 사라지지 않게
    const remotePage = path === "/rc" || path.startsWith("/rc/") || path === "/rccrypto.js";
    if (!remotePage && !(await signedIn(request, env))) {
      if (!(await serverOf(env).isClaimed())) return welcomePage(url.origin);
      return loginPage("", path + url.search);
    }

    const response = await env.ASSETS.fetch(request);
    const out = new Response(response.body, response);
    for (const [name, value] of Object.entries(BASE_HEADERS)) out.headers.set(name, value);
    return out;
  },
};
