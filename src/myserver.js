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
  return el("label.cl-field", {}, [el("span", {}, label), input, hint ? el("small", {}, hint) : null]);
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

async function check(url, key) {
  const response = await fetch(`${url}/setup/info`, { headers: { "x-server-key": key } });
  return response.status;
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

/** 서버 주소를 넣어 연결한다. 처음 연결하는 서버면 키를 만들어 등록하고, 이미 등록된 서버면 키를 받는다 */
export async function connectServerDialog() {
  const address = el("input.field", {
    value: settings.server?.url || "",
    placeholder: "https://codhans-server.내계정.workers.dev",
    spellcheck: false,
  });
  const keyInput = el("input.field", { type: "password", placeholder: "처음이면 비워 두세요", spellcheck: false });
  const otp = el("input.field", { inputmode: "numeric", maxlength: 6, placeholder: "000000" });
  let needOtp = false;
  let error = "";

  for (;;) {
    const body = el("div.cl-body", {}, [
      el(
        "p.cl-lead",
        {},
        "원격 제어·휴대폰 알림·동기화는 내 Cloudflare 계정에 배포한 서버를 거쳐요. " +
          "무료 계정이면 되고, 깃허브 레포 안내의 「Deploy to Cloudflare」 버튼 한 번으로 배포돼요.",
      ),
      el("p.cl-note", {}, [el("a", { href: SERVER_GUIDE, target: "_blank" }, "내 서버 배포 방법 보기")]),
      field("서버 주소", address, "배포 뒤 Cloudflare 화면에 보이는 workers.dev 주소, 또는 연결한 내 도메인"),
      field("서버 키", keyInput, "다른 PC에서 이미 연결했다면 그 PC의 「서버 키 보기」에서 복사해 넣어요"),
      needOtp ? field("이 서버의 OTP 6자리", otp, "이 서버는 처음 연결할 때 OTP를 확인하도록 설정돼 있어요") : null,
      error ? el("p.cl-error", {}, error) : null,
    ]);
    body.addEventListener("keydown", (event) => {
      if (event.key === "Enter") body.closest(".dialog")?.querySelector(".primary")?.click();
    });
    const ok = await dialog({
      title: "내 서버 연결",
      body,
      buttons: [
        { label: "취소", value: false },
        { label: "연결", value: true, primary: true },
      ],
    });
    if (!ok) return false;

    const url = normalize(address.value);
    if (!url) {
      error = "서버 주소를 확인해 주세요";
      continue;
    }
    try {
      const given = keyInput.value.trim();
      if (given) {
        const status = await check(url, given);
        if (status === 200) {
          await save(url, given);
          toast("내 서버에 연결했어요");
          return true;
        }
        error = status === 401 || status === 403 ? "서버 키가 맞지 않아요" : `서버 응답 ${status} — 주소를 확인해 주세요`;
        continue;
      }
      const result = await claim(url, needOtp ? otp.value.trim() : "");
      if (result.status === 200 || result.status === 201) {
        await save(url, result.key);
        await showServerKey(true);
        return true;
      }
      if (result.status === 401 && !needOtp) {
        needOtp = true;
        error = "";
        continue;
      }
      error =
        result.status === 409
          ? "이 서버는 이미 다른 키로 연결돼 있어요. 처음 연결한 PC의 「서버 키 보기」에서 키를 복사해 넣어 주세요"
          : result.status === 401
            ? "OTP 번호가 맞지 않아요"
            : `서버 응답 ${result.status} — 코단스 서버가 맞는지 주소를 확인해 주세요`;
    } catch {
      error = "서버에 닿지 못했어요. 주소와 인터넷 연결을 확인해 주세요";
    }
  }
}

/** 다른 PC·휴대폰 보관함 화면에 넣을 서버 키 */
export async function showServerKey(first = false) {
  const key = await serverKey();
  if (!key) return;
  await dialog({
    title: first ? "내 서버에 연결했어요 — 서버 키" : "서버 키",
    body: el("div.cl-body", {}, [
      el(
        "p.cl-lead",
        {},
        "다른 PC를 같은 서버에 연결하거나 휴대폰에서 동기화 기록을 볼 때 이 키를 입력해요. " +
          "이 키가 있으면 이 서버를 쓸 수 있으니 본인만 보관하세요.",
      ),
      el("p.cl-recovery", {}, key),
    ]),
    buttons: [
      {
        label: "복사",
        primary: true,
        value: () => {
          navigator.clipboard.writeText(key);
          toast("서버 키를 복사했어요");
          return showServerKey(first);
        },
      },
      { label: "닫기", value: null },
    ],
  });
}
