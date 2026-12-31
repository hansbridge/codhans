// 코단스 — 고치는 중인 PDF 하나의 상태: 열기(암호·서명·편집 제한), 저장 안 한 수정 보관, 첫 저장 방식, 원본 보관 (2026-12-24)
import { api, basename, dirname, errorText } from "../api.js";
import { inStore } from "../appdb.js";
import { docs, openPath, setDirty } from "../docs.js";
import {
  isKeptCopy,
  keepOriginal,
  keptOriginals,
  openKept,
  readBytes,
  readKept,
  writeBytes,
} from "../filebytes.js";
import { isGithub } from "../github.js";
import { openPdf } from "../pdfedit/index.js";
import { IS_ANDROID, isRemote } from "../platform.js";
import { settings, setSetting } from "../store.js";
import { dialog, el, toast } from "../ui.js";
import { pickPlace } from "./files.js";
import { findFont } from "./fonts.js";

const DRAFT_DELAY_MS = 3000;
/** 큰 문서는 보관할 바이트를 만드는 데 오래 걸려 덜 자주 남긴다 */
const BIG_BYTES = 30 * 1024 * 1024;
const BIG_DRAFT_DELAY_MS = 20_000;
const DRAFT_KEEP_DAYS = 30;
const REMEMBERED_FILES = 300;

const desks = new Map();
/** 원본을 보려고 연 사본의 경로 → 원래 문서의 경로 */
const copies = new Map();
/** 다 열린 것만 */
const ready = new Map();
const drafts = (mode, work) => inStore("pdfs", mode, work);

/* ── 열기 ── */

async function askPassword(name, wrong) {
  const field = el("input.field", { type: "password", autocomplete: "off" });
  field.addEventListener("keydown", (event) => {
    if (event.key === "Enter") field.closest(".dialog").querySelector(".main").click();
  });
  return dialog({
    title: wrong ? "암호 불일치" : "암호가 설정된 PDF",
    subject: name,
    body: field,
    buttons: [
      { label: "열기", value: () => field.value, primary: true },
      { label: "취소", value: null },
    ],
  });
}

async function openWithPassword(bytes, name) {
  const options = { findFont: IS_ANDROID ? null : findFont };
  let password = "";
  for (;;) {
    try {
      return await openPdf(bytes, { ...options, password });
    } catch (error) {
      if (error.code !== "password") throw error;
      const next = await askPassword(name, Boolean(password));
      if (next === null) throw Object.assign(new Error("암호를 입력하지 않음"), { quiet: true });
      password = next;
    }
  }
}

const diskTime = async (path) => (await api.fileMtimes([path]).catch(() => [0]))[0];

async function make(doc) {
  const kept = doc.draft && (await drafts("readonly", (store) => store.get(doc.draft)));
  const mtime = kept ? doc.mtime : await diskTime(doc.path);
  const bytes = kept?.bytes || (await readBytes(doc.path));
  const pdf = await openWithPassword(bytes, doc.name);
  const desk = {
    doc,
    pdf,
    mtime,
    info: await pdf.info(),
    size: bytes.length,
    restored: Boolean(kept),
    /** 이 화면이 마지막으로 쓴 파일의 시각. 디스크가 이와 다르면 덮어쓰기 전에 보관한다 */
    wrote: 0,
    saving: null,
    screens: new Set(),
    timer: 0,
    /** 고친 횟수와, 그중 임시 보관에 담긴 데까지 */
    edits: 0,
    drafted: 0,
  };
  doc.mtime = mtime;
  pdf.on("change", (info) => {
    desk.info = info;
    setDirty(doc, info.changed || desk.restored);
    desk.edits++;
    draftSoon(desk);
  });
  return desk;
}

export function openDesk(doc) {
  if (!desks.has(doc.id)) {
    const work = make(doc);
    desks.set(doc.id, work);
    work.then(
      (desk) => desks.get(doc.id) === work && ready.set(doc.id, desk),
      () => desks.delete(doc.id),
    );
  }
  return desks.get(doc.id);
}

