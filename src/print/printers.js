// 코단스 — 프린터: 목록, 직접 전송과 윈도우 대기열 가운데 경로 정하기, 지금 상태, 프린터마다 기억하는 설정 (2026-12-24)
import { invoke } from "@tauri-apps/api/core";
import { IS_ANDROID } from "../platform.js";
import { settings, setSetting } from "../store.js";
import { A4 } from "./pages.js";

export const PDF = "application/pdf";
export const URF = "image/urf";

/** 연결 방법. 순서대로 직접 전송, 윈도우 인쇄 대기열, USB 케이블, 안드로이드 인쇄 서비스 */
export const VIA = { direct: "direct", queue: "queue", usb: "usb", service: "service" };

/** 「HP OfficeJet Pro 9120b Series [CC0494]」 → 「HP OfficeJet Pro 9120b」 */
export const shortName = (name) =>
  name
    .replace(/\s*\[[^\]]*\]/g, "")
    .replace(/\s+series\b/i, "")
    .trim() || name;

/* ── 프린터가 답한 등록 정보 읽기 ── */

const first = (about, name) => about[name]?.[0];
const all = (about, name) => about[name] || [];

/** 인쇄 영역 밖 여백(1/100mm). 여백 없는 인쇄(0)는 전용지 설정이라 쓰지 않는다 */
function marginsOf(about) {
  return ["top", "right", "bottom", "left"].map((side) => {
    const offered = all(about, `media-${side}-margin-supported`).filter((value) => value > 0);
    return offered.length ? Math.min(...offered) : 0;
  });
}

/** 300dpi 쪽 이미지를 받는가. 뒷면을 뒤집어(거울상) 받는 기종은 그 이미지를 만들지 않아 뺀다 */
const takesUrf = (urf) =>
  urf.some((item) => item.startsWith("RS") && item.slice(2).split("-").includes("300")) &&
  !urf.includes("DM2");

function readAbout(about) {
  const urf = all(about, "urf-supported").flatMap((item) => String(item).split(","));
  const formats = all(about, "document-format-supported");
  return {
    address: about.address,
    uuid: first(about, "printer-uuid") || "",
    model: first(about, "printer-make-and-model") || first(about, "printer-name") || "",
    formats: [formats.includes(PDF) && PDF, takesUrf(urf) && URF].filter(Boolean),
    urf,
    color:
      first(about, "color-supported") ?? all(about, "print-color-mode-supported").includes("color"),
    duplex: all(about, "sides-supported").includes("two-sided-long-edge"),
    ranges: Boolean(first(about, "page-ranges-supported")),
    collates: all(about, "multiple-document-handling-supported").includes(
      "separate-documents-collated-copies",
    ),
    pdfLimit: (first(about, "pdf-k-octets-supported")?.[1] || Infinity) * 1024,
    sheet: { ...A4, margins: marginsOf(about) },
  };
}

const INK_ORDER = ["black", "cyan", "magenta", "yellow"];
const INK_NAMES = { black: "검정", cyan: "청록", magenta: "자홍", yellow: "노랑" };

/** 「잉크 부족 · 검정, 청록」. 부족하지 않거나 알려 주지 않으면 null */
export function lowInk(about) {
  const levels = all(about, "marker-levels");
  const limits = all(about, "marker-low-levels");
  const names = all(about, "marker-names").map((name) => String(name).toLowerCase());
  const low = levels
    .map((level, index) => ({ level, index }))
    .filter(({ level, index }) => level >= 0 && level <= (limits[index] ?? 0))
    .map(({ index }) => INK_ORDER.find((color) => names[index]?.includes(color)));
  if (!low.length) return null;
  const toner = all(about, "marker-types").some((type) => /toner/i.test(type));
  const colors = INK_ORDER.filter((color) => low.includes(color)).map((color) => INK_NAMES[color]);
  return [`${toner ? "토너" : "잉크"} 부족`, colors.join(", ")].filter(Boolean).join(" · ");
}

/** 사람이 풀어야 이어지는 일. [이유, 이름, 푸는 방법] */
const OBSTACLES = [
  [/^media-(empty|needed)/, "용지 없음", "A4 용지를 보충하면 인쇄가 재개됩니다."],
  [/^media-jam/, "용지 걸림", "걸린 용지를 제거하면 인쇄가 재개됩니다."],
  [/^(cover|door|interlock)-open/, "덮개 열림", "덮개를 닫으면 인쇄가 재개됩니다."],
  [/^toner-empty/, "토너 없음", "토너를 교체하면 인쇄가 재개됩니다."],
  [/^marker-supply-empty/, "잉크 없음", "잉크를 교체하면 인쇄가 재개됩니다."],
  [/^output-area-full/, "배출함 가득 참", "배출된 용지를 꺼내면 인쇄가 재개됩니다."],
  [/^offline/, "프린터 연결 안 됨", "프린터의 전원과 연결 확인 필요."],
  [/^paused/, "프린터 일시 중지됨", "프린터의 일시 중지를 해제하면 인쇄가 재개됩니다."],
  [/^other-error/, "프린터 확인 필요", "프린터 화면의 안내 확인 필요."],
];

