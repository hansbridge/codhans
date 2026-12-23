// 코단스 — 에이전트 잠금 파일: PC가 「에이전트」 자료를 비밀번호로 잠가 고른 폴더(구글 드라이브 등)에 쓰고,
// 휴대폰 앱이 그 파일을 열어 같은 화면으로 본다. 처음엔 꺼져 있다 (2026-12-06)
import { invoke } from "@tauri-apps/api/core";
import { open as pickFolder } from "@tauri-apps/plugin-dialog";
import { api, joinPath, errorText } from "./api.js";
import { settings, setSetting } from "./store.js";
import { slimRecords } from "./agentslim.js";
import * as vault from "./cloudcrypto.js";
import { inStore } from "./appdb.js";
import { el, dialog, toast } from "./ui.js";

const KIND = "hanseditor-agent";
const SAID_DAYS = 60;

const config = () => settings.agentBundle || null;

export const bundleOn = () => Boolean(config());

/* ── PC: 잠가 쓰기 ── */

let keys = null;
let lastWritten = "";
/** 마지막으로 쓰지 못한 이유. 쓰면 비운다 */
let failure = "";

export const bundleFailure = () => failure;

function setFailure(reason) {
  if (reason === failure) return;
  failure = reason;
  document.dispatchEvent(new CustomEvent("agent-bundle-state"));
}

async function pcKeys() {
  if (keys) return keys;
  const dk = await invoke("unprotect_secret", { bytes: [...vault.fromBase64(config().sealedKey)] });
  keys = await vault.keysFrom(new Uint8Array(dk));
  return keys;
}

/** 새로 읽은 자료가 지난번과 다를 때만 파일을 다시 쓴다. 못 쓰면 이유를 남겨 휴대폰 단추에 빨간 점을 띄운다 */
export async function writeBundle(local) {
  if (!bundleOn() || !local) return;
  try {
    const payload = {
      ...(await slimRecords(local, { saidDays: SAID_DAYS })),
      scanned_at: local.scanned_at,
    };
    const fingerprint = JSON.stringify(payload);
    if (fingerprint === lastWritten) return;

    const body = await vault.sealJson(await pcKeys(), payload);
    const file = {
      kind: KIND,
      v: 1,
      pc: config().pc,
      made: new Date().toISOString(),
      meta: config().meta,
      body: vault.toBase64(body),
    };
    await api.writeText(config().path, JSON.stringify(file), "UTF-8");
    lastWritten = fingerprint;
    setFailure("");
  } catch (error) {
    setFailure(errorText(error));
    throw error;
  }
}

const passwordInput = (placeholder) =>
  el("input.field", { type: "password", placeholder, autocomplete: "new-password" });

async function askNewPassword(folder) {
  const first = passwordInput("비밀번호 (8자 이상)");
  const second = passwordInput("비밀번호 확인");
  let error = "";
  for (;;) {
    const ok = await dialog({
      title: "휴대폰용 암호화 파일 켜기",
      body: el("div.cl-body", {}, [
        el("p", {}, `${folder} 에 「에이전트」 자료를 암호화한 파일 하나를 저장해요.`),
        el(
          "p.muted",
          {},
          "구글 드라이브처럼 휴대폰과 동기화되는 폴더를 고르면, 휴대폰 코단스에서 이 비밀번호로 열 수 있어요. 새 기록을 읽을 때마다 파일이 갱신돼요.",
        ),
        first,
        second,
        error ? el("p.cl-error", {}, error) : null,
      ]),
      buttons: [
        { label: "취소", value: false },
        { label: "켜기", value: true, primary: true },
      ],
    });
    if (!ok) return null;
    if (first.value.length < 8) error = "8자 이상으로 정해 주세요";
    else if (first.value !== second.value) error = "비밀번호가 일치하지 않아요";
    else return first.value;
  }
}

