// 코단스 — HTML 보기 페이지 안에서 원문 커서 위치를 테두리로 표시하고, 더블클릭한 태그를 앱에 알린다. 미리보기 서버(preview.rs)와 저장 전 문서(preview.js)가 같은 파일을 페이지에 넣는다 (2026-12-24)
(() => {
  const MAX_BOXES = 300;
  const LABEL_HEIGHT = 18;
  const STYLE = `
    :host { all: initial; position: fixed; inset: 0; z-index: 2147483647; pointer-events: none; }
    div { position: fixed; box-sizing: border-box; border: 2px solid #e0590a; border-radius: 3px;
      background: rgba(224, 89, 10, 0.08); box-shadow: 0 0 0 1px rgba(255, 255, 255, 0.85); }
    span { position: fixed; padding: 0 6px; border-radius: 3px; background: #c74d06; color: #fff;
      font: 600 11px/${LABEL_HEIGHT}px "Malgun Gothic", sans-serif; white-space: nowrap; }
    @media print { :host { display: none; } }`;

  let host = null;
  let targets = [];
  let label = "";
  let queued = 0;

  const plain = (text) => text.replace(/\s+/g, " ").trim();

  function decode(text) {
    const box = document.createElement("textarea");
    box.innerHTML = text;
    return plain(box.value);
  }

  /** 스크립트가 요소를 끼워 넣어 순서가 밀렸을 수 있어, 이름표와 글이 맞는 것 중 가장 가까운 순서를 고른다 */
  function findTag({ tag, nth, id, classes, text }) {
    const wanted = decode(text);
    let best = null;
    let bestScore = Infinity;
    const same = [...document.getElementsByTagName(tag)].filter(
      (node) => (!id || node.id === id) && classes.every((name) => node.classList.contains(name)),
    );
    same.forEach((node, index) => {
      const score = Math.abs(index - nth) + (plain(node.textContent).startsWith(wanted) ? 0 : 1e6);
      if (score < bestScore) [best, bestScore] = [node, score];
    });
    return best ? [best] : [];
  }

  function findRule({ selector }) {
    try {
      return [...document.querySelectorAll(selector)].filter((node) => !node.closest("head"));
    } catch {
      return [];
    }
  }

  const visible = (rect) =>
    rect.bottom > 0 && rect.right > 0 && rect.top < innerHeight && rect.left < innerWidth;

  function draw() {
    queued = 0;
    const root = host.shadowRoot;
    root.querySelectorAll("div, span").forEach((node) => node.remove());
    let labeled = false;
    for (const node of targets.slice(0, MAX_BOXES)) {
      const rect = node.getBoundingClientRect();
      if ((!rect.width && !rect.height) || !visible(rect)) continue;
      const box = document.createElement("div");
      box.style.cssText =
        `left:${rect.left - 2}px;top:${rect.top - 2}px;` +
        `width:${rect.width + 4}px;height:${rect.height + 4}px`;
      root.append(box);
      if (labeled) continue;
      labeled = true;
      const name = document.createElement("span");
      name.textContent = label;
      root.append(name);
      const width = name.offsetWidth;
      const beside = rect.right + 7;
      if (beside + width <= innerWidth && rect.top >= 0) {
        const middle = rect.top + (Math.min(rect.height, 40) - LABEL_HEIGHT) / 2;
        name.style.top = `${Math.min(middle, innerHeight - LABEL_HEIGHT)}px`;
        name.style.left = `${beside}px`;
        continue;
      }
      const above = rect.top - LABEL_HEIGHT - 3;
      name.style.top = `${above >= 0 ? above : Math.min(rect.bottom + 3, innerHeight - LABEL_HEIGHT)}px`;
      // 바로 위 글은 대개 왼쪽에서 시작하므로, 넓은 칸의 이름표는 오른쪽 끝에 둔다
      const left = rect.width > width * 2 ? rect.right + 2 - width : rect.left - 2;
      name.style.left = `${Math.max(0, Math.min(left, innerWidth - width))}px`;
    }
  }

  function redraw() {
    if (host && !queued) queued = requestAnimationFrame(draw);
  }

  const sizes = new ResizeObserver(redraw);

  function mark({ target, follow }) {
    sizes.disconnect();
    targets = target ? (target.kind === "rule" ? findRule(target) : findTag(target)) : [];
    parent.postMessage({ hb: "marked", count: targets.length }, "*");
    if (!targets.length) {
      host?.remove();
      host = null;
      return;
    }
    label = target.kind === "rule" ? `${target.label} · ${targets.length}곳` : target.label;
    if (!host) {
      host = document.createElement("codhans-cursor");
      const style = document.createElement("style");
      style.textContent = STYLE;
      host.attachShadow({ mode: "open" }).append(style);
      document.documentElement.append(host);
    }
    targets.slice(0, MAX_BOXES).forEach((node) => sizes.observe(node));
    if (document.body) sizes.observe(document.body);
    if (follow && !targets.some((node) => visible(node.getBoundingClientRect()))) {
      targets[0].scrollIntoView({ block: "center", inline: "nearest" });
    }
    redraw();
  }

  /** 스크립트가 만든 요소는 원문에 없으므로, 바깥 태그까지 차례로 알려 앱이 원문에 있는 것을 고르게 한다 */
  function pathOf(node) {
    const path = [];
    for (let item = node; item && item !== document.documentElement; item = item.parentElement) {
      const all = [...document.getElementsByTagName(item.tagName)];
      const names = (one) => `${one.id} ${[...one.classList].sort().join(" ")}`;
      path.push({
        tag: item.tagName.toLowerCase(),
        nth: all.indexOf(item),
        rank: all.filter((one) => names(one) === names(item)).indexOf(item),
        id: item.id,
        classes: [...item.classList],
        text: plain(item.textContent).slice(0, 200),
      });
    }
    return path;
  }

  addEventListener("message", (event) => {
    if (event.source === parent && event.data?.hb === "mark") mark(event.data);
  });
  addEventListener("dblclick", (event) => {
    if (event.defaultPrevented || !(event.target instanceof Element)) return;
    if (event.target.closest("input, textarea, select, [contenteditable]")) return;
    parent.postMessage({ hb: "pick", path: pathOf(event.target) }, "*");
  });
  // Ctrl+휠과 Ctrl+[+ − 0]은 앱의 배율 조절로 넘긴다. 기본 브라우저로 연 페이지는 브라우저가 처리한다
  if (parent !== window) {
    addEventListener(
      "wheel",
      (event) => {
        if (!event.ctrlKey || event.defaultPrevented) return;
        event.preventDefault();
        parent.postMessage({ hb: "wheel", deltaY: event.deltaY }, "*");
      },
      { passive: false },
    );
    addEventListener("keydown", (event) => {
      const step = { "=": 1, "+": 1, "-": -1, 0: 0 }[event.key];
      if (!event.ctrlKey || event.altKey || event.defaultPrevented || step === undefined) return;
      event.preventDefault();
      parent.postMessage({ hb: "zoom", step }, "*");
    });
  }
  addEventListener("scroll", redraw, { capture: true, passive: true });
  addEventListener("resize", redraw);

  const ready = () => parent.postMessage({ hb: "ready" }, "*");
  if (document.readyState === "loading") addEventListener("DOMContentLoaded", ready);
  else ready();
})();