export function obstacleOf(reasons = []) {
  // 다른 용지함이 비었다는 알림(-warning·-report)은 인쇄를 막지 않는다
  const blocking = reasons.filter((reason) => !/-(warning|report)$/.test(reason));
  const found = OBSTACLES.find(([pattern]) => blocking.some((reason) => pattern.test(reason)));
  return found ? { title: found[1], help: found[2] } : null;
}

const STOPPED = 5;
const waiting = (count) => (count ? `대기 작업 ${count}건` : "대기 작업 없음");

function stateOf(about) {
  const obstacle = obstacleOf(all(about, "printer-state-reasons"));
  const stopped = first(about, "printer-state") === STOPPED;
  if (stopped || obstacle) {
    return { tone: "warn", text: obstacle?.title || "프린터 일시 중지됨" };
  }
  const jobs = first(about, "queued-job-count") || 0;
  return { tone: "ok", text: "준비됨", detail: waiting(jobs) };
}

/* ── 기억 ── */

const remembered = (id) => (settings.printerKnown || {})[id];

function remember(id, facts) {
  setSetting("printerKnown", { ...settings.printerKnown, [id]: facts });
}

/** 매수와 쪽 범위는 매번 1부·전체로 시작하고 색상과 인쇄 면만 프린터마다 이어받는다 */
export function choiceOf(printer) {
  const saved = (settings.printerChoice || {})[printer.id] || {};
  return {
    color: printer.color && saved.color !== false,
    duplex: printer.duplex && saved.duplex === true,
  };
}

export function saveChoice(printer, { color, duplex }) {
  const choice = { color: printer.color ? color : undefined, duplex };
  setSetting("printerChoice", { ...settings.printerChoice, [printer.id]: choice });
  setSetting("printerPick", printer.id);
}

/* ── 목록 ── */

const CHECKING = { tone: "idle", text: "상태 확인 중" };
const UNKNOWN = { tone: "idle", text: "상태 확인 불가" };
const SILENT = { tone: "bad", text: "연결 안 됨" };
const UNSUPPORTED = { tone: "bad", text: "직접 전송 미지원 기종" };

/** 직접 전송 정보가 있으면 직접 전송, 없으면 윈도우 대기열 */
function build({ id, name, queue = null, usb = null, addresses = [] }) {
  const facts = remembered(id);
  return {
    id,
    name: shortName(name),
    queue,
    usb,
    addresses,
    via: usb ? VIA.usb : queue && !facts ? VIA.queue : VIA.direct,
    color: true,
    duplex: true,
    formats: [URF],
    urf: [],
    collates: false,
    ranges: false,
    sheet: A4,
    ...facts,
    state: CHECKING,
    ink: null,
  };
}

/** 고유번호가 다르면 같은 주소를 다른 프린터가 쓰는 것이다 */
const sameDevice = (known, found) => !known || known.toLowerCase() === found?.toLowerCase();

async function askFirst(addresses, uuid) {
  for (const address of addresses) {
    const about = await invoke("printer_ask", { address }).catch(() => null);
    if (about && sameDevice(uuid, first(about, "printer-uuid"))) return about;
  }
  return null;
}

/** 프린터에 지금 상태를 묻고 printer를 고친다. 직접 전송이 되는 기종이면 그 정보를 기억한다 */
async function look(printer) {
  if (printer.via === VIA.service) return;
  if (printer.usb) return (await import("./android.js")).lookUsb(printer);
  const places = [...new Set([printer.address, ...printer.addresses].filter(Boolean))];
  const about = await askFirst(places, printer.uuid);
  const facts = about && readAbout(about);
  if (facts?.formats.length) {
    remember(printer.id, facts);
    Object.assign(printer, facts, { via: VIA.direct, state: stateOf(about), ink: lowInk(about) });
  } else if (printer.via === VIA.direct) {
    printer.state = facts ? UNSUPPORTED : SILENT;
    printer.ink = null;
  } else if (printer.queue) {
    await lookQueue(printer);
  }
}

