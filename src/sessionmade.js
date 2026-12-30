// 코단스 — 세션 화면 오른쪽 「이 세션이 만든 것」: 형식·기간으로 거르고, 왜 만들었는지 펼쳐 보고, 누르면 연다 (2026-12-30)
import * as chat from "./agentchat.js";
import {
  DAY_RANGES,
  DOC_SORTS,
  docsOfSession,
  formatCounts,
  formatOf,
  sortDocs,
  state,
  summaryBlock,
  when,
  withinDays,
} from "./agentdata.js";
import { isImage, showImages, thumb } from "./agentimages.js";
import { actionName } from "./agentnames.js";
import { setSetting, settings } from "./store.js";
import { el, iconButton } from "./ui.js";

const MADE_DAYS = { all: DAY_RANGES.all, today: DAY_RANGES.today, week: DAY_RANGES.week };
const MADE_PAGE = 60;
/** 펼쳐 둔 문서(경로)와 고른 형식 — 세션을 오가도 남는다 */
const madeOpen = new Set();
let madeFormat = "";

const actionNames = (events) =>
  [...new Set(events.map((event) => actionName(event.action)))].join(" · ");

/** 색인에 아직 안 올라온, 지금 대화에서 만든 파일을 앞에 붙인다.
 *  그 바로 앞에 내가 한 말을 만든 까닭으로 둔다 */
function madeNow(key, indexed) {
  const known = new Set(indexed.map(({ doc }) => doc.path.toLowerCase()));
  const open = chat.chatOf(key);
  const fresh = new Map();
  let said = "";
  for (const item of open?.items || []) {
    if (item.role === "me") said = item.text || said;
    for (const path of item.files || []) {
      const lower = path.toLowerCase();
      if (item.role !== "step" || known.has(lower) || fresh.has(lower)) continue;
      const name = path.split(/[\\/]/).pop();
      fresh.set(lower, {
        doc: { path, name, exists: true },
        events: [{ action: "고침", time: item.time || "", reason: said }],
        last: item.time || "",
      });
    }
  }
  return [...fresh.values()].reverse();
}

/** 펼친 줄: 이 파일을 만지게 한 요청·작업 메모·한 일을 최근 차례부터 */
function madeContext(entry, redraw) {
  const turns = new Map();
  for (const event of sortDocs(entry.events, "new", (item) => ({ time: item.time }))) {
    const id = event.turn || event.time;
    if (!turns.has(id)) turns.set(id, []);
    turns.get(id).push(event);
  }
  const line = (label, text) => el("p", {}, [el("b", {}, label), text]);
  const blocks = [...turns.values()].slice(0, 4).map((events) => {
    const turn = state.data?.turns[events[0].turn] || {};
    const reason = turn.reason || events[0].reason;
    const notes = [...new Set(events.map((event) => event.note).filter(Boolean))];
    const recap = turn.recap && !notes.includes(turn.recap) ? turn.recap : "";
    return el("div.cv-ctx-turn", {}, [
      el(
        "span.cv-ctx-when",
        {},
        `${when(events[0].time) || "방금"} · ${actionNames([...events].reverse())}`,
      ),
      reason ? line("요청", reason) : null,
      ...notes.map((note) => line("작업 메모", note)),
      recap ? line("작업 내역", recap) : null,
      reason || notes.length || recap ? null : el("p.empty", {}, "남은 기록이 없어요"),
    ]);
  });
  return el("div.cv-ctx", {}, [
    ...blocks,
    turns.size > 4 ? el("p.cv-ctx-more", {}, `앞선 ${turns.size - 4}번은 문서 탭에서`) : null,
    summaryBlock(entry.doc, entry.events, entry.last, redraw),
  ]);
}

function madeFilters(all, redraw) {
  const formats = formatCounts(all.map(({ doc }) => doc));
  const days = settings.madeDays || "all";
  const pickDays = (value) => {
    setSetting("madeDays", value);
    redraw();
  };
  const chip = (value, label, count) =>
    el(
      `button${madeFormat === value ? ".on" : ""}`,
      {
        type: "button",
        onclick: () => {
          madeFormat = value;
          redraw();
        },
      },
      [label, count ? el("i", {}, String(count)) : null],
    );
  return el("div.cv-made-filters", {}, [
    formats.length > 1
      ? el("div.cv-made-formats", {}, [
          chip("", "전체"),
          ...formats.map(([format, count]) => chip(format, format, count)),
        ])
      : null,
    el("div.cv-made-order", {}, [
      el(
        "div.ad-seg",
        { role: "group" },
        Object.entries(MADE_DAYS).map(([value, label]) =>
          el(
            `button${value === days ? ".on" : ""}`,
            { type: "button", onclick: () => pickDays(value) },
            label,
          ),
        ),
      ),
      el(
        "select.cv-made-sort",
        {
          title: "정렬",
          onchange: (event) => {
            setSetting("madeSort", event.target.value);
            redraw();
          },
        },
        Object.entries(DOC_SORTS).map(([value, label]) =>
          el("option", { value, selected: value === (settings.madeSort || "new") }, label),
        ),
      ),
    ]),
  ]);
}

