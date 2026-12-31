// 코단스 — 내 서버: 원격 제어·휴대폰 알림·보관함이 함께 쓰는, 사용자가 자기 Cloudflare 계정에 올린 서버의
// 주소와 서버 키. 키는 이 PC 윈도우 계정으로 잠가 둔다 (2026-12-10)
import { invoke } from "@tauri-apps/api/core";
import { settings, setSetting } from "./store.js";
import { el, dialog, toast } from "./ui.js";

export const SERVER_GUIDE = "https://github.com/hansbridge/codhans/blob/main/server/README.md";

let testBase = "";
let cachedKey = "";
const listeners = new Set();

/* ── 키 잠그기·풀기 ── */

const encoder = new TextEncoder();
const toB64 = (bytes) => btoa(String.fromCharCode(...bytes));
const fromB64 = (text) => Uint8Array.from(atob(text), (ch) => ch.charCodeAt(0));

async function protect(text) {
  return toB64(await invoke("protect_secret", { bytes: [...encoder.encode(text)] }));
}

async function unprotect(sealed) {
  const bytes = await invoke("unprotect_secret", { bytes: [...fromB64(sealed)] });
  return new TextDecoder().decode(new Uint8Array(bytes));
}

function newKey() {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  return toB64(bytes).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

async function keyHash(key) {
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", encoder.encode(key)));
  return [...digest].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

/* ── 읽기 ── */

export const serverUrl = () => testBase || settings.server?.url || "";
export const hasServer = () => Boolean(serverUrl());
/** 이 PC의 대화를 내보낼 수 있는가. 다른 PC를 보기만 하는 PC는 주소만 있고 키가 없다 */
export const hasServerKey = () => Boolean(testBase || settings.server?.key);

export async function serverKey() {
  if (cachedKey) return cachedKey;
  if (!settings.server?.key) return "";
  cachedKey = await unprotect(settings.server.key).catch(() => "");
  return cachedKey;
}

/** 시험 실행에서만: 중계 주소를 바꿔 끼운다 */
export function setTestBase(url) {
  testBase = url || "";
}

export function onServer(listener) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/** 서버 키를 붙여 부른다 */
export async function serverFetch(path, init = {}) {
  const key = await serverKey();
  return fetch(`${serverUrl()}${path}`, {
    ...init,
    headers: { ...(key ? { "x-server-key": key } : {}), ...(init.headers || {}) },
  });
}

/* ── 연결하기 ── */

function normalize(text) {
  const raw = text.trim();
  if (!raw) return "";
  try {
    const url = new URL(/^https?:\/\//i.test(raw) ? raw : `https://${raw}`);
    return url.origin;
  } catch {
    return "";
  }
}

function field(label, input, hint = "") {
  return el("label.cl-field", {}, [
    el("span", {}, label),
    input,
    hint ? el("small", {}, hint) : null,
  ]);
}

async function claim(url, otp) {
  const key = newKey();
  const response = await fetch(`${url}/setup/claim`, {
    method: "POST",
    headers: { "content-type": "application/json", ...(otp ? { "x-otp": otp } : {}) },
    body: JSON.stringify({ keyHash: await keyHash(key) }),
  });
  return { status: response.status, key };
}

async function save(url, key) {
  const before = settings.server?.url || "";
  // 다른 서버로 옮기면 예전 서버의 원격 방·보관함 연결은 쓸 수 없다
  if (before && before !== url) {
    setSetting("remote", null);
    setSetting("cloud", null);
  }
  setSetting("server", { url, key: await protect(key) });
  cachedKey = key;
  for (const listener of listeners) listener();
  document.dispatchEvent(new CustomEvent("server-changed"));
}

/**
 * 휴대폰은 서버 주소만 기억한다(키는 PC만 쓰고, 휴대폰은 페어링 코드로 연결한다).
 * PC 화면의 페어링 링크(…/rc/#pair=코드)를 통째로 넣어도 된다. 주소가 아니면 false
 */
export function savePhoneServer(text) {
  const url = normalize(text);
  if (!url.includes(".")) return false;
  setSetting("server", { url, key: "" });
  return true;
}

/** 다른 PC에서 한 번에 붙여넣는 연결 정보: 서버 주소에 서버 키를 붙인 글 */
const connectionInfo = (url, key) => `${url}/#key=${key}`;

function parseConnection(text) {
  const [address, key = ""] = text.trim().split("#key=");
  return { url: normalize(address), key: key.trim() };
}

/** 서버가 누구의 것인지 묻는다: mine(키가 맞음) · claimed(다른 PC가 먼저 등록) · fresh(등록 전) */
async function probe(url, key) {
  const response = await fetch(`${url}/setup/info`, {
    headers: key ? { "x-server-key": key } : {},
  });
  const body = await response.json().catch(() => null);
  if (response.ok && body?.version) return "mine";
  if (response.status !== 401 || typeof body?.claimed !== "boolean") return "other";
  return body.claimed ? "claimed" : "fresh";
}

/**
 * 서버 주소 하나만 받고, 서버 상태를 확인한 뒤 필요한 칸(서버 키 또는 OTP)만 더 보인다.
 * 다른 PC에서 복사한 연결 정보를 붙여넣으면 바로 끝난다. lead: 이 자리에서 서버가 왜 필요한지 한 문장
 */
export async function connectServerDialog(
  lead = "이 PC를 내 서버에 등록합니다. 등록한 뒤에는 휴대폰과 다른 PC가 서버를 거쳐 이 PC에 연결됩니다.",
) {
  const address = el("input.field", {
    value: settings.server?.url || "",
    placeholder: "https://codhans-server.내계정.workers.dev",
    spellcheck: false,
  });
  const keyInput = el("input.field", { type: "password", spellcheck: false });
  const otp = el("input.field", { inputmode: "numeric", maxlength: 6, placeholder: "000000" });
  let need = "";
  let error = "";
  let asked = "";

  for (;;) {
    const body = el("div.cl-body", {}, [
      el("p.cl-lead", {}, lead),
      field(
        "서버 주소 또는 연결 정보",
        address,
        "서버를 배포한 뒤 표시된 주소를 입력합니다. 다른 PC를 이미 연결했으면 그 PC의 「다른 PC 추가」에서 복사한 연결 정보를 붙여넣습니다.",
      ),
      need === "key"
        ? field(
            "서버 키",
            keyInput,
            "다른 PC에서 먼저 등록한 서버이므로 본인 서버인지 확인합니다. 등록한 PC의 「다른 PC 추가」에 표시된 키를 입력합니다.",
          )
        : null,
      need === "otp"
        ? field(
            "OTP 6자리",
            otp,
            "첫 등록 때 OTP로 본인을 확인하도록 설정한 서버입니다. OTP 앱에 표시된 번호를 입력합니다.",
          )
        : null,
      error ? el("p.cl-error", {}, error) : null,
      el("p.cl-note", {}, [
        "서버가 없는 경우 ",
        el("a", { href: SERVER_GUIDE, target: "_blank" }, "서버 배포 방법"),
      ]),
    ]);
    body.addEventListener("keydown", (event) => {
      if (event.key === "Enter") body.closest(".dialog")?.querySelector(".primary")?.click();
    });
    const answer = dialog({
      title: "내 서버 연결",
      body,
      buttons: [
        { label: "취소", value: false },
        { label: "연결", value: true, primary: true },
      ],
    });
    ({ key: keyInput, otp })[need]?.focus();
    if (!(await answer)) return false;

    error = "";
    const { url, key: pasted } = parseConnection(address.value);
    if (!url) {
      error = "서버 주소 확인 필요";
      continue;
    }
    if (address.value !== asked) {
      need = "";
      keyInput.value = "";
      otp.value = "";
      asked = address.value;
    }
    try {
      const key = keyInput.value.trim() || pasted;
      const state = await probe(url, key);
      if (state === "mine") {
        await save(url, key);
        toast("내 서버 연결 완료");
        return true;
      }
      if (state === "other") {
        error = "코단스 서버가 아닌 주소";
        continue;
      }
      if (state === "claimed") {
        error = key ? "서버 키 불일치" : "";
        need = "key";
        continue;
      }
      const result = await claim(url, need === "otp" ? otp.value.trim() : "");
      if (result.status === 201) {
        await save(url, result.key);
        toast("내 서버 등록 완료");
        return true;
      }
      if (result.status === 409) {
        need = "key";
        continue;
      }
      if (result.status === 401) {
        error = need === "otp" ? "OTP 번호 불일치" : "";
        need = "otp";
        continue;
      }
      error = `서버 등록 실패 — 응답 ${result.status}`;
    } catch {
      error = "서버 연결 실패 · 주소와 인터넷 연결 확인 필요";
    }
  }
}

/** 다른 PC를 같은 서버에 붙이는 데 쓰는 연결 정보와 서버 키 */
export async function showServerKey() {
  const key = await serverKey();
  if (!key) return;
  const copy = (text, done) => () => {
    navigator.clipboard.writeText(text);
    toast(done);
  };
  await dialog({
    title: "다른 PC 추가",
    body: el("div.cl-body", {}, [
      el(
        "p.cl-lead",
        {},
        "다른 PC에서도 원격 제어를 사용하거나 PC 간 기록을 동기화하려면 그 PC를 같은 서버에 등록합니다. " +
          "아래 연결 정보를 복사해 추가할 PC의 「원격 제어」 → 「내 서버 연결」에 붙여넣습니다.",
      ),
      field(
        "서버 키",
        el("p.cl-recovery", {}, key),
        "서버의 주인을 확인하는 값으로, 연결 정보에 포함되어 있습니다. 키가 있으면 누구나 이 서버를 사용할 수 있으므로 외부에 공개하지 않아야 합니다.",
      ),
    ]),
    buttons: [
      {
        label: "연결 정보 복사",
        primary: true,
        keep: true,
        value: copy(connectionInfo(serverUrl(), key), "연결 정보 복사 완료"),
      },
      { label: "키만 복사", keep: true, value: copy(key, "서버 키 복사 완료") },
      { label: "닫기", value: null },
    ],
  });
}