async function lookQueue(printer) {
  const [abilities, list] = await Promise.all([
    invoke("printer_abilities", { name: printer.queue }).catch(() => null),
    invoke("printers_list").catch(() => []),
  ]);
  const entry = list.find((item) => item.name === printer.queue);
  const obstacle = obstacleOf(entry?.reasons);
  if (abilities) Object.assign(printer, abilities);
  if (!entry) return void (printer.state = UNKNOWN);
  printer.state = obstacle
    ? { tone: obstacle.title.includes("연결") ? "bad" : "warn", text: obstacle.title }
    : { tone: "ok", text: "준비됨", detail: waiting(entry?.jobs || 0) };
}

/** 상태 묻기를 한 번에 하나만. 인쇄를 누르면 이 약속을 기다린다 */
export function refresh(printer) {
  printer.asking ||= look(printer).finally(() => {
    printer.asking = null;
    if (printer.state === CHECKING) printer.state = UNKNOWN;
  });
  return printer.asking;
}

/** 전송 경로와 지원 기능을 아직 모른다 */
export const isChecking = ({ state }) => state === CHECKING;

const addedPrinters = () =>
  (settings.printerAdded || []).map((item) => ({
    ...build({ ...item, addresses: [item.address] }),
    added: true,
  }));

async function findOnWindows(onFound) {
  const list = await invoke("printers_list");
  const queues = list
    .sort((a, b) => b.isDefault - a.isDefault)
    .map((item) =>
      build({ id: item.name, name: item.name, queue: item.name, addresses: item.addresses }),
    );
  const known = new Set(queues.map((item) => item.uuid).filter(Boolean));
  const added = addedPrinters().filter((item) => !known.has(item.uuid));
  for (const printer of [...queues, ...added]) onFound(printer);
  return { blocked: false };
}

/** 찾는 대로 onFound에 하나씩 준다. blocked는 휴대폰에서 주변 기기 접근이 막혔다는 뜻 */
export async function findPrinters(onFound, { again = false } = {}) {
  if (!IS_ANDROID) return findOnWindows(onFound);
  const { searchPrinters } = await import("./android.js");
  return searchPrinters({ build, added: addedPrinters(), onFound, again });
}

export async function stopFinding() {
  if (IS_ANDROID) (await import("./android.js")).stopSearch();
}

/** 지난번에 쓴 프린터. 다 찾아도(done) 없거나 처음이면 윈도우 기본 프린터부터 */
export function pickFirst(printers, done) {
  const { printerPick } = settings;
  const last = printers.find((item) => item.id === printerPick);
  if (last || (printerPick && !done)) return last || null;
  return printers.find((item) => item.via !== VIA.service) || null;
}

/* ── 주소로 추가·변경 ── */

/** 입력한 주소의 프린터를 확인해 목록에 넣는다. 응답이 없거나 직접 전송을 받지 않으면 이유를 던진다 */
export async function addByAddress(address) {
  const about = await invoke("printer_ask", { address });
  const facts = readAbout(about);
  if (!facts.formats.length) throw "직접 전송을 지원하지 않는 프린터";
  const id = facts.uuid || facts.address;
  const item = { id, name: facts.model || facts.address, address: facts.address };
  const others = (settings.printerAdded || []).filter((saved) => saved.id !== id);
  setSetting("printerAdded", [...others, item]);
  remember(id, facts);
  const printer = build({ ...item, addresses: [item.address] });
  return Object.assign(printer, {
    added: true,
    state: stateOf(about),
    ink: lowInk(about),
  });
}

/** 주소로 추가한 프린터를 목록에서 뺀다. 되살리는 함수를 준다 */
export function removeAdded(printer) {
  const before = settings.printerAdded || [];
  setSetting(
    "printerAdded",
    before.filter((item) => item.id !== printer.id),
  );
  return () => setSetting("printerAdded", before);
}

/** 이 프린터의 주소를 바꾼다. 같은 프린터가 아니면 이유를 던진다 */
export async function moveAddress(printer, address) {
  const about = await invoke("printer_ask", { address });
  const facts = readAbout(about);
  if (!sameDevice(printer.uuid, facts.uuid)) throw `다른 프린터의 주소 — ${facts.model}`;
  remember(printer.id, facts);
  setSetting(
    "printerAdded",
    (settings.printerAdded || []).map((item) =>
      item.id === printer.id ? { ...item, address: facts.address } : item,
    ),
  );
  Object.assign(printer, facts, { via: VIA.direct, state: stateOf(about), ink: lowInk(about) });
}

/* ── 화면 글자 ── */

export const abilityText = ({ color, duplex }) =>
  `${color ? "컬러" : "흑백"}, ${duplex ? "양면" : "단면"}`;

const VIA_TEXT = {
  [VIA.direct]: "직접 전송",
  [VIA.queue]: "윈도우 인쇄 대기열",
};

export const listText = (printer) => `${VIA_TEXT[printer.via]} · ${abilityText(printer)}`;
