// 코단스 — PDF 쪽 이동: 이전·번호·다음과 쪽 목록(쪽 그림, 목차). 열람·편집·전체보기가 함께 쓴다 (2026-12-25)
import { isPhone } from "./platform.js";
import { setSetting, settings } from "./store.js";
import { el, iconButton } from "./ui.js";

/** 문서 칸이 이보다 좁으면 목록을 문서 옆이 아니라 위에 겹친다 */
const SIDE_BY_SIDE = 560;
/** 이보다 좁으면 폭 맞춤·회전·두 쪽 단추를 접어 쪽 이동 자리를 남긴다 */
const TIGHT = 460;
/** 화면 밖 이만큼까지 쪽 그림을 미리 그린다. 더 멀어지면 버린다 */
const NEAR_PX = 500;
const ARROW_PX = 60;
/** 이만큼만 넘친 것은 넘치지 않은 것으로 친다 */
const SLIGHT_PX = 8;
/** 화면 단위로 넘길 때 앞 화면과 겹쳐 보이는 몫 */
const OVERLAP = 0.1;

const idle = () =>
  new Promise((done) =>
    window.requestIdleCallback ? requestIdleCallback(done, { timeout: 250 }) : setTimeout(done, 30),
  );

/**
 * stage는 문서 칸. pages는 쪽을 보여 주는 화면이 내놓는 묶음(쪽 번호는 1부터).
 * { scroller, count, current, step(방향), goTo(쪽), size(쪽) → { width, height }, stamp(쪽), paint(쪽, 폭 px) → canvas }
 */
