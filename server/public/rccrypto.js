// 코단스 — 원격 이어 하기 잠그기·풀기: PC 앱·휴대폰·웹이 같은 파일을 쓴다(WebCrypto만) (2026-12-08)
// 짝짓기는 ECDH P-256으로 한 번 쓸 열쇠를 만들어 기기 열쇠(32B)·토큰을 건넨다. 그 뒤 대화는 기기 열쇠로 잠근다.
const subtle = crypto.subtle;
const text = new TextEncoder();
const CURVE = { name: "ECDH", namedCurve: "P-256" };

/* ── 바이트 바꾸기 ── */

function toBase64Url(bytes) {
  let binary = "";
  const view = new Uint8Array(bytes);
  for (let index = 0; index < view.length; index += 0x8000) {
    binary += String.fromCharCode(...view.subarray(index, index + 0x8000));
  }
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function fromBase64Url(value) {
  const base64 = value.replace(/-/g, "+").replace(/_/g, "/");
  const padded = base64 + "=".repeat((4 - (base64.length % 4)) % 4);
  return Uint8Array.from(atob(padded), (ch) => ch.charCodeAt(0));
}

const toHex = (bytes) =>
  [...new Uint8Array(bytes)].map((byte) => byte.toString(16).padStart(2, "0")).join("");

const random = (length) => crypto.getRandomValues(new Uint8Array(length));

/* ── 짝짓기 ── */

/** 짝짓기 한 번에 쓸 키쌍. 개인키는 꺼낼 수 없게 두고, 공개키만 raw base64url로 건넨다. */
export async function makePairKeys() {
  const keys = await subtle.generateKey(CURVE, false, ["deriveBits"]);
  const publicRaw = await subtle.exportKey("raw", keys.publicKey);
  return { privateKey: keys.privateKey, publicKey: toBase64Url(publicRaw) };
}

/** 내 개인키 + 상대 공개키 + 6자리 번호 → 짝짓기 열쇠(AES-GCM-256) */
export async function pairKey(myPrivate, theirPublicB64, code) {
  const theirs = await subtle.importKey("raw", fromBase64Url(theirPublicB64), CURVE, false, []);
  const shared = await subtle.deriveBits({ name: "ECDH", public: theirs }, myPrivate, 256);
  const base = await subtle.importKey("raw", shared, "HKDF", false, ["deriveKey"]);
  return subtle.deriveKey(
    {
      name: "HKDF",
      hash: "SHA-256",
      salt: text.encode("hans-rc pair"),
      info: text.encode(String(code)),
    },
    base,
    { name: "AES-GCM", length: 256 },
    false,
    ["encrypt", "decrypt"],
  );
}

/** 두 화면에 함께 보일 4자리 확인 숫자. 중계가 공개키를 바꿔치기하면 숫자가 달라진다. */
export async function pairCheck(pcPub, devPub) {
  const hash = new Uint8Array(await subtle.digest("SHA-256", text.encode(`${pcPub}|${devPub}`)));
  const head = new DataView(hash.buffer).getUint32(0);
  return String(head % 10000).padStart(4, "0");
}

/* ── 기기 열쇠 ── */

export const newDeviceKey = () => toBase64Url(random(32));

export const importDeviceKey = (b64) =>
  subtle.importKey("raw", fromBase64Url(b64), "AES-GCM", false, ["encrypt", "decrypt"]);

/* ── 잠그기·풀기 ── */

/** 객체(JSON) → base64url(iv 12바이트 ‖ 암호문) */
export async function seal(key, object) {
  const iv = random(12);
  const body = new Uint8Array(
    await subtle.encrypt({ name: "AES-GCM", iv }, key, text.encode(JSON.stringify(object))),
  );
  const out = new Uint8Array(12 + body.length);
  out.set(iv);
  out.set(body, 12);
  return toBase64Url(out);
}

export async function open(key, sealed) {
  const view = fromBase64Url(sealed);
  const plain = await subtle.decrypt(
    { name: "AES-GCM", iv: view.subarray(0, 12) },
    key,
    view.subarray(12),
  );
  return JSON.parse(new TextDecoder().decode(plain));
}

/* ── 아이디·토큰 ── */

export const randomId = (bytes = 16) => toBase64Url(random(bytes));

/** 중계가 아는 것은 토큰의 지문뿐이다 */
export async function hashToken(value) {
  return toHex(await subtle.digest("SHA-256", text.encode(value)));
}
