// 왼쪽 목차에서 지금 읽는 장을 색으로 표시한다 (2026-12-08)
const links = [...document.querySelectorAll(".toc-side a[href^='#']")];
const byId = new Map(links.map((link) => [decodeURIComponent(link.hash.slice(1)), link]));
const heads = [...document.querySelectorAll("main h2[id], main h3[id]")].filter((h) => byId.has(h.id));

function mark() {
  let current = heads[0];
  for (const head of heads) {
    if (head.getBoundingClientRect().top > 140) break;
    current = head;
  }
  for (const link of links) link.classList.toggle("on", byId.get(current?.id) === link);
}

addEventListener("scroll", mark, { passive: true });
mark();
