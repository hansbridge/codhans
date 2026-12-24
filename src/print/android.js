// 코단스 — 휴대폰 인쇄: 와이파이·USB 프린터 찾기, PDF 만들기, 안드로이드 인쇄 서비스 (2026-12-24)
import { addPluginListener, invoke } from "@tauri-apps/api/core";
import { toBase64 } from "../cloudcrypto.js";
import { settings } from "../store.js";
import { PDF, URF, VIA } from "./printers.js";

const print = (command, args = {}) => invoke(`plugin:print|${command}`, args);
/** 이만큼 찾아도 없으면 없다고 알린다. 뒤늦게 찾은 것도 목록에는 더해진다 */
const SEARCH_MS = 5000;

/* ── 프린터 찾기 ── */

const uuidOf = (uuid) => (uuid ? `urn:uuid:${uuid.replace(/^urn:uuid:/i, "").toLowerCase()}` : "");

const service = {
  id: "service",
  name: "안드로이드 인쇄 서비스",
  about: "제조사 인쇄 앱과 PDF 저장",
  via: VIA.service,
  state: { tone: "ok", text: "준비됨" },
};

let stopListening = () => {};

export function stopSearch() {
  stopListening();
  print("searchStop").catch(() => {});
}

/** again: 주변 기기 접근을 거부한 뒤 다시 허용하려 할 때. 안드로이드가 더 묻지 않으면 앱 설정을 연다 */
export async function searchPrinters({ build, added, onFound, again }) {
  const known = new Map();
  const add = (printer) => {
    known.set(printer.id, printer);
    onFound(printer);
  };

  // 지난번에 쓴 프린터는 찾기를 기다리지 않고 바로 보여 준다
  const last = settings.printerKnown[settings.printerPick];
  if (last) add(build({ id: settings.printerPick, name: last.model, addresses: [last.address] }));
  for (const printer of added) if (!known.has(printer.id)) add(printer);
  add({ ...build(service), ...service });

  stopListening();
  let open = true;
  const listener = await addPluginListener("print", "found", ({ address, name, uuid }) => {
    if (!open) return;
    const id = uuidOf(uuid) || address;
    const same = known.get(id);
    if (same) same.addresses = [address, ...same.addresses.filter((item) => item !== address)];
    else add(build({ id, name, addresses: [address] }));
  });
  stopListening = () => {
    open = false;
    listener.unregister().catch(() => {});
  };

  const { usb, network } = await print("search", { again });
  for (const { id, device, name } of usb) add(build({ id, name, usb: device }));
  if (network) await new Promise((resolve) => setTimeout(resolve, SEARCH_MS));
  return { blocked: !network };
}

/* ── USB 케이블 ── */

/** 「…;CMD:SPL,URF;…」에서 받을 수 있는 형식 */
function formatsOf(identity) {
  const commands = identity.match(/(?:CMD|COMMAND SET):([^;]*)/i)?.[1].toUpperCase() || "";
  return [/\bPDF\b/.test(commands) && PDF, /URF/.test(commands) && URF].filter(Boolean);
}

/** 접근 허용을 받고 형식을 읽는다. 거부했으면 프린터를 다시 고를 때(asked를 지움)만 또 묻는다 */
export async function lookUsb(printer) {
  if (printer.asked) return;
  printer.asked = true;
  try {
    const { identity, denied } = await print("usbOpen", { device: printer.usb });
    if (denied) {
      printer.formats = [];
      printer.state = { tone: "bad", text: "접근 허용 필요" };
      return;
    }
    printer.formats = formatsOf(identity);
    // 쪽 이미지만 받는 기종은 컬러를 받는지 알려 주지 않아 모두 받는 흑백으로 보낸다
    printer.color = printer.formats.includes(PDF);
    // PDF만 받는 기종에는 흑백으로 바꿔 달라고 전할 길이 없다
    printer.colorOnly = printer.color && !printer.formats.includes(URF);
    printer.duplex = false;
    printer.state = printer.formats.length
      ? { tone: "ok", text: "준비됨" }
      : { tone: "bad", text: "직접 인쇄 미지원 기종" };
  } catch (error) {
    printer.formats = [];
    printer.state = { tone: "bad", text: String(error) };
  }
}

export const usbSend = ({ device, id }) => print("usbSend", { device, id });
export const usbStatus = async (id) => (await print("usbStatus", { id })).status;
export const usbCancel = (id) => print("usbCancel", { id });
export const usbLeave = (id) => print("usbLeave", { id });

/* ── 문서 → PDF ── */

const BROWSER_MARGIN = 10;

/** 화면 밖 웹뷰가 자료 파일에 적은 것을 읽어 온다 */
export async function pagePdf(url, { background, scale, margin, sheet }) {
  const id = await invoke("print_spool_new");
  try {
    const margins = sheet?.margins || Array(4).fill(margin ?? BROWSER_MARGIN);
    const landscape = Boolean(sheet?.landscape);
    await print("pagePdf", { id, url, background, scale, margins, landscape });
    return new Uint8Array(await invoke("print_spool_read", { id }));
  } finally {
    invoke("print_spool_drop", { id }).catch(() => {});
  }
}

/* ── 안드로이드 인쇄 서비스 ── */

export async function openPrintService({ paper }, name) {
  const id = await invoke("print_spool_new");
  const piece = 3 * 1024 * 1024;
  for (let at = 0; at < paper.bytes.length; at += piece) {
    await invoke("print_spool_add", { id, data: toBase64(paper.bytes.subarray(at, at + piece)) });
  }
  await print("service", { id, name, pages: paper.count });
}

/* ── 진행 알림 ── */

export const beginNotice = (printer) => print("begin", { printer }).catch(() => {});
export const endNotice = () => print("end").catch(() => {});
