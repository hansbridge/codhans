// 코단스 — 인쇄 진행 카드: 만들기·전송·인쇄 상태와 결과, 실패했을 때 고르는 다음 행동 (2026-12-24)
import { errorText } from "../api.js";
import { confirmDialog, el, iconButton, promptDialog, setChildren } from "../ui.js";
import { VIA, findPrinters, moveAddress, obstacleOf, refresh, stopFinding } from "./printers.js";
import { beginNotice, cancelJob, endNotice, leaveJob, send, statusOf } from "./send.js";

const POLL_MS = 500;
const DONE_MS = 8000;

const host = el("div.print-jobs", { "aria-live": "polite" });
/** 진행 중이거나 결과를 보이고 있는 인쇄 */
const jobs = new Set();
/** 다른 프린터를 고를 때 인쇄 창을 여는 쪽(print.js). 쪽 범위·인쇄 면은 그대로 이어진다 */
let reopen = () => {};

export function onReopen(handler) {
  reopen = handler;
}

const clock = () => new Date().toLocaleTimeString("ko-KR", { hour: "numeric", minute: "2-digit" });

const summary = ({ pages, copies, sheets }) =>
  [`${pages.length}쪽`, copies > 1 && `${copies}부`, `용지 ${sheets}장`]
    .filter(Boolean)
    .join(" · ");

/** 프린터가 받지 않은 이유(IPP 상태 코드) */
const REFUSALS = {
  "0x0401": "프린터의 사용 권한 확인 필요.",
  "0x0402": "프린터의 사용자 인증 필요.",
  "0x0403": "프린터의 사용 권한 확인 필요.",
  "0x0408": "프린터가 받을 수 있는 크기를 넘은 문서.",
  "0x040a": "프린터가 지원하지 않는 문서 형식.",
  "0x0503": "프린터에서 처리할 수 없는 상태.",
  "0x0506": "프린터가 새 작업을 받지 않는 상태.",
  "0x0507": "다른 작업을 처리하는 중.",
};

/* ── 카드 모양 ── */

const button = ([label, action, primary]) =>
  el(`button${primary ? ".main" : ""}`, { type: "button", onclick: action }, label);

/** tone이 있으면 점을 붙인 알림, 없으면 진행 막대 */
function draw(job, { tone, title, text, share, actions = [] }) {
  const words = [el("b", {}, title), el("p", {}, text)];
  const bar = el("div.print-bar", {}, [el("i")]);
  bar.firstChild.style.width = `${Math.round((share || 0) * 100)}%`;
  // 버튼에 「닫기」가 없는 실패 알림은 모서리에서 닫는다
  const closing = tone === "bad" && !actions.some(([label]) => label === "닫기");
  const head = () =>
    el("div.print-head", {}, [
      el(`span.print-dot.${tone}`),
      el("div", {}, words),
      closing ? iconButton("close", "닫기", () => remove(job)) : null,
    ]);
  setChildren(
    job.card,
    ...(tone ? [head()] : [...words, bar]),
    actions.length ? el("div.print-actions", {}, actions.map(button)) : null,
  );
}

/** 같은 내용이면 다시 그리지 않는다. 누르려던 버튼이 바뀌지 않게 한다 */
function show(job, look) {
  const key = JSON.stringify([look, (look.actions || []).map(([label]) => label)]);
  if (job.look === key) return;
  job.look = key;
  draw(job, look);
}

/** keepPaper: 만들어 둔 문서를 인쇄 창이 이어 쓴다 */
function remove(job, { keepPaper = false } = {}) {
  clearTimeout(job.timer);
  jobs.delete(job);
  job.card.remove();
  if (!keepPaper) job.request.paper.close();
  if (job.id) leaveJob(job.request.printer.via, job.id);
  if (!jobs.size) host.remove();
}

function finish(job, look) {
  job.sending = false;
  if (!job.id) endNotice();
  show(job, look);
}

function finishSoon(job, look) {
  finish(job, look);
  job.timer = setTimeout(() => remove(job), DONE_MS);
}

/* ── 시작 ── */

export function startJob(request) {
  const job = { request, card: el("section.print-job"), id: null, sending: true, stopped: false };
  jobs.add(job);
  document.body.append(host);
  host.append(job.card);
  run(job);
}

/** 만드는 중이거나 프린터로 보내는 중인 인쇄가 있는가. 이때 앱을 닫으면 인쇄되지 않는다 */
const isSending = () => [...jobs].some((job) => job.sending);

/** 앱을 닫아도 되는가. 보내는 중이면 묻는다 */
export async function mayClose() {
  if (!isSending()) return true;
  return Boolean(
    await confirmDialog(
      "인쇄 전송 중",
      "지금 닫으면 전송 중인 문서가 인쇄되지 않거나 일부만 인쇄될 수 있습니다.",
      "닫기",
      { danger: true, safe: true },
    ),
  );
}

