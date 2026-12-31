// 한스에디터 C — 작업실 창 코드가 편집기 창 전용 모듈을 불러오면 빌드를 멈추는 검사 (2026-12-09)
// 검사 기준: src/workroom.js에서 정적 import(./…)를 따라간 모듈 가운데 편집기 창에만 있는 요소(#tabs 등)를 불러올 때 바로 찾는
// 모듈(docs.js·main.js·tabs·sidebar·toolbar)이 있으면, 이어지는 길과 함께 실패한다. 동적 import()는 따라가지 않는다.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const SRC = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "src");
const EDITOR_ONLY = new Set(["docs.js", "main.js", "sidebar.js", "toolbar.js", "titlebar.js"]);

const from = new Map([["workroom.js", null]]);
const queue = ["workroom.js"];
while (queue.length) {
  const file = queue.shift();
  const full = path.join(SRC, file);
  if (!fs.existsSync(full)) continue;
  const text = fs.readFileSync(full, "utf8");
  for (const match of text.matchAll(/^import[^"'()]*["'](\.\/[^"']+)["']/gm)) {
    const next = path.posix.normalize(match[1].slice(2));
    if (from.has(next)) continue;
    from.set(next, file);
    queue.push(next);
  }
}

const bad = [...from.keys()].filter((file) => EDITOR_ONLY.has(file));
if (bad.length) {
  for (const file of bad) {
    const chain = [];
    for (let step = file; step; step = from.get(step)) chain.unshift(step);
    console.error(`작업실 창이 편집기 전용 코드를 불러와요: ${chain.join(" → ")}`);
  }
  console.error("작업실 창에는 이 모듈이 찾는 요소가 없어 빈 화면이 됩니다. 누를 때 import()로 싣거나 가벼운 파일로 나눠야 합니다.");
  process.exit(1);
}
console.log(`작업실 검사 통과 — 모듈 ${from.size}개`);
