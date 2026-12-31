// 코단스 — 잠가 올리기: 이 PC 자료를 잠가 내 서버(사용자 자기 Cloudflare)에 올리고, 다른 PC·휴대폰 자료와 표시를 내려받는다 (2026-12-05)
import { invoke } from "@tauri-apps/api/core";
import { api, extname, errorText } from "./api.js";
import { settings, setSetting } from "./store.js";
import { state, hooks, projectName } from "./agentdata.js";
import { mergeDevices } from "./agentmerge.js";
import * as vault from "./cloudcrypto.js";
import { slimRecords } from "./agentslim.js";
import { el, dialog, toast } from "./ui.js";
import { openPath } from "./docs.js";
import {
  serverUrl,
  hasServer,
  hasServerKey,
  serverFetch,
  connectServerDialog,
} from "./myserver.js";

const FILES_KEY = "hanseditor:cloudfiles";
/** 문서 사본은 휴대폰에서 열어 볼 만한 것만, 최근 30일 것만 올린다 */
const FILE_TYPES = new Set([
  "md",
  "markdown",
  "txt",
  "html",
  "htm",
  "csv",
  "pdf",
  "docx",
  "xlsx",
  "pptx",
]);
const TEXT_TYPES = new Set(["md", "markdown", "txt", "html", "htm", "csv"]);

let keys = null;
const remoteCache = new Map();

const config = () => settings.cloud || null;

/* ── 저장소 창구 ── */

async function call(path, { method = "GET", body, headers = {}, raw = false } = {}) {
  if (!hasServer()) throw Object.assign(new Error("연결된 내 서버 없음"), { status: 0 });
  const response = await fetch(`${serverUrl()}${path}`, {
    method,
    body,
    headers: { ...(keys ? { "x-key": keys.auth } : {}), ...headers },
  });
  if (!response.ok) {
    const error = new Error(`동기화 서버 응답 ${response.status}`);
    error.status = response.status;
    throw error;
  }
  return raw ? new Uint8Array(await response.arrayBuffer()) : response.json();
}

const putObject = (key, bytes) => call(`/api/o/${key}`, { method: "PUT", body: bytes });
const getObject = (key) => call(`/api/o/${key}`, { raw: true });

/* ── 키 보관(이 PC 윈도우 계정으로 잠가서) ── */

async function rememberKey(dk) {
  const sealed = await invoke("protect_secret", { bytes: [...dk] });
  return vault.toBase64(new Uint8Array(sealed));
}

async function restoreKeys() {
  if (keys || !config()?.sealedKey) return keys;
  try {
    const sealed = [...vault.fromBase64(config().sealedKey)];
    const dk = await invoke("unprotect_secret", { bytes: sealed });
    keys = await vault.keysFrom(new Uint8Array(dk));
  } catch {
    keys = null;
  }
  return keys;
}

/* ── 올릴 자료 만들기 ── */