/** images: 지금 칸에 보이는 그림들 — 크게 보기에서 앞뒤로 넘긴다 */
function madeRow(entry, open, redraw, images) {
  const { doc, events, last } = entry;
  const isOpen = madeOpen.has(doc.path);
  const picture = isImage(doc);
  const show = () =>
    picture && doc.exists ? showImages(images, images.indexOf(entry)) : open(doc);
  const toggle = () => {
    isOpen ? madeOpen.delete(doc.path) : madeOpen.add(doc.path);
    redraw();
  };
  return el(`div.cv-made-row${doc.exists ? "" : ".gone"}${isOpen ? ".open" : ""}`, {}, [
    el(
      "button.cv-made-open",
      { type: "button", title: picture ? "크게 보기" : `열기 — ${doc.path}`, onclick: show },
      [
        picture ? thumb(doc) : null,
        el("span.cv-made-text", {}, [
          el("strong", {}, doc.name),
          el(
            "span",
            {},
            [
              actionNames(events),
              last ? ` · ${when(last)}` : " · 방금",
              doc.exists ? "" : " · 삭제됨",
            ].join(""),
          ),
        ]),
      ],
    ),
    iconButton(
      isOpen ? "chevronDown" : "chevronRight",
      isOpen ? "접기" : "왜 만들었는지 보기",
      toggle,
    ),
    isOpen ? madeContext(entry, redraw) : null,
  ]);
}

/** open(doc): 문서 열기, showAll(key): 문서 탭에서 이 세션 것만 보기 */
export function createMade({ open, showAll }) {
  let key = "";
  let signature = "";
  const count = el("span");
  const body = el("div.cv-made-body");
  const node = el("aside.cv-made", {}, [el("h4", {}, ["이 세션이 만든 것", count]), body]);

  function paint() {
    const indexed = key ? docsOfSession(key) : [];
    const all = key ? [...madeNow(key, indexed), ...indexed] : [];
    if (!all.some(({ doc }) => formatOf(doc) === madeFormat)) madeFormat = "";
    const days = settings.madeDays || "all";
    const shown = sortDocs(
      all.filter(
        ({ doc, last }) => (!madeFormat || formatOf(doc) === madeFormat) && withinDays(last, days),
      ),
      settings.madeSort || "new",
      ({ doc, last }) => ({ name: doc.name, time: last }),
    );
    const images = shown.filter(({ doc }) => isImage(doc));
    count.textContent =
      shown.length === all.length ? all.length : `${shown.length} / ${all.length}`;
    body.replaceChildren(
      ...[
        all.length ? madeFilters(all, paint) : null,
        shown.length
          ? el(
              "div.cv-made-list",
              {},
              shown.slice(0, MADE_PAGE).map((entry) => madeRow(entry, open, paint, images)),
            )
          : el(
              "p.cv-made-empty",
              {},
              all.length ? "고른 조건에 맞는 문서가 없어요" : "아직 만든 문서가 없어요",
            ),
        shown.length > MADE_PAGE
          ? el(
              "button.ad-show-more",
              { type: "button", onclick: () => showAll(key) },
              `전부 보기 (${shown.length})`,
            )
          : null,
      ].filter(Boolean),
    );
  }

  /** 세션이 바뀌었거나 새 파일이 생겼을 때만 다시 그린다. 훑어보던 자리는 그대로 둔다 */
  function update(next) {
    const files = (chat.chatOf(next)?.items || []).filter(({ role }) => role === "step");
    const total = files.reduce((sum, { files: paths }) => sum + (paths?.length || 0), 0);
    const mark = `${next}|${total}|${state.data?.scanned_at}`;
    if (mark === signature) return;
    signature = mark;
    const top = next === key ? node.scrollTop : 0;
    key = next;
    paint();
    node.scrollTop = top;
  }

  return { node, update };
}