function stopPreparing(job) {
  job.stopped = true;
  endNotice();
  remove(job);
}

async function run(job) {
  const { request } = job;
  const { printer, pages } = request;
  const preparing = (made, total) =>
    show(job, {
      title: total > 1 ? `인쇄 준비 중 · ${made} / ${total}쪽` : "인쇄 준비 중",
      text: printer.name,
      share: made / total,
      actions: [["인쇄 취소", () => stopPreparing(job)]],
    });
  job.sending = true;
  beginNotice(printer.name);
  preparing(0, pages.length);
  try {
    if (printer.via === VIA.direct) {
      await refresh(printer);
      if (printer.state.tone === "bad") return offline(job);
    }
    job.id = await send(request, { onPage: preparing, stopped: () => job.stopped });
    if (job.stopped) {
      if (job.id) cancelJob(printer.via, job.id);
      return;
    }
    follow(job);
  } catch (error) {
    if (!job.stopped) failed(job, errorText(error));
  }
}

async function follow(job) {
  while (jobs.has(job)) {
    const status = await statusOf(job.request.printer.via, job.id).catch(() => null);
    if (!status) return remove(job);
    job.status = status;
    if ((SHOW[status.phase] || SHOW.connect)(job, status) === false) return;
    await new Promise((resolve) => setTimeout(resolve, POLL_MS));
  }
}

/* ── 단계마다 보이는 것. false를 주면 더 묻지 않는다 ── */

const cancelAction = (job) => [
  job.canceling ? "취소 중" : "인쇄 취소",
  () => {
    job.canceling = true;
    cancelJob(job.request.printer.via, job.id);
  },
];

const again = (job) => () => {
  leaveJob(job.request.printer.via, job.id);
  Object.assign(job, { id: null, status: null, canceling: false, stopped: false, look: "" });
  run(job);
};

const otherPrinter = (job) => () => {
  remove(job, { keepPaper: true });
  reopen(job.request);
};

const SHOW = {
  connect: (job) =>
    show(job, {
      title: "프린터 연결 중",
      text: job.request.printer.name,
      actions: [cancelAction(job)],
    }),

  send: (job, { sent, total }) =>
    show(job, {
      title: total ? `전송 중 · ${Math.round((sent / total) * 100)}%` : "전송 중",
      text: job.request.printer.name,
      share: total ? sent / total : 0,
      actions: [cancelAction(job)],
    }),

  print(job, { pages: printed, reasons, detail }) {
    const { printer, pages, copies } = job.request;
    // USB는 용지 없음처럼 막힌 동안에도 아직 보내는 중이다
    job.sending = printer.via === VIA.usb;
    const total = pages.length * copies;
    const obstacle = obstacleOf(reasons);
    if (detail === "uncanceled") {
      return show(job, {
        tone: "warn",
        title: "인쇄 취소 안 됨",
        text: "프린터가 취소 요청을 받지 않아 프린터 화면에서 작업을 취소해야 합니다.",
        actions: [["닫기", () => remove(job)]],
      });
    }
    if (obstacle) {
      const from = printed && printed < total ? ` · ${printed + 1}쪽부터 대기` : "";
      return show(job, {
        tone: "warn",
        title: `${obstacle.title}${from}`,
        text: obstacle.help,
        actions: [cancelAction(job)],
      });
    }
    show(job, {
      title: printed ? `인쇄 중 · ${Math.min(printed, total)} / ${total}쪽` : "인쇄 중",
      text: printer.name,
      share: printed / total,
      actions: [cancelAction(job)],
    });
  },

  done(job, { pages: printed, reasons = [] }) {
    if (reasons.includes("job-completed-with-errors")) {
      const { pages, copies } = job.request;
      const counted = printed
        ? ` 프린터가 보고한 출력 ${printed} / ${pages.length * copies}쪽.`
        : "";
      finish(job, {
        tone: "warn",
        title: "인쇄 오류 발생",
        text: `오류로 프린터 작업이 종료됨.${counted} 출력된 용지 확인 필요.`,
        actions: [
          ["다시 인쇄", again(job)],
          ["닫기", () => remove(job)],
        ],
      });
      return false;
    }
    finishSoon(job, {
      tone: "ok",
      title: "인쇄 완료",
      text: `${summary(job.request)} · ${clock()}`,
    });
    return false;
  },

  sent(job) {
    finishSoon(job, {
      tone: "ok",
      title: "프린터로 전송 완료",
      text: `${summary(job.request)} · ${clock()}`,
    });
    return false;
  },

  canceled(job) {
    const { printer } = job.request;
    const text = printer.via === VIA.usb ? "이미 전송된 쪽은 출력될 수 있습니다." : printer.name;
    finishSoon(job, { tone: "idle", title: "인쇄 취소됨", text });
    return false;
  },

  aborted(job) {
    finish(job, {
      tone: "bad",
      title: "프린터에서 인쇄 중단됨",
      text: `${job.request.printer.name} 작업 미완료. 출력된 용지 확인 필요.`,
      actions: [
        ["다시 인쇄", again(job), true],
        ["닫기", () => remove(job)],
      ],
    });
    return false;
  },

  offline(job) {
    offline(job);
    return false;
  },

  other(job) {
    const { printer } = job.request;
    finish(job, {
      tone: "bad",
      title: "현재 네트워크에 없는 프린터",
      text: `등록된 프린터 ${printer.name}의 주소와 일치하지 않아 인쇄 작업을 전송하지 않았습니다.`,
      actions: [
        ["프린터 선택", otherPrinter(job), true],
        ["주소 변경", () => changeAddress(job)],
      ],
    });
    return false;
  },

  rejected(job, { detail }) {
    const code = detail.startsWith("0x") && `프린터에서 작업 거부됨 (${detail}).`;
    failed(job, REFUSALS[detail] || code || detail);
    return false;
  },

  unclear(job, { detail }) {
    job.sending = false;
    if (!job.checked) {
      return show(job, {
        tone: "warn",
        title: "전송 결과 확인 필요",
        text: "전송 중 연결이 끊겼습니다. 중복 인쇄를 막기 위해 프린터에 남은 작업이 확인될 때까지 다시 전송하지 않습니다.",
        actions: [
          ["작업 확인", () => (job.checked = true), true],
          ["닫기", () => remove(job)],
        ],
      });
    }
    const [text, retry] = LEFT_OVER[detail] || LEFT_OVER.silent;
    show(job, {
      tone: "warn",
      title: "전송 결과 확인 필요",
      text,
      actions: [
        ...(retry ? [["다시 인쇄", again(job), true]] : []),
        ...(detail === "waiting" ? [cancelAction(job)] : []),
        ["닫기", () => remove(job)],
      ],
    });
  },
};