export const hasDesk = (doc) => desks.has(doc.id);

/** 치던 글자와 열린 메모까지 쪽에 넣는다 */
const settleScreens = (desk) => Promise.all([...desk.screens].map((screen) => screen.settle()));

/** 아직 넣지 않은 입력까지 문서에 넣는다. 그러고 나면 doc.dirty가 맞는 값이 된다 */
export async function settlePdf(doc) {
  await forms.get(doc.id)?.();
  const desk = ready.get(doc.id);
  if (desk) await settleScreens(desk);
}

/** 고친 내용이 있으면 그 PDF, 없으면 null. 열람 화면과 인쇄가 쓴다 */
export async function editedBytes(doc) {
  await forms.get(doc.id)?.();
  if (!desks.has(doc.id)) {
    if (!doc.draft) return null;
    return (await drafts("readonly", (store) => store.get(doc.draft)))?.bytes || null;
  }
  const desk = await desks.get(doc.id);
  await settleScreens(desk);
  return desk.info.changed || desk.restored ? desk.pdf.currentBytes() : null;
}

/* ── 열람 화면에서 채운 양식 ── */

/** 문서마다, 채우던 양식을 바로 보관하게 하는 함수 */
const forms = new Map();
export const watchForm = (doc, flush) => forms.set(doc.id, flush);
export const forgetForm = (doc) => forms.delete(doc.id);

/** 양식을 채운 PDF를 저장하지 않은 수정으로 이어받는다. 열려 있던 편집 상태는 버린다(내용은 들어 있다) */
export async function adoptForm(doc, bytes) {
  const desk = await desks.get(doc.id)?.catch(() => null);
  if (desk) {
    drop(desk);
  }
  doc.mtime ||= await diskTime(doc.path);
  doc.draft ||= crypto.randomUUID();
  await drafts("readwrite", (store) => store.put({ bytes, at: Date.now() }, doc.draft));
  setDirty(doc, true);
}

/* ── 저장하지 않은 수정 보관: 앱을 닫아도 다음에 이어서 고친다 ── */

function draftSoon(desk) {
  clearTimeout(desk.timer);
  const delay = desk.size > BIG_BYTES ? BIG_DRAFT_DELAY_MS : DRAFT_DELAY_MS;
  desk.timer = setTimeout(() => storeDraft(desk).catch(() => {}), delay);
}

/** 보관을 마친 뒤에만 담긴 것으로 친다. 실패하면 다음번에 다시 담는다 */
async function storeDraft(desk) {
  clearTimeout(desk.timer);
  const { doc, pdf, edits } = desk;
  if (desk.drafted === edits) return;
  if (!desk.info.changed && !desk.restored) await dropDraft(doc);
  else await putDraft(doc, await pdf.currentBytes());
  desk.drafted = edits;
}

async function putDraft(doc, bytes) {
  doc.draft ||= crypto.randomUUID();
  await drafts("readwrite", (store) => store.put({ bytes, at: Date.now() }, doc.draft));
  // 탭 기록에 보관본의 이름이 들어가게 한다
  setDirty(doc, doc.dirty);
}

async function dropDraft(doc) {
  if (!doc.draft) return;
  const key = doc.draft;
  doc.draft = null;
  await drafts("readwrite", (store) => store.delete(key));
}

/** 창을 닫거나 탭을 다른 창으로 넘기기 직전에 부른다. 보관하지 못하면 알리고 멈춘다 */
export async function keepUnsaved(only = null) {
  for (const [id, flush] of forms) if (!only || only.id === id) await flush();
  for (const [id, desk] of ready) {
    if (only && only.id !== id) continue;
    await settleScreens(desk);
    try {
      await storeDraft(desk);
    } catch (error) {
      const reason = `닫기 보류 — ${desk.doc.name}의 저장하지 않은 수정 보관 실패 · 문서 저장 필요`;
      toast(reason, { tone: "danger", duration: 8000 });
      throw error;
    }
  }
}

