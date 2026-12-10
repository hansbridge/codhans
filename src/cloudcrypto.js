// 코단스 — 잠그기·풀기(종단간 암호화): PC 앱과 휴대폰 화면이 같은 파일을 쓴다 (2026-12-05)
// 비밀번호 → 열쇠 덮개(PBKDF2) → 진짜 열쇠(DK)를 감싸 보관. DK에서 내용 잠금 열쇠와 저장소 출입 열쇠를 뽑는다.
const subtle = crypto.subtle;
const text = new TextEncoder();
const PASS_ROUNDS = 600_000;

/* ── 바이트 바꾸기 ── */

export function toBase64(bytes) {
  let binary = "";
  const view = new Uint8Array(bytes);
  for (let index = 0; index < view.length; index += 0x8000) {
    binary += String.fromCharCode(...view.subarray(index, index + 0x8000));
  }
  return btoa(binary);
}

export function fromBase64(value) {
  return Uint8Array.from(atob(value), (ch) => ch.charCodeAt(0));
}

const toHex = (bytes) =>
  [...new Uint8Array(bytes)].map((byte) => byte.toString(16).padStart(2, "0")).join("");

const random = (length) => crypto.getRandomValues(new Uint8Array(length));

/* ── 감싸기 ── */

async function seal(key, bytes) {
  const iv = random(12);
  const body = new Uint8Array(await subtle.encrypt({ name: "AES-GCM", iv }, key, bytes));
  const out = new Uint8Array(12 + body.length);
  out.set(iv);
  out.set(body, 12);
  return out;
}

async function open(key, bytes) {
  const view = new Uint8Array(bytes);
  return new Uint8Array(
    await subtle.decrypt({ name: "AES-GCM", iv: view.subarray(0, 12) }, key, view.subarray(12)),
  );
}

async function passKey(password, salt, rounds) {
  const base = await subtle.importKey("raw", text.encode(password), "PBKDF2", false, ["deriveKey"]);
  return subtle.deriveKey(
    { name: "PBKDF2", salt, iterations: rounds, hash: "SHA-256" },
    base,
    { name: "AES-GCM", length: 256 },
    false,
    ["encrypt", "decrypt"],
  );
}

/** 복구 열쇠: 사람이 옮겨 적을 수 있는 32글자(5글자씩 끊음) */
function recoveryText(bytes) {
  const alphabet = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  return [...bytes]
    .map((byte) => alphabet[byte % 32])
    .join("")
    .match(/.{1,4}/g)
    .join("-");
}

async function recoveryKey(recovery) {
  const normalized = recovery.toUpperCase().replace(/[^A-Z0-9]/g, "");
  const hash = await subtle.digest("SHA-256", text.encode(normalized));
  return subtle.importKey("raw", hash, "AES-GCM", false, ["encrypt", "decrypt"]);
}

/* ── 처음 설정·비밀번호·복구 ── */

/** 새 열쇠를 만들고, 저장소에 둘 덮개 정보(meta)와 한 번만 보여 줄 복구 열쇠를 돌려준다. */
export async function createVault(password) {
  const dk = random(32);
  const salt = random(16);
  const recovery = recoveryText(random(32));
  const keys = await keysFrom(dk);
  const meta = {
    v: 1,
    salt: toBase64(salt),
    rounds: PASS_ROUNDS,
    wrapPass: toBase64(await seal(await passKey(password, salt, PASS_ROUNDS), dk)),
    wrapRecovery: toBase64(await seal(await recoveryKey(recovery), dk)),
    authHash: keys.authHash,
  };
  return { dk, meta, recovery, keys };
}

export async function unlockWithPassword(meta, password) {
  const key = await passKey(password, fromBase64(meta.salt), meta.rounds);
  return open(key, fromBase64(meta.wrapPass));
}

export async function unlockWithRecovery(meta, recovery) {
  return open(await recoveryKey(recovery), fromBase64(meta.wrapRecovery));
}

/** 비밀번호를 바꾼다(복구 열쇠는 그대로). */
export async function rewrapPassword(meta, dk, password) {
  const salt = random(16);
  return {
    ...meta,
    salt: toBase64(salt),
    rounds: PASS_ROUNDS,
    wrapPass: toBase64(await seal(await passKey(password, salt, PASS_ROUNDS), dk)),
  };
}

/* ── 열쇠 뽑기 ── */

/** DK(32바이트) → 내용 잠금 열쇠와 저장소 출입 열쇠(authKey) */
export async function keysFrom(dk) {
  const base = await subtle.importKey("raw", dk, "HKDF", false, ["deriveKey", "deriveBits"]);
  return keysFromBase(base);
}

/** 휴대폰은 DK를 꺼낼 수 없는 열쇠로만 보관한다. 그 열쇠에서 같은 두 열쇠를 뽑는다. */
export async function keysFromBase(base) {
  const salt = new Uint8Array(0);
  const data = await subtle.deriveKey(
    { name: "HKDF", hash: "SHA-256", salt, info: text.encode("hans-agents data") },
    base,
    { name: "AES-GCM", length: 256 },
    false,
    ["encrypt", "decrypt"],
  );
  const auth = toHex(
    await subtle.deriveBits(
      { name: "HKDF", hash: "SHA-256", salt, info: text.encode("hans-agents auth") },
      base,
      256,
    ),
  );
  const authHash = toHex(await subtle.digest("SHA-256", text.encode(auth)));
  return { data, auth, authHash, base };
}

export const importBase = (dk) =>
  subtle.importKey("raw", dk, "HKDF", false, ["deriveKey", "deriveBits"]);

/* ── 내용 잠그기·풀기 ── */

async function pipe(bytes, stream) {
  const piped = new Blob([bytes]).stream().pipeThrough(stream);
  return new Uint8Array(await new Response(piped).arrayBuffer());
}

/** 자료(JSON)를 줄이고(gzip) 잠근다 */
export async function sealJson(keys, value) {
  const packed = await pipe(text.encode(JSON.stringify(value)), new CompressionStream("gzip"));
  return seal(keys.data, packed);
}

export async function openJson(keys, bytes) {
  const packed = await open(keys.data, bytes);
  const plainBytes = await pipe(packed, new DecompressionStream("gzip"));
  return JSON.parse(new TextDecoder().decode(plainBytes));
}

export const sealBytes = (keys, bytes) => seal(keys.data, bytes);
export const openBytes = (keys, bytes) => open(keys.data, bytes);
