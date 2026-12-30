// 코단스 — 세션 목록: 응답 대기·작업 중·최근·지난 세션. 바뀐 줄만 갱신해 스크롤과 끌던 줄이 그대로 남는다 (2026-12-30)
import * as chat from "./agentchat.js";
import { when } from "./agentdata.js";
import { openMyGuide, openOddities } from "./agentodd.js";
import { openRemoteDialog } from "./agentremoteui.js";
import {
  alsoOpenIn,
  hiddenRows,
  matches,
  placeName,
  rows,
  setHidden,
  sideLinkOf,
  stateOf,
} from "./sessionrows.js";
import { el, icon, iconButton, syncChildren } from "./ui.js";

const RECENT_DAYS = 7;
const PAGE = 40;
const DAY_MS = 86_400_000;

const termsOf = (query) => query.toLowerCase().split(/\s+/).filter(Boolean);

/**
 * on: { select(key), newChat(anchor), showRemote(), dragRow(event, key), menu(key, x, y), changed() }
 * marks(key): 이 세션이 지금 보이는 자리 — "on" 고른 대화, "seen" 나란히 열린 대화
 */
export function createSessionList(on, marks) {
  let older = PAGE;
  let showHidden = false;
  let query = "";
  const unfolded = new Set();
  /** 줄·묶음을 다시 쓰기 위한 보관: 이름 → { key, node } */
  const kept = new Map();

  const head = el("div.ss-new", {}, [
    el(
      "button.btn.primary",
      { type: "button", onclick: ({ currentTarget }) => on.newChat(currentTarget) },
      [icon("plus"), "새 대화"],
    ),
    el("span.cv-spacer"),
    iconButton("phone", "원격 제어 — 이 PC의 대화를 휴대폰·다른 PC에서 열기", () =>
      openRemoteDialog(),
    ),
    iconButton("monitor", "다른 PC 원격 제어", () => on.showRemote()),
    iconButton("book", "에이전트 지침 — 코단스에서 여는 대화에 적용되는 지침·스킬", () =>
      openMyGuide(),
    ),
    iconButton("alert", "문제 기록 — 문제로 표시한 응답과 자동 감지된 신호", () => openOddities()),
  ]);
  const node = el("div.ss-list", {}, head);

  /** 내용이 그대로면 앞서 만든 것을 돌려준다 */
  function keep(name, signature, make) {
    const old = kept.get(name);
    if (old?.signature === signature) return old.node;
    const made = make();
    kept.set(name, { signature, node: made });
    return made;
  }

  function badgeOf(row, kind) {
    const { open } = row;
    if (open?.cards.length)
      return ["ss-badge", open.cards[0].kind === "question" ? "질문" : "허용"];
    if (open?.login) return ["ss-badge", "로그인"];
    if (kind === "working") return ["ss-busy", "작업 중"];
    if (open?.unread) return ["ss-badge.soft", row.link === "side" ? "완료" : "새 응답"];
    return null;
  }

  function button(row, prefix = "") {
    const badge = badgeOf(row, stateOf(row));
    const held = alsoOpenIn(row.key);
    const notes = [...placeName(row), row.last ? when(new Date(row.last).toISOString()) : ""];
    const meta = notes.filter(Boolean).join(" · ");
    const mark = marks(row.key);
    const signature = [row.title, badge, held, meta, mark, row.link].join("|");
    return keep(`${prefix}${row.key}`, signature, () =>
      el(
        `button.ss-row${mark ? `.${mark}` : ""}`,
        {
          type: "button",
          onclick: () => on.select(row.key),
          onpointerdown: (event) => on.dragRow(event, row.key),
          oncontextmenu: (event) => {
            event.preventDefault();
            on.menu(row.key, event.clientX, event.clientY);
          },
        },
        [
          el("span.ss-title", {}, [row.title, badge ? el(`span.${badge[0]}`, {}, badge[1]) : null]),
          el("span.ss-meta", {}, [
            meta,
            held ? el("span.ss-held", {}, ` · ${held}에도 열림`) : null,
            row.link === "guess"
              ? el(
                  "span.ss-guess",
                  { title: "폴더·시각·첫 요청으로 맞춰 찾은 연결" },
                  " · 추정 연결",
                )
              : null,
          ]),
        ],
      ),
    );
  }

  /** 한 세션과 그 아래 접힌 세션들. 사이드세션은 늘 펼쳐 두고, 에이전트가 맡긴 작업은 접어 둔다 */
  function item(row, byParent) {
    const children = byParent.get(row.key) || [];
    const sides = children.filter(({ link }) => link === "side");
    const others = children.filter(({ link }) => link !== "side");
    const isOpen = unfolded.has(row.key);
    const box = keep(`item:${row.key}`, "", () => el("div.ss-item"));
    const parts = [button(row)];
    if (sides.length) parts.push(group(`sides:${row.key}`, sides, byParent));
    if (others.length) {
      parts.push(
        keep(`kids:${row.key}`, `${isOpen}|${others.length}`, () =>
          el(
            "button.ss-kids",
            {
              type: "button",
              onclick: () => {
                isOpen ? unfolded.delete(row.key) : unfolded.add(row.key);
                update();
              },
            },
            [icon(isOpen ? "chevronDown" : "chevronRight"), `서브에이전트 ${others.length}`],
          ),
        ),
      );
      if (isOpen) parts.push(group(`children:${row.key}`, others, byParent));
    }
    syncChildren(box, parts);
    return box;
  }

  function group(name, list, byParent) {
    const box = keep(name, "", () => el("div.ss-children"));
    syncChildren(
      box,
      list.map((row) => item(row, byParent)),
    );
    return box;
  }

  function section(title, list, byParent, extra = null) {
    if (!list.length) return null;
    const box = keep(`section:${title}`, "", () => el("section.ss-group"));
    const heading = keep(`heading:${title}`, String(list.length), () =>
      el("h4", {}, [title, el("span", {}, String(list.length))]),
    );
    syncChildren(box, [heading, ...list.map((row) => item(row, byParent)), extra].filter(Boolean));
    return box;
  }

  /** 숨긴 세션: 목록 맨 아래에 접어 두고, 펼치면 하나씩 다시 보이게 한다 */
  function hiddenSection(terms) {
    const gone = hiddenRows()
      .filter((row) => matches(row, terms))
      .sort((a, b) => b.last - a.last);
    if (!gone.length) return null;
    const signature = `${showHidden}|${gone.map(({ key, title }) => `${key}${title}`).join()}`;
    return keep("hidden", signature, () =>
      el("section.ss-group.ss-hidden", {}, [
        el(
          "button.ss-kids.ss-hidden-toggle",
          {
            type: "button",
            onclick: () => {
              showHidden = !showHidden;
              update();
            },
          },
          [icon(showHidden ? "chevronDown" : "chevronRight"), `숨긴 세션 ${gone.length}`],
        ),
        ...(showHidden ? gone.map(hiddenRow) : []),
      ]),
    );
  }

  const hiddenRow = (row) =>
    el("div.ss-hidden-row", {}, [
      el("span.ss-title", {}, row.title),
      el("span.ss-meta", {}, placeName(row).filter(Boolean).join(" · ")),
      el(
        "button.btn.small",
        {
          type: "button",
          onclick: () => {
            setHidden(row.key, false);
            on.changed();
          },
        },
        "다시 보이기",
      ),
    ]);

  function update(next = query) {
    if (next !== query) older = PAGE;
    query = next;
    const terms = termsOf(query);
    const all = rows().sort((a, b) => b.last - a.last);
    const keys = new Set(all.map(({ key }) => key));
    const byParent = new Map();
    const top = [];
    for (const row of all) {
      // 찾을 때는 자식도 바로 보이게 펼쳐 둔다
      if (row.parent && row.parent !== row.key && keys.has(row.parent) && !terms.length) {
        if (!byParent.has(row.parent)) byParent.set(row.parent, []);
        byParent.get(row.parent).push(row);
      } else if (matches(row, terms)) {
        top.push(row);
      }
    }
    // 아래 세션이 사용자를 기다리면 위 세션을 응답 대기로 올린다
    const kindsOf = (row) => [stateOf(row), ...(byParent.get(row.key) || []).flatMap(kindsOf)];
    const groups = { mine: [], working: [], recent: [], old: [] };
    const recentFrom = Date.now() - RECENT_DAYS * DAY_MS;
    for (const row of top) {
      const kinds = kindsOf(row);
      if (kinds.includes("mine")) groups.mine.push(row);
      else if (kinds.includes("working")) groups.working.push(row);
      else groups[row.last >= recentFrom ? "recent" : "old"].push(row);
    }
    const rest = groups.old.length - older;
    const more =
      rest > 0
        ? keep("more", String(rest), () =>
            el(
              "button.ad-show-more",
              {
                type: "button",
                onclick: () => {
                  older += PAGE * 2;
                  update();
                },
              },
              `${rest}개 더 보기`,
            ),
          )
        : null;
    const empty = terms.length ? "맞는 세션이 없어요" : "아직 세션이 없어요";
    syncChildren(
      node,
      [
        head,
        section("응답 대기", groups.mine, byParent),
        section("작업 중", groups.working, byParent),
        section(`최근 ${RECENT_DAYS}일`, groups.recent, byParent),
        section("지난 세션", groups.old.slice(0, older), byParent, more),
        top.length ? null : keep("empty", empty, () => el("p.ad-empty", {}, empty)),
        hiddenSection(terms),
      ].filter(Boolean),
    );
  }

  return { node, update };
}

/** 목록에 보이는 것이 바뀌었는지 견줄 값. 답변 글자가 늘어난 것만으로는 달라지지 않는다 */
export const listMark = (open) =>
  [
    chat.needsMe(open),
    open.status,
    open.unread,
    open.title,
    open.cards.length,
    open.cards[0]?.kind,
    Boolean(open.login),
    sideLinkOf(open.key)?.parent,
    Math.floor((open.activeAt || 0) / 60_000),
  ].join("|");