/** 어느 탭도 쓰지 않은 채 오래된 보관본을 지운다 */
export async function sweepDrafts() {
  const used = new Set(docs.map(({ draft }) => draft));
  const keys = await drafts("readonly", (store) => store.getAllKeys());
  for (const key of keys.filter((item) => !used.has(item))) {
    const { at } = await drafts("readonly", (store) => store.get(key));
    if (Date.now() - at < DRAFT_KEEP_DAYS * 86_400_000) continue;
    await drafts("readwrite", (store) => store.delete(key));
  }
}

/** 탭을 닫았다. 저장하지 않은 수정은 「다시 열기」에 쓰려고 남겨 둔다 */
export async function closeDesk(doc) {
  const work = desks.get(doc.id);
  if (!work) return;
  const desk = await work.catch(() => null);
  if (!desk) return;
  await storeDraft(desk).catch(() => {});
  if (docs.includes(doc)) return;
  drop(desk);
}

/** 편집 상태를 버린다. 보관본은 건드리지 않는다 */
function drop(desk) {
  clearTimeout(desk.timer);
  desk.drafted = Infinity;
  desks.delete(desk.doc.id);
  ready.delete(desk.doc.id);
  desk.pdf.close();
}

/* ── 저장 ── */

const isKnown = (path) => settings.pdfSaved?.includes(path.toLowerCase());

function remember(path) {
  const rest = (settings.pdfSaved || []).filter((item) => item !== path.toLowerCase());
  setSetting("pdfSaved", [path.toLowerCase(), ...rest].slice(0, REMEMBERED_FILES));
}

function askFirstSave(doc) {
  const ways = [
    ["same", "이 파일에 저장", "수정 전 원본은 코단스에 보관 · 「보관한 원본」에서 열람"],
    ["new", "새 파일로 저장", `${revisedName(doc.name)} · 원본 파일은 그대로`],
  ];
  let how = "same";
  const options = ways.map(([value, label, about]) =>
    el("button.pe-way", { type: "button", role: "radio", onclick: () => choose(value) }, [
      el("b", {}, label),
      el("small", {}, about),
    ]),
  );
  function choose(value) {
    how = value;
    options.forEach((option, at) => option.setAttribute("aria-checked", ways[at][0] === value));
  }
  choose(how);
  const list = el("div.pe-ways", { role: "radiogroup", "aria-label": "저장 방식" }, options);
  return dialog({
    title: `${doc.name} 저장`,
    body: el("div", {}, [list, el("p", {}, "이 문서는 항상 같은 방식으로 저장")]),
    buttons: [
      { label: "저장", value: () => how, primary: true },
      { label: "취소", value: null },
    ],
    bind: () => {
      // 화살표로 고르고 Enter로 바로 저장한다
      list.closest(".dialog").addEventListener("keydown", (event) => {
        if (!/^Arrow(Up|Down)$/.test(event.key)) return;
        event.preventDefault();
        choose(event.key === "ArrowUp" ? "same" : "new");
      });
    },
  });
}

const askConflict = (doc) =>
  dialog({
    title: "외부에서 변경된 파일",
    subject: doc.name,
    body: "편집을 시작한 뒤 다른 프로그램이나 다른 사용자가 이 파일을 변경했습니다. 이 파일에 저장하면 변경된 내용은 원본 보관본에만 남습니다.",
    buttons: [
      { label: "새 파일로 저장", value: "new", primary: true },
      { label: "이 파일에 저장", value: "same", danger: true },
      { label: "취소", value: null },
    ],
  });

const PROBLEMS = {
  missing: "누락된 글자",
  extra: "추가된 글자",
  look: "달라진 모양",
  pages: "달라진 쪽 수",
  outside: "쪽 밖으로 잘린 글자",
  annotation: "달라진 메모",
  field: "달라진 양식 값",
};