export function createPageNav(stage, pages) {
  const pagers = new Set();
  const toggles = new Set();
  const waiting = new Set();
  let cards = [];
  let open = false;
  let working = false;
  let closed = false;

  /** 휴대폰 아래 메뉴의 「목차」가 상태를 다시 읽게 한다 */
  const tell = () => document.dispatchEvent(new CustomEvent("outline-changed"));
  const focusDoc = () => pages.scroller.focus({ preventScroll: true });

  /* ── 쪽 번호 칸 ── */

  function makeNumber() {
    const field = el("input.pager-field", {
      type: "text",
      inputMode: "numeric",
      enterKeyHint: "go",
      title: "쪽 번호 입력 (Ctrl+Alt+G)",
      "aria-label": "쪽 번호",
      autocomplete: "off",
      spellcheck: false,
    });
    const total = el("span");
    const show = () => {
      if (document.activeElement !== field) field.value = pages.current;
      field.style.setProperty("--digits", Math.max(2, String(pages.count).length));
      total.textContent = `/ ${pages.count}`;
    };
    field.addEventListener("focus", () => field.select());
    field.addEventListener("input", () => (field.value = field.value.replace(/\D/g, "")));
    // 숫자를 치고 다른 곳을 눌러도 그 쪽으로 간다
    field.addEventListener("change", () => {
      const wanted = Number(field.value);
      if (wanted) pages.goTo(Math.min(pages.count, wanted));
    });
    field.addEventListener("blur", () => (field.value = pages.current));
    field.addEventListener("keydown", (event) => {
      if (event.key !== "Enter" && event.key !== "Escape") return;
      event.preventDefault();
      event.stopPropagation();
      if (event.key === "Escape") field.value = pages.current;
      field.blur();
      focusDoc();
    });
    return { node: el("label.pager-number", {}, [field, total]), field, show };
  }

  /** 이전·번호·다음 한 벌. 다 쓰면 drop()을 부른다 */
  function makePager() {
    const number = makeNumber();
    const previous = iconButton("chevronLeft", "이전 쪽 (←)", () => pages.step(-1));
    const next = iconButton("chevronRight", "다음 쪽 (→)", () => pages.step(1));
    const pager = {
      node: el("span.pager", { role: "group", "aria-label": "쪽 이동" }, [
        previous,
        number.node,
        next,
      ]),
      field: number.field,
      show() {
        number.show();
        const { activeElement } = document;
        previous.disabled = pages.current <= 1;
        next.disabled = pages.current >= pages.count;
        // 꺼진 단추에 초점이 남으면 브라우저가 키를 삼킨다
        if (activeElement?.disabled && pager.node.contains(activeElement)) focusDoc();
      },
      drop: () => pagers.delete(pager),
    };
    pagers.add(pager);
    if (pages.count) pager.show();
    return pager;
  }

  /* ── 쪽 그림: 보이는 것만 그리고, 멀어지면 버린다 ── */

  const grid = el("div.page-grid");
  const watcher = new IntersectionObserver(
    (entries) => {
      for (const { target, isIntersecting } of entries) {
        const { card } = target;
        if (isIntersecting) waiting.add(card);
        else drop(card);
      }
      work();
    },
    { root: grid, rootMargin: `${NEAR_PX}px 0px` },
  );

  function drop(card) {
    waiting.delete(card);
    card.paper.replaceChildren();
    card.drawn = null;
  }

  async function work() {
    if (working) return;
    working = true;
    while (waiting.size && open && !closed) {
      await idle();
      const middle = grid.scrollTop + grid.clientHeight / 2;
      const away = ({ node }) => Math.abs(node.offsetTop + node.offsetHeight / 2 - middle);
      const [card] = [...waiting].sort((a, b) => away(a) - away(b));
      if (!card) break;
      waiting.delete(card);
      await paint(card).catch(() => {});
    }
    working = false;
  }

  async function paint(card) {
    const stamp = pages.stamp(card.number);
    const width = card.paper.clientWidth;
    if (!width || card.drawn === stamp) return;
    card.drawn = stamp;
    const canvas = await pages.paint(card.number, Math.round(width * (devicePixelRatio || 1)));
    if (canvas && card.drawn === stamp) card.paper.replaceChildren(canvas);
  }

  function makeCard(number) {
    const paper = el("span.page-paper");
    const node = el("button.page-card", { type: "button", title: `${number}쪽` }, [
      paper,
      el("span.page-no", {}, number),
    ]);
    const card = { number, node, paper, drawn: null };
    node.card = card;
    node.addEventListener("click", () => {
      pages.goTo(number);
      if (isPhone()) toggle(false);
    });
    watcher.observe(node);
    return card;
  }

  /** 쪽 수·순서·내용이 바뀌었을 때. 목록이 닫혀 있으면 열 때 그린다 */
  function refresh() {
    update();
    if (!open || !pages.count) return;
    while (cards.length > pages.count) {
      const { node } = cards.pop();
      watcher.unobserve(node);
      node.remove();
    }
    const added = [];
    while (cards.length < pages.count) {
      cards.push(makeCard(cards.length + 1));
      added.push(cards.at(-1).node);
    }
    grid.append(...added);
    for (const card of cards) {
      const { width, height } = pages.size(card.number);
      card.paper.style.setProperty("--ratio", width / height);
      if (card.drawn && card.drawn !== pages.stamp(card.number)) waiting.add(card);
    }
    follow();
    work();
  }

  /** 보고 있는 쪽을 표시하고 목록 안에서 보이게 한다 */
  function follow() {
    for (const { node, number } of cards) {
      const on = number === pages.current;
      node.classList.toggle("on", on);
      if (on) node.setAttribute("aria-current", "page");
      else node.removeAttribute("aria-current");
    }
    const now = cards[pages.current - 1]?.node;
    if (!now || grid.hidden) return;
    const above = now.offsetTop - grid.scrollTop;
    const below = above + now.offsetHeight - grid.clientHeight;
    if (above < 8) grid.scrollTop += above - 8;
    else if (below > -8) grid.scrollTop += below + 8;
  }

  /** 보고 있는 쪽이 바뀌었을 때 */
  function update() {
    if (!pages.count) return;
    for (const pager of pagers) pager.show();
    sheetNumber.show();
    if (open) follow();
  }

  /* ── 목록 칸: PC는 문서 왼쪽, 휴대폰은 아래에서 올라오는 판 ── */

  const rows = el("div.page-outline", { hidden: true });
  const pagesTab = el("button", { type: "button", onclick: () => pick("pages") }, "쪽");
  const outlineTab = el(
    "button",
    { type: "button", disabled: true, title: "목차가 없는 PDF", onclick: () => pick("outline") },
    "목차",
  );
  const sheetNumber = makeNumber();
  const list = el("nav.page-list", { hidden: true, "aria-label": "쪽 목록" }, [
    el("div.page-tabs", {}, [
      pagesTab,
      outlineTab,
      el("span.spacer"),
      sheetNumber.node,
      iconButton("close", "쪽 목록 닫기", () => toggle(false)),
    ]),
    grid,
    rows,
  ]);
  // 휴대폰에서 판 뒤를 가리는 막. 누르거나 「뒤로 가기」(Escape로 온다)로 닫는다
  const shade = el("div.page-shade", { hidden: true, onclick: () => toggle(false) });
  shade.addEventListener("keydown", ({ key }) => key === "Escape" && toggle(false));
  sheetNumber.field.addEventListener("change", () => isPhone() && toggle(false));

  function showTab() {
    const onOutline = settings.pageListTab === "outline" && rows.childElementCount > 0;
    grid.hidden = onOutline;
    rows.hidden = !onOutline;
    pagesTab.classList.toggle("on", !onOutline);
    outlineTab.classList.toggle("on", onOutline);
  }

  function pick(tab) {
    setSetting("pageListTab", tab);
    showTab();
    refresh();
  }

  /** items는 { title, depth, go }의 목록. go가 없으면 갈 쪽이 없는 줄이다 */
  function setOutline(items) {
    if (!items.length) return;
    rows.replaceChildren(
      ...items.map(({ title, depth, go }) => {
        const row = el("button", { type: "button", title, disabled: !go }, title);
        row.style.paddingLeft = `${26 + depth * 14}px`;
        row.addEventListener("click", () => {
          go();
          if (isPhone()) toggle(false);
        });
        return row;
      }),
    );
    outlineTab.disabled = false;
    outlineTab.title = "";
    showTab();
  }

  function makeToggle() {
    const button = iconButton("outline", "쪽 목록", () => toggle());
    button.classList.toggle("on", open);
    toggles.add(button);
    return button;
  }

  function place() {
    const { clientWidth } = stage;
    if (!clientWidth) return;
    stage.classList.toggle("with-pages", open && !isPhone() && clientWidth >= SIDE_BY_SIDE);
    stage.classList.toggle("tight", clientWidth < TIGHT);
  }

  function setOpen(on) {
    open = on;
    list.hidden = !on;
    shade.hidden = !on || !isPhone();
    for (const button of toggles) button.classList.toggle("on", on);
    place();
    if (on) {
      showTab();
      refresh();
    } else {
      waiting.clear();
    }
    tell();
  }

  /** 여닫기. PC에서는 마지막 상태를 기억해 다른 PDF에도 잇는다 */
  function toggle(on = !open) {
    if (on === open) return;
    setOpen(on);
    if (isPhone()) return;
    setSetting("pageList", on);
    document.dispatchEvent(new CustomEvent("page-list-toggled", { detail: stage }));
  }

  /** 화면에 없는 문서와, 같은 문서의 열람·편집 화면만 따라 바꾼다. 나란히 연 문서는 그대로 둔다 */
  function followOther({ detail }) {
    if (detail === stage || isPhone() || stage.clientWidth) return;
    if (settings.pageList !== open) setOpen(settings.pageList);
  }
  document.addEventListener("page-list-toggled", followOther);

  /** 휴대폰에서 판을 둔 채 아래 메뉴의 다른 것을 누르면 접는다. 「목차」는 스스로 여닫는다 */
  function leaveSheet({ target }) {
    if (!open || !isPhone()) return;
    const item = target.closest?.(".phone-nav button");
    if (item && item.dataset.nav !== "outline") toggle(false);
  }
  document.addEventListener("pointerdown", leaveSheet, true);

  let phone = isPhone();
  let late = false;
  const resized = new ResizeObserver(() => {
    if (!stage.clientWidth) return;
    if (late) start();
    // 폴더블을 펴거나 접으면 판과 옆 칸이 서로 바뀐다
    if (phone !== isPhone()) {
      phone = isPhone();
      setOpen(!phone && settings.pageList);
    } else place();
  });
  resized.observe(stage);

  /** 문서를 펼치기 바로 전에 부른다. 폭을 맞추기 전에 목록 자리를 잡아 둔다 */
  function start() {
    late = !stage.clientWidth;
    place();
    if (settings.pageList && !isPhone() && stage.clientWidth >= SIDE_BY_SIDE) setOpen(true);
    else tell();
  }

  /* ── 키보드 ── */

  /** 처리한 키면 true. 글을 치는 칸에서는 부르지 않는다 */
  function keys(combo, { target }) {
    const { scroller } = pages;
    const inside = scroller.contains(target);
    const { scrollLeft, scrollWidth, clientWidth } = scroller;
    const scroll = (x, y) => {
      // 문서에 초점이 있으면 브라우저가 부드럽게 옮긴다
      if (inside) return false;
      scroller.scrollBy(x, y);
      return true;
    };
    const step = (direction) => {
      pages.step(direction);
      return true;
    };
    // 여러 쪽이 함께 보이는 배율에서도 쪽 번호가 처음·끝이 되게 쪽을 먼저 고른다
    const leap = (number, top) => {
      pages.goTo(number);
      scroller.scrollTop = top;
      return true;
    };
    const page = scroller.clientHeight * (1 - OVERLAP);
    const inList = list.contains(target);
    const actions = {
      // 확대해 옆으로 넘칠 때는 먼저 옆으로 옮기고, 끝에 닿으면 쪽을 넘긴다
      arrowleft: () => (scrollLeft > SLIGHT_PX ? scroll(-ARROW_PX, 0) : step(-1)),
      arrowright: () =>
        scrollLeft + clientWidth < scrollWidth - SLIGHT_PX ? scroll(ARROW_PX, 0) : step(1),
      arrowup: () => (inList ? step(-1) : scroll(0, -ARROW_PX)),
      arrowdown: () => (inList ? step(1) : scroll(0, ARROW_PX)),
      pageup: () => scroll(0, -page),
      pagedown: () => scroll(0, page),
      home: () => leap(1, 0),
      end: () => leap(pages.count, scroller.scrollHeight),
    };
    return actions[combo]?.() ?? false;
  }

  function close() {
    closed = true;
    watcher.disconnect();
    resized.disconnect();
    document.removeEventListener("page-list-toggled", followOther);
    document.removeEventListener("pointerdown", leaveSheet, true);
  }

  return {
    parts: [shade, list],
    makePager,
    makeToggle,
    dropToggle: (button) => toggles.delete(button),
    setOutline,
    start,
    toggle,
    update,
    refresh,
    keys,
    close,
    get open() {
      return open;
    },
  };
}