/** 에이전트 화면의 휴대폰 단추: 켜져 있으면 끄기, 꺼져 있으면 폴더·비밀번호를 정해 켠다 */
export async function bundleDialog(local) {
  if (bundleOn()) {
    const choice = await dialog({
      title: "휴대폰용 암호화 파일",
      body: el("div.cl-body", {}, [
        el("p", {}, config().path),
        failure
          ? el("p.cl-error", {}, `파일을 저장하지 못해 휴대폰에는 이전 내용이 보여요 — ${failure}`)
          : null,
        el(
          "p.muted",
          {},
          "새 기록을 읽을 때마다 이 파일을 갱신해요. 끄면 파일은 그대로 남아요.",
        ),
      ]),
      buttons: [
        { label: "끄기", value: "off", danger: true },
        failure ? { label: "다시 저장", value: "retry", primary: true } : null,
        { label: "닫기", value: null },
      ].filter(Boolean),
    });
    if (choice === "retry") {
      lastWritten = "";
      try {
        await writeBundle(local);
        toast("휴대폰용 암호화 파일을 다시 저장했어요");
      } catch {
        toast(`이번에도 저장하지 못했어요 — ${failure}`, { tone: "danger" });
      }
    } else if (choice === "off") {
      setSetting("agentBundle", null);
      keys = null;
      lastWritten = "";
      setFailure("");
      toast("휴대폰용 암호화 파일을 껐어요");
    }
    return;
  }

  const folder = await pickFolder({ directory: true, title: "암호화 파일을 둘 폴더" });
  if (!folder) return;
  const password = await askNewPassword(folder);
  if (!password) return;

  const { dk, meta } = await vault.createVault(password);
  const sealed = await invoke("protect_secret", { bytes: [...dk] });
  const pc = await invoke("computer_name").catch(() => "PC");
  setSetting("agentBundle", {
    path: joinPath(folder, `코단스_에이전트_${pc}.hbagent`),
    pc,
    meta,
    sealedKey: vault.toBase64(new Uint8Array(sealed)),
  });
  keys = await vault.keysFrom(dk);
  lastWritten = "";
  try {
    await writeBundle(local);
    toast("켰어요. 휴대폰 코단스의 「에이전트」에서 이 파일을 여세요");
  } catch (error) {
    toast(`파일을 저장하지 못했어요 — ${errorText(error)}`, { tone: "danger" });
  }
}

/* ── 휴대폰: 열기 ── */

/** 비밀번호로 푼 열쇠는 꺼낼 수 없는 열쇠로 이 휴대폰 안 보관함에만 둔다 */
const savedBase = (salt) => inStore("keys", "readonly", (store) => store.get(salt));
const saveBase = (salt, base) => inStore("keys", "readwrite", (store) => store.put(base, salt));

async function askPassword(meta, pc) {
  const input = passwordInput("PC에서 정한 비밀번호");
  let error = "";
  for (;;) {
    const ok = await dialog({
      title: `${pc} 에이전트 자료 열기`,
      body: el("div.cl-body", {}, [input, error ? el("p.cl-error", {}, error) : null]),
      buttons: [
        { label: "취소", value: false },
        { label: "열기", value: true, primary: true },
      ],
    });
    if (!ok) return null;
    try {
      const base = await vault.importBase(await vault.unlockWithPassword(meta, input.value));
      await saveBase(meta.salt, base);
      return base;
    } catch {
      error = "비밀번호가 맞지 않아요";
    }
  }
}

async function chooseFile() {
  const picked = await api.android.pickFile();
  if (!picked) return null;
  setSetting("agentBundleUri", picked);
  return picked;
}

/** 휴대폰 「에이전트」 화면의 자료. pick이면 파일을 새로 고른다. 고른 파일이 없거나 그만두면 null */
export async function openBundle({ pick = false } = {}) {
  const uri = pick ? await chooseFile() : settings.agentBundleUri;
  if (!uri) return null;

  const file = JSON.parse((await api.readText(uri)).text);
  if (file.kind !== KIND) throw new Error("코단스 에이전트 암호화 파일이 아니에요");

  const base = (await savedBase(file.meta.salt)) || (await askPassword(file.meta, file.pc));
  if (!base) return null;
  const data = await vault.openJson(await vault.keysFromBase(base), vault.fromBase64(file.body));
  return { ...data, pc: file.pc, made: file.made };
}