/** 프린터에 작업이 남아 있는지 물은 결과와, 다시 인쇄를 권할지 */
const LEFT_OVER = {
  unlisted: ["프린터가 작업 목록을 제공하지 않음. 출력된 용지와 프린터 화면 확인 필요.", false],
  silent: ["프린터 응답 없음. 연결되면 작업 상태를 자동으로 다시 확인합니다.", false],
  waiting: [
    "프린터에 이 문서의 작업이 남아 있습니다. 인쇄가 재개되면 진행 상태가 표시됩니다.",
    false,
  ],
  none: ["프린터에 남은 작업 없음. 출력된 용지가 없으면 다시 인쇄 필요.", true],
};

/* ── 실패 ── */

function failed(job, reason) {
  finish(job, {
    tone: "bad",
    title: "인쇄 실패",
    text: `${reason || "원인 확인 불가."}\n인쇄 작업은 전송되지 않았습니다.`,
    actions: [
      ["다시 시도", again(job), true],
      ["다른 프린터", otherPrinter(job)],
    ],
  });
}

function offline(job) {
  finish(job, {
    tone: "bad",
    title: "프린터 연결 안 됨",
    text: `${job.request.printer.name} 응답 없음.\n인쇄 작업은 전송되지 않았습니다.`,
    actions: [
      ["다시 연결", () => reconnect(job), true],
      ["다른 프린터", otherPrinter(job)],
    ],
  });
}

/** 아무것도 전송되지 않았을 때만 온다. 주소가 바뀌었을 수 있어 프린터를 새로 찾는다 */
async function reconnect(job) {
  const { request } = job;
  show(job, { title: "프린터 연결 중", text: request.printer.name, actions: [] });
  let same = null;
  await findPrinters((printer) => {
    if (printer.id === request.printer.id) same = printer;
  }).catch(() => {});
  stopFinding();
  if (same) request.printer.addresses = same.addresses;
  if (jobs.has(job)) again(job)();
}

async function changeAddress(job) {
  const { printer } = job.request;
  const address = await promptDialog("프린터 주소", printer.address, "192.168.0.10", "변경", {
    inputMode: "url",
  });
  if (!address) return;
  try {
    await moveAddress(printer, address);
    again(job)();
  } catch (error) {
    draw(job, {
      tone: "bad",
      title: "프린터 주소 확인 필요",
      text: errorText(error),
      actions: [
        ["주소 변경", () => changeAddress(job), true],
        ["프린터 선택", otherPrinter(job)],
      ],
    });
  }
}
