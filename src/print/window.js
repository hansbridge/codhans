// 코단스 — 인쇄 창: 용지 미리보기와 설정. PC는 가운데 창, 휴대폰은 화면 전체를 쓴다 (2026-12-24)
import "./print.css";
import { invoke } from "@tauri-apps/api/core";
import { errorText } from "../api.js";
import { IS_ANDROID, isPhone } from "../platform.js";
import { settings } from "../store.js";
import { confirmDialog, el, icon, iconButton, promptDialog, setChildren, toast } from "../ui.js";
import { startJob } from "./card.js";
import { A4, MANY_SHEETS, isWide, parseRange, toSheets, uprightSheet } from "./pages.js";
import {
  VIA,
  abilityText,
  addByAddress,
  choiceOf,
  listText,
  findPrinters,
  isChecking,
  pickFirst,
  refresh,
  removeAdded,
  saveChoice,
  stopFinding,
} from "./printers.js";
import { openPages } from "./render.js";
import { makeRequest } from "./send.js";
import { PrintProblem } from "./source.js";

const STATE_EVERY_MS = 5000;
const REMAKE_MS = 300;
/** 오피스를 처음 켜는 변환도 이 안에는 끝난다 */
const SLOW_MS = 60_000;
const MAX_COPIES = 99;
/** 보이는 용지에서 이만큼 떨어진 쪽까지 미리 그린다 */
const NEAR = "700px";

let opened = null;

export const isPrintOpen = () => Boolean(opened);

/* ── 작은 부품 ── */

/** 하나 고르기. options는 { 값: 이름 } */
function segments(label, options, value, onPick) {
  const names = Object.entries(options);
  // 고를 것이 하나뿐이면 버튼처럼 보이지 않게 글로만 적는다
  if (names.length === 1) return el("span.print-fixed", {}, names[0][1]);
  return el(
    "div.print-segments",
    { role: "radiogroup", "aria-label": label },
    names.map(([id, name]) => {
      const on = String(value) === id;
      return el(
        `button${on ? ".on" : ""}`,
        { type: "button", role: "radio", "aria-checked": String(on), onclick: () => onPick(id) },
        name,
      );
    }),
  );
}

/** 넣는 중이라 아직 반영하지 않은 숫자 칸 */
const TYPING = "is-typing";

/** 줄이기·늘리기와 직접 입력 */
function stepper(label, value, { min, max, step, unit = "" }, onChange) {
  const clamp = (next) => Math.max(min, Math.min(max, next));
  const input = el("input", {
    value: `${value}${unit}`,
    inputMode: "numeric",
    "aria-label": label,
    onfocus: () => input.select(),
    oninput: () => input.classList.add(TYPING),
    onchange: () => {
      input.classList.remove(TYPING);
      onChange(clamp(parseInt(input.value, 10) || value));
    },
  });
  const move = (by, iconName, name) => {
    const button = iconButton(iconName, `${label} ${name}`, () => onChange(clamp(value + by)));
    button.disabled = clamp(value + by) === value;
    return button;
  };
  return el("div.print-stepper", {}, [
    move(-step, "minus", "줄이기"),
    input,
    move(step, "plus", "늘리기"),
  ]);
}

/** 다시 그려도 키보드로 가 있던 자리와 넣던 숫자를 잃지 않게 한다 */
function redraw(host, ...children) {
  if (host.querySelector(`.${TYPING}:focus`)) return;
  const items = () => [...host.querySelectorAll("button, input")];
  const at = items().indexOf(document.activeElement);
  setChildren(host, ...children);
  if (at >= 0) items()[at]?.focus();
}

const row = (label, ...body) => el("div.print-row", {}, [el("span", {}, label), ...body]);

/* ── 인쇄 창 ── */

/**
 * source는 source.js의 describe가 준 것. carry는 보내지 못한 인쇄에서 이어받는 것
 * { paper, options, range, text, seen, copies, color, duplex }
 */
