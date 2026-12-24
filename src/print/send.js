// 코단스 — 인쇄 보내기: 프린터에 맞는 자료(PDF 또는 쪽 이미지)를 만들어 넘기고 진행을 묻는다 (2026-12-24)
import { invoke } from "@tauri-apps/api/core";
import { toBase64 } from "../cloudcrypto.js";
import { IS_ANDROID } from "../platform.js";
import { IPP_SIDES, backTurned, repeatPages, sidesOf, toRanges, toSheets } from "./pages.js";
import { PDF, URF, VIA } from "./printers.js";
import { buildUrf } from "./render.js";

const A4_MEDIA = "iso_a4_210x297mm";
/** base64는 3바이트씩 묶이므로 3의 배수로 나눈다 */
const PIECE = 3 * 1024 * 1024;

/** 프린터 화면과 작업 목록에 남는 이름. 문서 이름은 넣지 않는다 */
function jobName() {
  const letters = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  const picks = crypto.getRandomValues(new Uint8Array(5));
  return `문서 ${[...picks].map((pick) => letters[pick % letters.length]).join("")}`;
}

/**
 * 인쇄 하나. paper는 render.js로 연 문서, pages는 담을 쪽 번호.
 * own은 코단스가 만든 PDF인지, sheet는 용지를 따로 정했을 때(윈도우 인쇄 창)
 */
export function makeRequest({ paper, own, printer, pages, copies, color, duplex, name, ...rest }) {
  return {
    paper,
    own,
    printer,
    pages,
    copies,
    color,
    duplex,
    name,
    sheet: printer.sheet,
    fromDialog: false,
    ...rest,
    sheets: toSheets(pages, duplex).length * copies,
  };
}

/** PDF를 그대로 보내도 되는가. 암호, 빠진 글꼴, 크기 때문에 달라질 수 있으면 쪽 이미지로 보낸다 */
async function fitsAsPdf({ paper, own, printer, pages, copies, color }) {
  if (!printer.formats.includes(PDF)) return false;
  if (!printer.formats.includes(URF)) return true;
  // USB로는 문서만 보낼 수 있어 매수와 흑백을 자료에 담아야 한다
  if (printer.via === VIA.usb && (copies > 1 || !color)) return false;
  if (paper.locked || paper.bytes.length > printer.pdfLimit) return false;
  if (pages.length < paper.count && !printer.ranges) return false;
  return own || !(await paper.lacksFont(pages));
}

/** 쪽 범위나 매수를 따로 전할 수 없는 프린터에 보낼, 고른 쪽만 담은 PDF */
async function pickPages(paper, order) {
  if (paper.locked) throw "보안 설정된 PDF는 이 프린터에서 전체 쪽 1부만 인쇄 가능";
  const { openPdf } = await import("../pdfedit/index.js");
  const pdf = await openPdf(paper.bytes);
  try {
    return await pdf.exportPages(order);
  } finally {
    pdf.close();
  }
}

async function addToSpool(id, bytes) {
  for (let at = 0; at < bytes.length; at += PIECE) {
    const data = toBase64(bytes.subarray(at, at + PIECE));
    await invoke("print_spool_add", { id, data });
  }
}

/** 보내는 길마다 다른 명령 */
const ROUTES = {
  [VIA.direct]: ({ printer, name, color }, { id, format, copies, sides, ranges }) =>
    invoke("print_send", {
      id,
      order: {
        address: printer.address,
        uuid: printer.uuid,
        name,
        format,
        copies,
        sides: IPP_SIDES[sides],
        color: color ? "color" : "monochrome",
        media: A4_MEDIA,
        ranges,
      },
    }),
  [VIA.queue]: ({ printer, name, color, fromDialog }, { id, copies, sides }) =>
    invoke("printers_send", {
      id,
      order: { printer: printer.queue, name, copies, sides: IPP_SIDES[sides], color, fromDialog },
    }),
  [VIA.usb]: async ({ printer }, { id }) =>
    (await import("./android.js")).usbSend({ device: printer.usb, id }),
};

/**
 * 자료를 만들어 보내기 시작하고 번호를 준다. 만드는 중에 그만두면 null.
 * onPage는 이미지로 만든 쪽 수를 알린다
 */
export async function send(request, { onPage, stopped }) {
  const { paper, printer, pages, copies, color, duplex, sheet } = request;
  request.name = jobName();
  const id = await invoke("print_spool_new");
  try {
    const sides = sidesOf(paper.sizes[pages[0]], duplex);
    const asPdf = printer.via !== VIA.queue && (await fitsAsPdf(request));
    const partial = pages.length < paper.count;
    // 부 수를 맡길 수 없는 프린터에는 쪽을 되풀이해 담는다
    const repeats = !asPdf && printer.via !== VIA.queue && copies > 1 && !printer.collates;
    if (asPdf) {
      const copied = printer.via === VIA.usb && copies > 1;
      const picked = copied || (partial && !printer.ranges);
      const order = copied ? repeatPages(pages, copies, false) : pages;
      await addToSpool(id, picked ? await pickPages(paper, order) : paper.bytes);
    } else {
      const order = repeats ? repeatPages(pages, copies, duplex) : pages;
      const turnBack = backTurned(printer.urf, sides);
      const progress = { stopped, onPage: (made) => onPage(made, order.length) };
      const add = (bytes) => addToSpool(id, bytes);
      await buildUrf(paper, { order, sheet, color, sides, turnBack }, add, progress);
    }
    if (stopped()) {
      await dropSpool(id);
      return null;
    }
    await ROUTES[printer.via](request, {
      id,
      format: asPdf ? PDF : URF,
      copies: repeats ? 1 : copies,
      sides,
      ranges: asPdf && partial && printer.ranges ? toRanges(pages) : [],
    });
    return id;
  } catch (error) {
    await dropSpool(id);
    throw error;
  }
}

const dropSpool = (id) => invoke("print_spool_drop", { id }).catch(() => {});

/* ── 진행 ── */

async function ask(via, command, id) {
  if (via !== VIA.usb) return invoke(`print_${command}`, { id });
  const { usbStatus, usbCancel, usbLeave } = await import("./android.js");
  return { status: usbStatus, cancel: usbCancel, leave: usbLeave }[command](id);
}

/** 휴대폰은 화면이 꺼져도 전송이 이어지고 결과가 남도록 알림을 띄운다 */
const notice = async (name, ...args) => {
  if (IS_ANDROID) (await import("./android.js"))[name](...args);
};

export const beginNotice = (printer) => notice("beginNotice", printer);
export const endNotice = () => notice("endNotice");

export const statusOf = (via, id) => ask(via, "status", id);
export const cancelJob = (via, id) => ask(via, "cancel", id);
export const leaveJob = (via, id) => ask(via, "leave", id).catch(() => {});