/** 저장본이 화면과 다르다. 원래 파일은 그대로 둔다 */
function tellProblems(doc, problems) {
  const lines = problems
    .slice(0, 6)
    .map(({ page, kind, text }) =>
      el("li", {}, [
        `${(page ?? 0) + 1}쪽 · ${PROBLEMS[kind]}`,
        text ? ` 「${text.slice(0, 30)}」` : "",
      ]),
    );
  // 저장본은 화면과 같고, 쪽 밖으로 나간 글자만 보이지 않는다
  const same = problems.every(({ kind }) => kind === "outside");
  const more = problems.length > 6 ? el("p", {}, `그 밖의 차이 ${problems.length - 6}곳`) : "";
  return dialog({
    title: same ? "쪽 밖으로 나간 글자" : "저장 전 확인에서 차이 발견",
    subject: doc.name,
    body: el("div", {}, [
      el(
        "p",
        {},
        same
          ? "저장하면 아래 글자가 잘려 표시되지 않습니다."
          : "저장할 내용이 화면과 달라 파일 저장을 중단했습니다.",
      ),
      el("ul.pe-problems", {}, lines),
      more,
    ]),
    buttons: [
      { label: "위치로 이동", value: "go", primary: true },
      same ? { label: "그대로 저장", value: "save" } : { label: "사본 저장", value: "copy" },
      { label: "취소", value: null },
    ],
  });
}

const revisedName = (name) => name.replace(/(\.pdf)?$/i, "_수정.pdf");

/** 저장했으면 { path, mtime, dirty }, 그만뒀으면 null. dirty는 쓰는 동안 더 고친 내용이 있는지 */
export async function savePdf(doc, options = {}) {
  await settlePdf(doc);
  const desk = await openDesk(doc);
  // 앞의 저장이 끝난 뒤 그사이 고친 내용까지 저장한다
  while (desk.saving) await desk.saving.catch(() => {});
  if (!desk.info.changed && !desk.restored && !options.as) {
    return { path: doc.path, mtime: desk.mtime, dirty: false };
  }
  desk.saving = write(desk, options).finally(() => (desk.saving = null));
  return desk.saving;
}

async function write(desk, { as = false }) {
  const { doc, pdf } = desk;
  const home = copies.get(doc.path) || doc.path;
  const viewed = isKeptCopy(doc.path);
  const folder = isGithub(home) || isKeptCopy(home) ? "" : dirname(home);
  const pickNew = () => pickPlace(revisedName(doc.name), folder);
  let how = as || isGithub(doc.path) || desk.copyOnly || viewed ? "new" : "same";
  if (how === "same" && !isKnown(doc.path)) how = await askFirstSave(doc);
  if (!how) return null;

  const { bytes, problems, version } = await pdf.save();
  const choice = problems.length ? await tellProblems(doc, problems) : "save";
  if (choice !== "save") {
    if (choice === "go") for (const screen of desk.screens) screen.showProblem(problems[0]);
    // 화면과 다른 사본이라 편집하던 문서와 임시 보관은 그대로 둔다
    const copy = choice === "copy" && (await pickNew());
    if (copy) {
      await writeBytes(copy, bytes);
      toast(`사본 저장 완료 — ${basename(copy)}`);
    }
    return null;
  }

  const onDisk = await diskTime(doc.path);
  if (how === "same" && onDisk && desk.mtime && onDisk !== desk.mtime) {
    how = await askConflict(doc);
    if (!how) return null;
  }
  const path = how === "same" ? doc.path : await pickNew();
  if (!path) return null;

  if (how === "new") {
    if (!isGithub(doc.path) && (onDisk || isRemote(doc.path))) await keepOriginal(path, doc.path);
  } else if (onDisk ? onDisk !== desk.wrote : !desk.wrote && isRemote(path)) {
    await keepOriginal(path);
  }
  // 쓰는 도중 앱이 꺼져도 다음에 이어서 고칠 수 있게 먼저 담아 둔다
  await putDraft(doc, bytes).catch(() => {});
  const mtime = await writeBytes(path, bytes);
  remember(path);
  if (path !== doc.path) await copyChecks(doc.path, path);
  Object.assign(desk, { mtime, wrote: mtime, restored: false, copyOnly: false });
  await pdf.markSaved(version);
  desk.info = await pdf.info();
  if (!desk.info.changed) {
    await dropDraft(doc);
    desk.drafted = desk.edits;
  }
  return { path, mtime, dirty: desk.info.changed };
}