export function openPrintWindow(source, carry = null) {
  if (opened) return;
  const cameFrom = document.activeElement;
  const state = {
    options: { ...(carry?.options || source.start) },
    paper: null,
    /** 설정을 바꿔 새로 만드는 중. 그동안 앞의 미리보기를 보여 준다 */
    stale: true,
    problem: null,
    printers: [],
    printer: null,
    searched: false,
    /** 휴대폰에서 주변 기기 접근이 허용되지 않아 와이파이 프린터를 찾지 못한다 */
    blocked: false,
    copies: carry?.copies || 1,
    range: carry?.range || "all",
    text: carry?.text || "",
    /** 미리보기에서 보고 있는 쪽 번호 */
    seen: carry?.seen ?? source.page - 1,
    color: true,
    duplex: false,
    listOpen: Boolean(carry),
    /** 준비되기 전에 인쇄를 눌렀다 */
    wanted: false,
  };
  /** 설정마다 만들어 둔 문서. 되돌리면 다시 만들지 않는다 */
  const made = new Map();
  if (carry) made.set(JSON.stringify(state.options), Promise.resolve(carry.paper));

  /* ── 틀 ── */

  const preview = el("div.print-preview", { tabIndex: -1 });
  const title = el("div.print-doc");
  const printerBox = el("div.print-printer");
  const rows = el("div.print-rows");
  const total = el("div.print-total");
  const actions = el("div.print-actions");
  const box = el("section.print-box", { role: "dialog", "aria-label": "인쇄" }, [
    el("header.print-top", {}, [
      iconButton("back", "뒤로", () => back()),
      el("b", {}, "인쇄"),
      el("span", {}, source.name),
    ]),
    preview,
    el("div.print-panel", {}, [el("h2", {}, "인쇄"), title, printerBox, rows, total, actions]),
  ]);
  const shade = el("div.print-window", {}, [box]);

  /* ── 계산 ── */

  const count = () => state.paper?.count || 0;

  function pages() {
    if (!count()) return [];
    if (isOutside() || state.range === "all") {
      return Array.from({ length: count() }, (_, index) => index);
    }
    if (state.range === "current") return [Math.min(state.seen, count() - 1)];
    return parseRange(state.text, count()) || [];
  }

  const sheet = () => state.printer?.sheet || A4;
  /** 설정과 전송을 안드로이드 인쇄 서비스에 맡기는가 */
  const isOutside = () => state.printer?.via === VIA.service;
  const isReady = () =>
    Boolean(!state.stale && state.printer && !isChecking(state.printer) && pages().length);

  /* ── 문서 만들기 ── */

  let making = 0;
  let makeTimer = 0;
  let slowTimer = 0;

  function makeOnce(key) {
    if (!made.has(key)) {
      const options = JSON.parse(key);
      const paper = source.make(options).then(openPages);
      made.set(key, paper);
      paper.catch(() => made.delete(key));
    }
    return made.get(key);
  }

  async function make() {
    const turn = ++making;
    const key = JSON.stringify(state.options);
    state.problem = null;
    state.stale = true;
    preview.classList.add("busy");
    if (!state.paper) showWaiting();
    renderActions();
    clearTimeout(slowTimer);
    slowTimer = setTimeout(() => turn === making && opened === self && showSlow(key), SLOW_MS);
    try {
      const paper = await makeOnce(key);
      if (turn !== making || opened !== self) return;
      state.paper = paper;
      state.stale = false;
    } catch (error) {
      if (turn !== making || opened !== self) return;
      state.paper = null;
      state.wanted = false;
      state.problem =
        error instanceof PrintProblem
          ? error
          : new PrintProblem("미리보기 실패", errorText(error), true);
    }
    clearTimeout(slowTimer);
    preview.classList.remove("busy");
    render();
    if (state.wanted) print();
  }

  function setOption(id, value) {
    state.options = { ...state.options, [id]: value };
    renderRows();
    clearTimeout(makeTimer);
    preview.classList.add("busy");
    // 버튼을 잇달아 누르는 동안에는 기다렸다가 한 번만 만든다
    making++;
    state.stale = true;
    renderActions();
    makeTimer = setTimeout(make, REMAKE_MS);
  }

  /* ── 미리보기 ── */

  let watcher = null;
  let drawn = "";

  function showWaiting() {
    drawn = "";
    setChildren(
      preview,
      el("div.print-message", {}, [
        el("i.print-spin"),
        el("p", {}, source.waiting || "인쇄 미리보기 준비 중"),
      ]),
    );
  }

  /** 변환이 끝나지 않을 때 기다리거나 처음부터 다시 만들게 한다 */
  function showSlow(key) {
    const again = () => {
      made.delete(key);
      state.paper = null;
      make();
    };
    drawn = "";
    preview.classList.remove("busy");
    setChildren(
      preview,
      el("div.print-message", {}, [
        el("i.print-spin"),
        el("p", {}, "미리보기 준비 시간이 길어지고 있음"),
        el("button.btn", { type: "button", onclick: again }, "다시 시도"),
      ]),
    );
  }

  function showProblem() {
    drawn = "";
    const { title: heading, message, retry } = state.problem;
    setChildren(
      preview,
      el("div.print-message", {}, [
        el("b", {}, heading),
        el("p", {}, message),
        retry ? el("button.btn", { type: "button", onclick: make }, "다시 시도") : null,
      ]),
    );
  }

  function caption(index, side, page) {
    const face = state.duplex ? (side ? " 뒤" : " 앞") : " 앞";
    return `용지 ${index + 1}${face} · ${page + 1}쪽`;
  }

  /** 휴대폰은 용지 한 장씩 옆으로 넘기고 이름 줄도 하나다 */
  function phoneCaption(index, faces, sheets) {
    const face = !state.duplex ? "" : faces > 1 ? " 앞 · 뒤" : " 앞";
    return el("div.print-caption", {}, [
      el("span", {}, `용지 ${index + 1}${face}`),
      el("span", {}, `${index + 1} / ${sheets}장`),
    ]);
  }

  function pageNode(page) {
    const size = uprightSheet(state.paper.sizes[page], sheet());
    const node = el(`div.print-page${isWide(size) ? ".wide" : ""}`, { dataset: { page } }, [
      el("canvas"),
    ]);
    node.style.setProperty("--ratio", size.width / size.height);
    return node;
  }

  function renderPreview() {
    if (state.problem) return showProblem();
    if (!state.paper) return;
    const list = pages();
    const phone = isPhone();
    const look = JSON.stringify([
      [...made.keys()].indexOf(JSON.stringify(state.options)),
      list,
      state.duplex,
      sheet(),
      phone,
    ]);
    preview.classList.toggle("gray", !state.color);
    if (look === drawn) return;
    const samePaper = drawn && JSON.parse(drawn)[0] === JSON.parse(look)[0];
    const place = preview.scrollTop;
    drawn = look;
    watcher?.disconnect();
    watcher = watchPages();
    if (!list.length) {
      return setChildren(
        preview,
        el("div.print-message", {}, el("p", {}, `쪽 범위 입력 필요 · 1–${count()}쪽`)),
      );
    }
    const sheets = toSheets(list, state.duplex);
    preview.classList.toggle("duplex", state.duplex);
    setChildren(
      preview,
      ...sheets.map((faces, index) =>
        el("div.print-sheet", {}, [
          el("div.print-faces", {}, faces.map(pageNode)),
          phone
            ? phoneCaption(index, faces.length, sheets.length)
            : el(
                "div.print-caption",
                {},
                faces.map((page, side) => el("span", {}, caption(index, side, page))),
              ),
        ]),
      ),
    );
    preview.scrollTop = samePaper ? place : 0;
    for (const node of preview.querySelectorAll(".print-page")) watcher.observe(node);
  }

  /** 보이는 쪽만 그리고 멀어지면 지운다. 큰 문서도 메모리를 조금만 쓴다 */
  function watchPages() {
    const drawing = new Map();
    return new IntersectionObserver(
      (entries) => {
        for (const { target, isIntersecting } of entries) {
          const canvas = target.firstChild;
          drawing.get(target)?.cancel();
          drawing.delete(target);
          if (!isIntersecting) {
            canvas.width = 0;
            continue;
          }
          const width = Math.round(target.clientWidth * window.devicePixelRatio);
          const task = state.paper?.preview(Number(target.dataset.page), canvas, sheet(), width);
          if (!task) continue;
          drawing.set(target, task);
          task.promise.catch((error) => {
            if (error.name !== "RenderingCancelledException") console.warn(error);
          });
        }
      },
      { root: preview, rootMargin: NEAR },
    );
  }

  /** 미리보기 가운데에 가장 가까운 쪽 */
  function noteSeen() {
    if (state.range === "current") return;
    const { left, top, width, height } = preview.getBoundingClientRect();
    const hit = document
      .elementFromPoint(left + width / 2 - 4, top + height / 2)
      ?.closest(".print-page, .print-sheet");
    const page = hit?.matches(".print-page") ? hit : hit?.querySelector(".print-page");
    if (page) state.seen = Number(page.dataset.page);
  }

  /* ── 프린터 ── */

  function choosePrinter(printer, { keep = false, listOpen = false } = {}) {
    const from = (keep && carry) || choiceOf(printer);
    Object.assign(state, {
      printer,
      listOpen,
      color: printer.color && from.color,
      duplex: printer.duplex && from.duplex,
    });
    // USB 접근을 거부했던 프린터도 다시 고르면 새로 묻는다
    if (!printer.formats.length) printer.asked = false;
    watchState();
    render();
    if (state.wanted) print();
  }

  /** 용지·잉크·연결 상태는 창이 열려 있는 동안 계속 새로 묻는다 */
  async function watchState() {
    const { printer } = state;
    if (!printer) return;
    const before = JSON.stringify([printer.color, printer.duplex, printer.via]);
    await refresh(printer).catch(() => {});
    if (opened !== self || printer !== state.printer) return;
    if (before !== JSON.stringify([printer.color, printer.duplex, printer.via])) {
      const saved = choiceOf(printer);
      state.color = printer.color && (saved.color || state.color);
      state.duplex = printer.duplex && (saved.duplex || state.duplex);
    }
    if (printer.colorOnly) state.color = true;
    render();
    if (state.wanted) print();
  }

  function pickPrinter() {
    const first = !state.printer && pickFirst(state.printers, state.searched);
    // 지난번 프린터 대신 고른 것으로는 확인 없이 보내지 않는다
    if (first && state.wanted && settings.printerPick && first.id !== settings.printerPick) {
      state.wanted = false;
      toast(`이전에 사용한 프린터를 찾을 수 없어 ${first.name} 선택됨 · 확인 후 인쇄`);
    }
    // 「다른 프린터」로 다시 열었으면 펼친 목록을 그대로 둔다
    if (first) choosePrinter(first, { keep: true, listOpen: state.listOpen });
    else renderPrinter();
  }

  async function searchPrinters(again = false) {
    Object.assign(state, { printers: [], searched: false });
    try {
      const { blocked } = await findPrinters(
        (printer) => {
          if (opened !== self) return;
          state.printers.push(printer);
          pickPrinter();
        },
        { again },
      );
      state.blocked = blocked;
    } catch (error) {
      toast(`프린터 검색 실패 — ${errorText(error)}`, { tone: "danger" });
    }
    if (opened !== self) return;
    state.searched = true;
    pickPrinter();
    if (state.wanted && !state.printer) print();
    // 직접 전송이 되는지는 물어봐야 알 수 있어 목록을 펴기 전에 알아 둔다. USB는 고를 때 접근 허용을 묻는다
    const others = state.printers.filter((printer) => !printer.usb);
    await Promise.all(others.map((printer) => refresh(printer).catch(() => {})));
    if (opened === self) renderPrinter();
  }

  async function addPrinter() {
    const address = await promptDialog("프린터 주소", "", "192.168.0.10", "추가", {
      inputMode: "url",
    });
    if (!address || opened !== self) return;
    try {
      const printer = await addByAddress(address);
      state.printers = [...state.printers.filter((item) => item.id !== printer.id), printer];
      choosePrinter(printer);
    } catch (error) {
      toast(`프린터 추가 실패 — ${errorText(error)}`, { tone: "danger" });
    }
  }

  function toggleList(open = !state.listOpen) {
    state.listOpen = open;
    renderPrinter();
    if (open) printerBox.querySelector(".print-list .on, .print-list button")?.focus();
  }

  const stateText = ({ state: now, via }) =>
    [
      isPhone() && (via === VIA.usb ? "USB 케이블" : via === VIA.service ? "" : "와이파이"),
      now.text,
      !isPhone() && now.detail,
    ]
      .filter(Boolean)
      .join(" · ");

  const VIA_ICONS = { [VIA.usb]: "usb", [VIA.service]: "phone" };

  function printerItem(printer) {
    const on = printer === state.printer;
    const about = !IS_ANDROID
      ? listText(printer)
      : { [VIA.usb]: "케이블로 연결됨", [VIA.service]: printer.about }[printer.via] ||
        abilityText(printer);
    const row = el(
      `button${on ? ".on" : ""}`,
      { type: "button", onclick: () => choosePrinter(printer) },
      [
        icon(IS_ANDROID ? VIA_ICONS[printer.via] || "wifi" : "printer"),
        el("span", {}, [el("b", {}, printer.name), el("small", {}, about)]),
        on ? icon("check") : null,
      ],
    );
    if (!printer.added) return row;
    return el("div.print-added", {}, [
      row,
      iconButton("trash", "목록에서 삭제", () => removePrinter(printer)),
    ]);
  }

  /** 윈도우나 자동 검색으로 나온 프린터는 다음에 또 나오므로 직접 추가한 것만 지운다 */
  function removePrinter(printer) {
    const restore = removeAdded(printer);
    const at = state.printers.indexOf(printer);
    const wasPicked = printer === state.printer;
    state.printers = state.printers.filter((item) => item !== printer);
    const next = wasPicked && pickFirst(state.printers, true);
    if (next) choosePrinter(next, { listOpen: true });
    else {
      if (wasPicked) state.printer = null;
      render();
    }
    toast(`${printer.name} 삭제`, {
      actionLabel: "실행 취소",
      duration: 6000,
      action: () => {
        restore();
        if (opened !== self) return;
        state.printers.splice(at, 0, printer);
        if (wasPicked) choosePrinter(printer, { listOpen: true });
        else renderPrinter();
      },
    });
  }

  const addItem = () =>
    el("button", { type: "button", onclick: addPrinter }, [
      icon("plus"),
      el("span", {}, [
        el("b", {}, "주소로 추가"),
        IS_ANDROID ? el("small", {}, "자동 검색되지 않은 프린터") : null,
      ]),
    ]);

  function printerList() {
    if (!isPhone()) {
      return el("div.print-list", {}, [...state.printers.map(printerItem), addItem()]);
    }
    const of = (...ways) => state.printers.filter((printer) => ways.includes(printer.via));
    const group = (name, items) => (items.length ? [el("h3", {}, name), ...items] : []);
    const wifi = of(VIA.direct, VIA.queue).map(printerItem);
    const searching = !state.searched
      ? el("p", {}, "프린터 검색 중")
      : state.blocked
        ? el("button", { type: "button", onclick: () => searchPrinters(true) }, [
            icon("wifi"),
            el("span", {}, [
              el("b", {}, "주변 기기 접근 허용"),
              el("small", {}, "와이파이 프린터 검색에 필요"),
            ]),
          ])
        : el("p", {}, "검색된 프린터 없음");
    return el("div.print-list", {}, [
      el("header.print-top", {}, [
        iconButton("back", "뒤로", () => toggleList(false)),
        el("b", {}, "프린터 선택"),
      ]),
      el("div", {}, [
        ...group("와이파이", wifi.length ? wifi : [searching]),
        ...group("USB 케이블", of(VIA.usb).map(printerItem)),
        ...group("그 밖의 방법", [...of(VIA.service).map(printerItem), addItem()]),
      ]),
    ]);
  }

  function renderPrinter() {
    const { printer } = state;
    const button = el(
      "button.print-pick",
      {
        type: "button",
        "aria-expanded": String(state.listOpen),
        onclick: () => toggleList(),
      },
      [
        icon("printer"),
        el("span", {}, [
          el("b", {}, printer?.name || (state.searched ? "프린터 없음" : "프린터 검색 중")),
          el(
            "small",
            {},
            printer
              ? [el(`span.print-dot.${printer.state.tone}`), stateText(printer)]
              : state.searched
                ? state.blocked
                  ? "주변 기기 접근 허용 필요"
                  : "주소로 추가하거나 연결 후 다시 열기"
                : IS_ANDROID
                  ? "와이파이와 USB 확인 중"
                  : "윈도우 프린터 확인 중",
          ),
        ]),
        icon(isPhone() ? "chevronRight" : "chevronDown"),
      ],
    );
    redraw(
      printerBox,
      button,
      state.listOpen ? printerList() : null,
      printer?.ink ? el("p.print-ink", {}, printer.ink) : null,
    );
  }

  /* ── 설정 ── */

  const rangeInput = el("input.field.print-range", {
    value: state.text,
    placeholder: "예: 1-3, 5",
    "aria-label": "쪽 범위",
    oninput: () => {
      state.text = rangeInput.value;
      rangeInput.classList.toggle("wrong", Boolean(count() && state.text && !pages().length));
      renderPreview();
      renderActions();
    },
  });

  function setChoice(change) {
    Object.assign(state, change);
    render();
  }

  function setRange(range) {
    noteSeen();
    setChoice({ range });
    if (range === "custom") rangeInput.focus();
  }

  function optionRow(option) {
    const value = state.options[option.id];
    if (option.note) return row(option.label, el("span.print-fixed", {}, option.note));
    if (!option.options) {
      return row(
        option.label,
        stepper(option.label, value, option, (next) => setOption(option.id, next)),
      );
    }
    const pick = (id) => setOption(option.id, { true: true, false: false }[id] ?? id);
    return row(option.label, segments(option.label, option.options, value, pick));
  }

  function renderRows() {
    const { printer } = state;
    const colors = { color: "컬러", gray: "흑백" };
    const faces = { one: "단면", two: "양면" };
    if (printer && !printer.color) delete colors.color;
    if (printer?.colorOnly) delete colors.gray;
    if (printer && !printer.duplex) delete faces.two;
    const ranges = { all: "전체", current: "현재 쪽", custom: "직접 입력" };
    const common = () => [
      row(
        "매수",
        stepper("매수", state.copies, { min: 1, max: MAX_COPIES, step: 1 }, (copies) =>
          setChoice({ copies }),
        ),
      ),
      row("쪽", segments("쪽", ranges, state.range, setRange)),
      state.range === "custom" ? row("", rangeInput) : null,
      row(
        "색상",
        segments("색상", colors, state.color ? "color" : "gray", (id) =>
          setChoice({ color: id === "color" }),
        ),
      ),
      row(
        "인쇄 면",
        segments("인쇄 면", faces, state.duplex ? "two" : "one", (id) =>
          setChoice({ duplex: id === "two" }),
        ),
      ),
      isPhone() ? null : row("용지", el("span.print-fixed", {}, "A4 · 용지에 맞춤")),
    ];
    redraw(
      rows,
      // 매수·색상 같은 공통 설정은 안드로이드 인쇄 서비스 화면에서 고른다
      ...(isOutside() ? [] : common()),
      ...source.rows(state.options).map(optionRow),
    );
  }

  function renderActions() {
    const list = pages();
    const sheets = toSheets(list, state.duplex).length * state.copies;
    const details = [
      `${list.length}쪽`,
      state.duplex ? "양면" : "단면",
      state.copies > 1 && `${state.copies}부`,
    ];
    title.textContent = count() ? `${source.name} · ${count()}쪽` : source.name;
    title.title = source.name;
    setChildren(
      total,
      el("span", {}, list.length ? details.filter(Boolean).join(" · ") : ""),
      el("b", {}, list.length ? `용지 ${sheets}장` : ""),
    );
    const phoneLabel = list.length ? `인쇄 · 용지 ${sheets}장` : "인쇄";
    const ready = isOutside() ? "인쇄 서비스 열기" : phoneLabel;
    const label = state.wanted ? "준비되면 인쇄" : isPhone() ? ready : "인쇄";
    const blocked = Boolean(state.problem) || (Boolean(state.paper) && !list.length);
    const main = el(
      "button.main",
      { type: "button", disabled: blocked || state.wanted, onclick: print },
      [label, isPhone() || state.wanted ? null : el("kbd", {}, "Enter")],
    );
    redraw(
      actions,
      IS_ANDROID
        ? null
        : el(
            "button.print-link",
            { type: "button", disabled: !count() || state.stale, onclick: useWindowsDialog },
            "윈도우 인쇄 창",
          ),
      main,
      isPhone()
        ? null
        : el("button", { type: "button", onclick: () => close() }, ["취소", el("kbd", {}, "Esc")]),
    );
  }

  function render() {
    renderPrinter();
    renderRows();
    renderPreview();
    renderActions();
  }

  /* ── 인쇄 ── */

  /** 보내지 못했을 때 이 설정 그대로 다시 연다 */
  const carried = () => {
    const { options, range, text, seen, copies, color, duplex } = state;
    return { source, options, range, text, seen, copies, color, duplex };
  };

  const isManyAllowed = async (sheets) =>
    sheets <= MANY_SHEETS ||
    confirmDialog(
      `용지 ${sheets}장 인쇄`,
      `${source.name} · 많은 용지를 사용하는 인쇄 작업입니다.`,
      "인쇄",
      {
        safe: true,
      },
    );

  async function print() {
    if (state.problem) return;
    if (state.paper && !pages().length) return rangeInput.focus();
    if (!isReady()) {
      // 준비를 기다리지 않고 누른 것은 기억했다가 준비되면 보낸다
      state.wanted = Boolean(state.printer) || !state.searched;
      if (!state.wanted) toggleList(true);
      return renderActions();
    }
    state.wanted = false;
    // 접근을 거부했던 USB 프린터면 다시 묻는다
    if (state.printer.usb && !state.printer.formats.length) {
      state.printer.asked = false;
      await refresh(state.printer);
      if (opened !== self) return;
      render();
    }
    if (!state.printer.formats.length && state.printer.via !== VIA.queue) {
      toast(`${state.printer.name} — ${state.printer.state.text}. 다른 프린터 선택 필요`);
      return toggleList(true);
    }
    const { paper, printer, copies, color, duplex } = state;
    const request = makeRequest({
      paper,
      own: source.own,
      printer,
      pages: pages(),
      copies,
      color,
      duplex,
      carry: carried(),
    });
    if (printer.via === VIA.service) return openService(request);
    if (!(await isManyAllowed(request.sheets)) || opened !== self) return renderActions();
    saveChoice(printer, state);
    close({ keep: paper });
    startJob(request);
  }

  async function openService(request) {
    const { openPrintService } = await import("./android.js");
    try {
      await openPrintService(request, source.name);
      saveChoice(request.printer, state);
      close();
    } catch (error) {
      toast(`인쇄 서비스 열기 실패 — ${errorText(error)}`, { tone: "danger" });
    }
  }

  /** 제본·용지함처럼 드라이버에만 있는 설정이 필요할 때. 고른 뒤 바로 인쇄된다 */
  async function useWindowsDialog() {
    const { paper, printer } = state;
    if (!paper) return;
    shade.inert = true;
    try {
      const chosen = await invoke("printers_dialog", {
        name: printer?.queue || "",
        pages: paper.count,
      });
      if (!chosen || opened !== self) return;
      const [from, to] = chosen.range || [];
      const list = from
        ? Array.from({ length: to - from + 1 }, (_, index) => from - 1 + index)
        : pages();
      const queue = { id: chosen.printer, name: chosen.printer, queue: chosen.printer };
      const request = makeRequest({
        paper,
        own: source.own,
        printer: { ...queue, via: VIA.queue, formats: [], urf: [], sheet: chosen.sheet },
        pages: list,
        copies: chosen.copies,
        color: chosen.color,
        duplex: chosen.duplex,
        fromDialog: true,
        carry: carried(),
      });
      if (!(await isManyAllowed(request.sheets)) || opened !== self) return;
      close({ keep: paper });
      startJob(request);
    } catch (error) {
      toast(`윈도우 인쇄 창 열기 실패 — ${errorText(error)}`, { tone: "danger" });
    } finally {
      shade.inert = false;
    }
  }

  /* ── 키와 닫기 ── */

  /** 휴대폰 뒤로 가기·Esc: 펼친 목록부터 닫는다 */
  function back() {
    if (state.listOpen) toggleList(false);
    else close();
  }

  function keepFocusInside(event) {
    const all = [...box.querySelectorAll("button:not(:disabled), input")].filter(
      (node) => node.offsetWidth,
    );
    const edge = event.shiftKey ? all[0] : all.at(-1);
    if (document.activeElement !== edge && box.contains(document.activeElement)) return;
    event.preventDefault();
    (event.shiftKey ? all.at(-1) : all[0])?.focus();
  }

  let byTab = false;
  const SCROLL_KEYS = { PageDown: 0.9, PageUp: -0.9, ArrowDown: 0.12, ArrowUp: -0.12 };

  function onKey(event) {
    // 위에 뜬 확인 창·암호 창이 먼저다
    if (document.querySelector(".backdrop") || event.isComposing) return;
    const { key, target } = event;
    if (key === "Escape") {
      back();
    } else if (key === "Tab") {
      byTab = true;
      return keepFocusInside(event);
    } else if (key === "Enter") {
      if (target.closest?.(".print-list, .print-pick, .print-link, .print-message")) return;
      if (target.closest?.(".print-actions button:not(.main)")) return;
      // Tab으로 옮겨 간 설정 버튼에서는 그 설정을 고른다
      if (byTab && target.closest?.("button:not(.main)")) return;
      if (event.repeat) return event.preventDefault();
      // 입력하던 숫자를 먼저 반영한다
      target.blur?.();
      print();
    } else if (key in SCROLL_KEYS && !target.closest?.("input")) {
      if (target.closest?.(".print-list") && key.startsWith("Arrow")) {
        moveInList(key === "ArrowDown" ? 1 : -1);
      } else {
        preview.scrollBy({ top: preview.clientHeight * SCROLL_KEYS[key] });
      }
    } else {
      return;
    }
    event.preventDefault();
    event.stopPropagation();
  }

  function moveInList(by) {
    const items = [...printerBox.querySelectorAll(".print-list button")];
    const at = items.indexOf(document.activeElement);
    items[(at + by + items.length) % items.length]?.focus();
  }

  /** keep: 인쇄로 넘긴 문서. 진행 카드가 다 쓰고 닫는다 */
  function close({ keep = null } = {}) {
    if (opened !== self) return;
    opened = null;
    stopFinding();
    clearInterval(stateTimer);
    clearTimeout(makeTimer);
    clearTimeout(slowTimer);
    watcher?.disconnect();
    document.removeEventListener("keydown", onKey, true);
    document.removeEventListener("visibilitychange", onReturn);
    window.removeEventListener("resize", onResize);
    shade.remove();
    for (const paper of made.values()) {
      paper.then((item) => item !== keep && item.close()).catch(() => {});
    }
    if (!IS_ANDROID) cameFrom?.focus?.();
  }

  /** 휴대폰 키보드가 오르내릴 때도 불린다. 입력칸이 닫히지 않게 바뀐 것만 다시 그린다 */
  let phone = isPhone();
  /** 앱 설정에서 주변 기기 접근을 허용하고 돌아오면 바로 찾는다 */
  const onReturn = () => {
    if (document.visibilityState === "visible" && state.blocked && state.searched) searchPrinters();
  };

  function onResize() {
    drawn = "";
    renderPreview();
    if (phone === isPhone()) return;
    phone = isPhone();
    render();
  }

  /* ── 열기 ── */

  const self = { close };
  opened = self;
  preview.addEventListener("scroll", noteSeen, { passive: true });
  shade.addEventListener("pointerdown", ({ target }) => {
    byTab = false;
    if (state.listOpen && !target.closest(".print-printer")) toggleList(false);
  });
  document.addEventListener("keydown", onKey, true);
  document.addEventListener("visibilitychange", onReturn);
  window.addEventListener("resize", onResize);
  const stateTimer = setInterval(watchState, STATE_EVERY_MS);
  document.body.append(shade);
  render();
  if (!IS_ANDROID) actions.querySelector(".main").focus();
  searchPrinters();
  make();
}