/** 휴대폰에서 문서 사본을 찾을 이름: 기기마다 따로(두 PC의 같은 경로가 섞이지 않게) */
async function fileKey(path) {
  const bytes = new TextEncoder().encode(path.toLowerCase());
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
  const hex = [...digest.slice(0, 16)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
  return `${config().deviceId}-${hex}`;
}

const uploadable = (doc) => !doc.link && doc.exists && FILE_TYPES.has(extname(doc.path));

function buildPayload(local) {
  const excluded = new Set(config().excluded || []);
  const docs = local.docs.filter((doc) => !excluded.has(doc.project));
  return slimRecords(
    { ...local, docs },
    {
      keepSession: (id) => !excluded.has(projectName(local.sessions[id]?.cwd)),
      mapDoc: async (doc) => ({
        path: doc.path,
        name: doc.name,
        kind: doc.kind,
        project: doc.project,
        exists: doc.exists,
        link: doc.link,
        events: doc.events,
        file: uploadable(doc) ? await fileKey(doc.path) : "",
      }),
    },
  );
}

/* ── 올리기 ── */

async function digestOf(value) {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return vault.toBase64(new Uint8Array(digest));
}

async function uploadDevice(local) {
  const payload = await buildPayload(local);
  const fingerprint = await digestOf(JSON.stringify(payload));
  if (fingerprint !== settings.cloudLastUpload) {
    const device = {
      id: config().deviceId,
      name: config().deviceName,
      updated: new Date().toISOString(),
    };
    await putObject(`devices/${device.id}.bin`, await vault.sealJson(keys, { device, ...payload }));
    setSetting("cloudLastUpload", fingerprint);
  }
  await uploadFiles(payload.docs);
}

async function uploadFiles(docs) {
  const wanted = docs.filter((doc) => doc.file);
  const sent = JSON.parse(localStorage.getItem(FILES_KEY) || "{}");
  const mtimes = await api.fileMtimes(wanted.map((doc) => doc.path));
  const next = {};

  for (const [index, doc] of wanted.entries()) {
    const stamp = String(mtimes[index]);
    if (sent[doc.file]) next[doc.file] = sent[doc.file];
    if (sent[doc.file] === stamp || !mtimes[index]) continue;
    try {
      const bytes = new Uint8Array(await invoke("read_bytes", { path: doc.path }));
      await putObject(`files/${doc.file}.bin`, await vault.sealBytes(keys, bytes));
      next[doc.file] = stamp;
    } catch {
      // 5MB가 넘거나 읽을 수 없는 문서는 목록에만 남는다
    }
  }

  // 이제 목록에 없는 사본은 지운다
  for (const file of Object.keys(sent)) {
    if (!(file in next)) {
      await call(`/api/o/files/${file}.bin`, { method: "DELETE" }).catch(() => {});
    }
  }
  localStorage.setItem(FILES_KEY, JSON.stringify(next));
}

let marksTimer = 0;

function uploadMarksSoon() {
  if (!keys) return;
  clearTimeout(marksTimer);
  marksTimer = setTimeout(async () => {
    const marks = settings.agentMarks || { answered: {}, seen: 0 };
    const sealed = await vault.sealJson(keys, marks);
    await putObject(`marks/${config().deviceId}.bin`, sealed).catch(() => {});
  }, 3000);
}

document.addEventListener("agent-marks-changed", uploadMarksSoon);

/* ── 내려받기 ── */

async function downloadRemote() {
  const { items } = await call("/api/list");
  const own = config().deviceId;
  const devices = [];
  const marks = [];

  for (const item of items) {
    const [, folder, id] = item.key.match(/^(devices|marks)\/(.+)\.bin$/) || [];
    if (!folder || id === own) continue;
    let cached = remoteCache.get(item.key);
    if (cached?.etag !== item.etag) {
      try {
        cached = { etag: item.etag, value: await vault.openJson(keys, await getObject(item.key)) };
        remoteCache.set(item.key, cached);
      } catch {
        continue;
      }
    }
    (folder === "devices" ? devices : marks).push(cached.value);
  }
  state.remote = {
    devices: devices.map((device) => device.device).filter(Boolean),
    data: devices,
    marks,
  };
}

/* ── 화면과 연결 ── */

/** 기록을 읽은 뒤마다: 다른 기기 몫을 내려받고 이 PC 몫을 올린다. */
export async function syncAfterLoad(local) {
  if (!config() || !(await restoreKeys())) return;
  try {
    await downloadRemote();
    await uploadDevice(local);
    uploadMarksSoon();
    state.remote.failed = "";
  } catch (error) {
    state.remote.failed = error.status === 401 ? "키 불일치" : "연결 안 됨";
  }
}

export function mergeRemote(local) {
  return state.remote.data?.length ? mergeDevices(local, state.remote.data) : local;
}

export function cloudStatus() {
  if (!config()) return "동기화 안 함";
  if (state.remote.failed) return `동기화 ${state.remote.failed}`;
  const names = [config().deviceName, ...(state.remote.devices || []).map((device) => device.name)];
  return names.join(" · ");
}

export const isConnected = () => Boolean(config());

/** 다른 PC에만 있는 문서: 올라온 사본을 내려받아 열어 본다. */
hooks.openRemote = async (doc) => {
  if (!doc.file || !(await restoreKeys())) {
    toast(`${doc.device}에만 있는 문서 · 사본이 업로드되지 않음`);
    return;
  }
  try {
    const bytes = await vault.openBytes(keys, await getObject(`files/${doc.file}.bin`));
    const path = await invoke("save_temp", bytes, {
      headers: { "x-name": encodeURIComponent(doc.name) },
    });
    TEXT_TYPES.has(extname(doc.name)) ? openPath(path) : api.openDefault(path);
  } catch (error) {
    toast(`사본 열기 실패 — ${errorText(error)}`);
  }
};

/* ── 처음 연결 화면 ── */

function field(label, input, hint = "") {
  return el("label.cl-field", {}, [
    el("span", {}, label),
    input,
    hint ? el("small", {}, hint) : null,
  ]);
}

const passwordInput = (placeholder = "") =>
  el("input.field", { type: "password", placeholder, autocomplete: "new-password" });

function askStep(title, rows, okLabel, error = "", extra = null) {
  const body = el("div.cl-body", {}, [...rows, error ? el("p.cl-error", {}, error) : null]);
  body.addEventListener("keydown", (event) => {
    if (event.key === "Enter") body.closest(".dialog")?.querySelector(".primary")?.click();
  });
  return dialog({
    title,
    body,
    buttons: [
      ...(extra ? [extra] : []),
      { label: "취소", value: false },
      { label: okLabel, value: true, primary: true },
    ],
  });
}

async function finishConnect(dk, name) {
  setSetting("cloud", {
    deviceId: config()?.deviceId || crypto.randomUUID().slice(0, 8),
    deviceName: name,
    sealedKey: await rememberKey(dk),
    excluded: config()?.excluded || [],
  });
  setSetting("cloudLastUpload", "");
  localStorage.removeItem(FILES_KEY);
  keys = await vault.keysFrom(dk);
}

async function showRecovery(recovery) {
  await dialog({
    title: "복구 키 — 한 번만 표시됨",
    body: el("div.cl-body", {}, [
      el(
        "p.cl-lead",
        {},
        "비밀번호를 잊은 경우 이 키로만 잠금을 해제할 수 있습니다. 비밀번호 관리 앱이나 종이에 보관해야 합니다.",
      ),
      el("p.cl-recovery", {}, recovery),
    ]),
    buttons: [
      {
        label: "복사",
        value: () => {
          navigator.clipboard.writeText(recovery);
          return showRecovery(recovery);
        },
      },
      { label: "보관 완료", value: true, primary: true },
    ],
  });
}

/** 비밀번호를 잊었을 때: 복구 키로 풀고 새 비밀번호를 정한다. */
async function recoverFlow(meta, name) {
  const recovery = el("input.field", { placeholder: "XXXX-XXXX-…", spellcheck: false });
  const first = passwordInput("8자 이상");
  const second = passwordInput("다시 입력");
  let error = "";
  for (;;) {
    const ok = await askStep(
      "복구 키로 잠금 해제",
      [field("복구 키", recovery), field("새 비밀번호", first), field("새 비밀번호 확인", second)],
      "잠금 해제",
      error,
    );
    if (!ok) return false;
    if (first.value.length < 8 || first.value !== second.value) {
      error = "새 비밀번호 8자 이상, 두 입력란 일치 필요";
      continue;
    }
    try {
      const dk = await vault.unlockWithRecovery(meta, recovery.value);
      keys = await vault.keysFrom(dk);
      const next = await vault.rewrapPassword(meta, dk, first.value);
      await call("/api/meta", { method: "PUT", body: JSON.stringify(next) });
      await finishConnect(dk, name);
      return true;
    } catch {
      keys = null;
      error = "복구 키 불일치";
    }
  }
}

async function askName(name) {
  let error = "";
  for (;;) {
    const ok = await askStep(
      "다른 기기와 동기화",
      [
        el(
          "p.cl-lead",
          {},
          "이 PC의 「AI」 기록을 내 서버에 올리고, 같은 서버에 연결한 다른 PC의 기록을 함께 표시합니다. " +
            "기록은 이 PC에서 암호화한 뒤 업로드하며, 복호화 비밀번호는 내 기기에만 저장됩니다.",
        ),
        field("이 PC 이름", name, "다른 기기에 표시되는 이름 · 예: 회사 PC, 집 PC"),
      ],
      "다음",
      error,
    );
    if (!ok) return null;
    try {
      const response = await serverFetch("/api/meta");
      if (response.ok) return await response.json();
      error =
        response.status === 401 || response.status === 403
          ? "서버 키가 일치하지 않습니다. 원격 제어 창의 「내 서버 → 변경」에서 키를 다시 입력해야 합니다"
          : `내 서버 응답 ${response.status}`;
    } catch {
      error = "내 서버 연결 실패 · 인터넷 연결 확인 필요";
    }
  }
}

async function createFlow(deviceName) {
  const first = passwordInput("8자 이상");
  const second = passwordInput("다시 입력");
  let error = "";
  for (;;) {
    const ok = await askStep(
      "암호화 비밀번호 설정",
      [
        el(
          "p.cl-lead",
          {},
          "기록을 암호화하는 비밀번호입니다. 다른 PC나 휴대폰에서 기록을 처음 열 때 입력하며, 서버에는 저장되지 않아 분실하면 복구 키로만 열 수 있습니다.",
        ),
        field("비밀번호", first),
        field("비밀번호 확인", second),
      ],
      "설정",
      error,
    );
    if (!ok) return false;
    if (first.value.length < 8 || first.value !== second.value) {
      error = "비밀번호 8자 이상, 두 입력란 일치 필요";
      continue;
    }
    const created = await vault.createVault(first.value);
    const response = await serverFetch("/api/meta", {
      method: "PUT",
      body: JSON.stringify(created.meta),
    });
    if (!response.ok) {
      error = `동기화 공간 생성 실패 (내 서버 응답 ${response.status})`;
      continue;
    }
    await finishConnect(created.dk, deviceName);
    await showRecovery(created.recovery);
    return true;
  }
}

async function unlockFlow(meta, deviceName) {
  const password = passwordInput();
  password.autocomplete = "current-password";
  let error = "";
  for (;;) {
    const ok = await askStep("암호화 비밀번호", [field("비밀번호", password)], "잠금 해제", error, {
      label: "비밀번호 분실",
      value: "recover",
    });
    if (ok === "recover") return recoverFlow(meta, deviceName);
    if (!ok) return false;
    try {
      const dk = await vault.unlockWithPassword(meta, password.value);
      await finishConnect(dk, deviceName);
      return true;
    } catch {
      error = "비밀번호 불일치";
    }
  }
}

const SERVER_LEAD =
  "PC마다 따로 쌓이는 「AI」 기록을 한곳에서 보려면 기록을 보관할 내 서버가 필요합니다. 이 PC를 서버에 먼저 등록합니다.";

export async function connectDialog() {
  const name = el("input.field", {
    value: config()?.deviceName || (await invoke("computer_name")),
  });
  if (!hasServerKey() && !(await connectServerDialog(SERVER_LEAD))) return;
  const found = await askName(name);
  if (!found) return;

  const deviceName = name.value.trim() || "이 PC";
  const done = found.meta ? await unlockFlow(found.meta, deviceName) : await createFlow(deviceName);
  if (!done) return;

  toast("동기화 켜짐 · 이 PC 자료를 암호화해 업로드하는 중");
  document.dispatchEvent(new CustomEvent("cloud-connected"));
}

/* ── 연결된 뒤 설정 ── */

/** 동기화 제외 프로젝트 고르기, 연결 끊기 */
export async function cloudSettingsDialog(projects) {
  const excluded = new Set(config().excluded || []);
  const boxes = projects.map((project) => {
    const input = el("input", { type: "checkbox", checked: excluded.has(project) });
    input.dataset.project = project;
    return el("label.cl-project", {}, [input, project]);
  });
  const devices = [
    `${config().deviceName}(이 PC)`,
    ...(state.remote.devices || []).map((device) => device.name),
  ];

  const choice = await dialog({
    title: "다른 기기와 동기화",
    wide: true,
    body: el("div.cl-body", {}, [
      el("p.cl-lead", {}, `동기화 중인 기기 — ${devices.join(", ")}`),
      el(
        "p.cl-lead",
        {},
        `휴대폰 열람 주소: ${serverUrl().replace(/^https:\/\//, "")} · 서버 키와 비밀번호 필요`,
      ),
      el("h3.cl-h", {}, "동기화 제외 프로젝트"),
      el("p.cl-note", {}, "선택한 프로젝트의 질문·메시지·문서는 이 PC에만 저장됩니다."),
      el("div.cl-projects", {}, boxes),
    ]),
    buttons: [
      { label: "이 PC 동기화 해제", value: "disconnect", danger: true },
      { label: "닫기", value: null },
      { label: "저장", value: "save", primary: true },
    ],
  });

  if (choice === "save") {
    const next = boxes
      .map((box) => box.querySelector("input"))
      .filter((input) => input.checked)
      .map((input) => input.dataset.project);
    setSetting("cloud", { ...config(), excluded: next });
    setSetting("cloudLastUpload", "");
    document.dispatchEvent(new CustomEvent("cloud-connected"));
  }
  if (choice === "disconnect") {
    const own = config().deviceId;
    await call(`/api/o/devices/${own}.bin`, { method: "DELETE" }).catch(() => {});
    await call(`/api/o/marks/${own}.bin`, { method: "DELETE" }).catch(() => {});
    for (const file of Object.keys(JSON.parse(localStorage.getItem(FILES_KEY) || "{}"))) {
      await call(`/api/o/files/${file}.bin`, { method: "DELETE" }).catch(() => {});
    }
    setSetting("cloud", null);
    localStorage.removeItem(FILES_KEY);
    keys = null;
    state.remote = { marks: [], devices: [] };
    toast("이 PC 동기화 해제 완료 · 서버의 이 PC 목록도 삭제됨");
    document.dispatchEvent(new CustomEvent("cloud-connected"));
  }
}
