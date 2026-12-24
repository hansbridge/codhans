// 웹뷰가 기본 선택을 시작하지 않는 경우에만 문서 글자층에서 범위를 만든다.
export function touchSelection(stage, pages, copy, signal) {
  let timer, start, active, drag;
  const layer = document.createElement("div");
  layer.className = "dv-selection";
  const controls = ["시작 위치", "끝 위치", "복사"].map((label, i) => {
    const node = document.createElement("button");
    node.type = "button";
    node.title = label;
    node.className = i === 2 ? "dv-copy" : "dv-grip";
    if (i === 2) {
      node.textContent = label;
      node.onclick = copy;
    }
    node.onpointerdown = (e) => {
      e.preventDefault();
      e.stopPropagation();
      if (i === 2) return;
      node.setPointerCapture(e.pointerId);
      drag = i;
    };
    node.onpointermove = (e) => {
      if (drag !== i || !active) return;
      const point = nearest(active.root, e.clientX, e.clientY);
      if (!point) return;
      const range = active.range.cloneRange();
      if (i) range.setEnd(point.node, point.offset);
      else range.setStart(point.node, point.offset);
      if (!range.collapsed) display(range);
    };
    node.onlostpointercapture = () => (drag = null);
    layer.append(node);
    return node;
  });
  function position() {
    if (!active) return;
    const rects = [...active.range.getClientRects()].filter((r) => r.width && r.height);
    if (!rects.length) return;
    const first = rects[0],
      last = rects.at(-1);
    const box = stage.getBoundingClientRect();
    const offsets = [
      [first.left, first.top - 8],
      [last.right, last.bottom + 8],
      [
        Math.max(box.left + 32, Math.min(box.right - 32, first.left + 30)),
        first.top - box.top < 55 ? last.bottom + 34 : first.top - 34,
      ],
    ];
    controls.forEach((node, i) => {
      const [x, y] = offsets[i];
      node.style.left = x - box.left + "px";
      node.style.top = y - box.top + "px";
    });
  }
  function display(range) {
    active.range = range;
    active.sel.removeAllRanges();
    active.sel.addRange(range);
    if (!layer.isConnected) stage.parentElement.append(layer);
    position();
  }
  function nearest(root, x, y) {
    const tree = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    const range = new Range();
    let best = Infinity,
      pick;
    while (tree.nextNode()) {
      const node = tree.currentNode;
      if (!node.data.trim() || node.parentElement.closest("defs,style")) continue;
      range.selectNodeContents(node);
      for (const rect of range.getClientRects()) {
        if (rect.width === 0) continue;
        const distance = Math.hypot(
          Math.max(0, rect.left - x, x - rect.right),
          Math.max(0, rect.top - y, y - rect.bottom) * 2,
        );
        if (distance >= best) continue;
        best = distance;
        pick = node;
      }
    }
    if (!pick || best > 38) return;
    let offset = 0;
    best = Infinity;
    for (let i = 0; i < pick.length; i++) {
      range.setStart(pick, i);
      range.setEnd(pick, i + 1);
      const r = range.getBoundingClientRect();
      const dist = Math.hypot(r.x + r.width / 2 - x, r.y + r.height / 2 - y);
      if (dist < best) {
        best = dist;
        offset = i + (x > r.x + r.width / 2 ? 1 : 0);
      }
    }
    return { node: pick, offset };
  }
  function begin(root, x, y) {
    const sel = root.getRootNode().getSelection?.() || window.getSelection();
    if (!sel.isCollapsed) return;
    const point = nearest(root, x, y);
    if (!point) return;
    const { node, offset } = point;
    const range = new Range();
    const at = Math.min(offset, node.length - 1);
    const word = [...node.data.matchAll(/\S+/gu)].find(
      (m) => m.index <= at && m.index + m[0].length > at,
    );
    if (word) {
      range.setStart(node, word.index);
      range.setEnd(node, word.index + word[0].length);
    } else range.selectNodeContents(node);
    active = { root, sel };
    display(range);
  }
  function clear() {
    clearTimeout(timer);
    layer.remove();
    active = null;
  }
  stage.addEventListener("pointerdown", (e) => {
    clear();
    if (e.pointerType !== "touch" || !e.isPrimary) return;
    const page = pages.find((p) => e.composedPath().includes(p.el));
    if (!page) return;
    start = e;
    const root = page.root.querySelector(".textLayer") || page.root;
    timer = setTimeout(() => begin(root, e.clientX, e.clientY), 480);
  });
  stage.addEventListener("pointermove", (e) => {
    if (start && Math.hypot(start.clientX - e.clientX, start.clientY - e.clientY) > 8)
      clearTimeout(timer);
  });
  for (const event of ["pointerup", "pointercancel"])
    stage.addEventListener(event, () => clearTimeout(timer));
  // 길게 누르면 웹뷰의 선택 메뉴도 함께 떠서 겹친다. 이 화면의 것만 쓴다
  stage.addEventListener("contextmenu", (e) => e.pointerType === "touch" && e.preventDefault());
  stage.addEventListener("scroll", position);
  signal.addEventListener("abort", clear, { once: true });
}