/* ── 스캔에서 아직 확인하지 않은 숫자: 저장하고 다시 열어도 이어서 확인한다 ── */

const checksKey = (path) => `checks|${path.toLowerCase()}`;

export const loadChecks = async (doc) =>
  (await drafts("readonly", (store) => store.get(checksKey(doc.path))))?.list || [];

export const saveChecks = (doc, list) =>
  drafts("readwrite", (store) =>
    list.length
      ? store.put({ list, at: Date.now() }, checksKey(doc.path))
      : store.delete(checksKey(doc.path)),
  );

async function copyChecks(from, to) {
  const list = await loadChecks({ path: from }).catch(() => []);
  if (list.length) await saveChecks({ path: to }, list).catch(() => {});
}

/* ── 보관한 원본 ── */

const when = new Intl.DateTimeFormat("ko", { dateStyle: "medium", timeStyle: "short" });
const stampDay = new Intl.DateTimeFormat("ko", { month: "2-digit", day: "2-digit" });
const stampTime = new Intl.DateTimeFormat("ko", {
  hour: "2-digit",
  minute: "2-digit",
  hour12: false,
});

/** 원본 보관 메뉴에 넣을 항목들 */
export async function originalItems(doc) {
  const list = await keptOriginals(doc.path).catch(() => []);
  if (!list.length) return [{ label: "보관한 원본 없음", disabled: true }];
  return list.map(({ id, at }) => ({
    label: `${when.format(at)} 원본`,
    icon: "history",
    action: () => useOriginal(doc, id, at),
  }));
}

async function useOriginal(doc, id, at) {
  const choice = await dialog({
    title: `${when.format(at)} 원본`,
    subject: doc.name,
    body: "이 파일이 원본 내용으로 바뀝니다. 현재 파일도 함께 보관되어 다시 되돌릴 수 있습니다.",
    buttons: [
      { label: "원본 보기", value: "view", primary: true },
      { label: "되돌리기", value: "restore" },
      { label: "취소", value: null },
    ],
  });
  if (choice === "view") return viewOriginal(doc, id, at);
  if (choice === "restore") return restoreOriginal(doc, id);
}

/** 보관한 원본을 새 탭에서 연다. 고치면 원래 문서가 있던 폴더에 새 파일로만 저장된다 */
async function viewOriginal(doc, id, at) {
  const [day, time] = [stampDay, stampTime].map((format) => format.format(at).replace(/\D+/g, ""));
  const name = doc.name.replace(/(\.pdf)?$/i, `_원본 ${day}-${time}.pdf`);
  try {
    const path = await openKept(doc.path, id, name);
    copies.set(path, doc.path);
    await openPath(path, { recent: false });
  } catch (error) {
    toast(`원본 열기 실패 — ${errorText(error)}`, { tone: "danger" });
  }
}

async function restoreOriginal(doc, id) {
  try {
    const bytes = await readKept(doc.path, id);
    await keepOriginal(doc.path);
    await writeBytes(doc.path, bytes);
    await reopen(doc);
  } catch (error) {
    toast(`되돌리기 실패 — ${errorText(error)}`, { tone: "danger" });
  }
}

/** 디스크의 내용으로 처음부터 다시 연다 */
async function reopen(doc) {
  const desk = await desks.get(doc.id);
  await dropDraft(doc);
  drop(desk);
  setDirty(doc, false);
  document.dispatchEvent(new CustomEvent("pdf-reopen", { detail: doc }));
  toast(`원본으로 되돌리기 완료 — ${basename(doc.path)}`);
}
