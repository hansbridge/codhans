// 코단스 — 마크다운 원문의 커서가 가리키는 문단·표의 칸·단어를 보기 화면에서 찾기 (2026-12-24)

const UNITS = "h1, h2, h3, h4, h5, h6, p, li, tr, pre, code[data-line], hr, .mermaid";
const WORD = /[^\s*_~`[\]()|<>#"'“”‘’「」\\]+/gu;

const wordsIn = (text) => [...text.matchAll(WORD)].map((match) => [match[0], match.index]);

/** 커서에 닿은 단어. 커서 바로 뒤의 단어를 앞의 단어보다 먼저 본다 */
function wordAt(text, column) {
  const near = wordsIn(text).filter(
    ([word, index]) => index <= column && column <= index + word.length,
  );
  return near.find(([, index]) => index === column) || near[0] || null;
}

/** 표 한 줄에서 커서가 든 칸과 그 칸의 범위. 칸 안의 \| 는 구분선이 아니다 */
function cellAt(text, column) {
  const bars = [...text.matchAll(/(?<!\\)\|/g)].map((match) => match.index);
  const starts = text.trimStart().startsWith("|") ? bars : [-1, ...bars];
  const index = Math.max(0, starts.filter((bar) => bar < column).length - 1);
  return { index, from: starts[index] + 1, to: starts[index + 1] ?? text.length };
}

function textNodes(root, stop) {
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  const nodes = [];
  while (walker.nextNode()) {
    if (stop && !(walker.currentNode.compareDocumentPosition(stop) & Node.DOCUMENT_POSITION_FOLLOWING))
      break;
    nodes.push(walker.currentNode);
  }
  return nodes;
}

function rangeOf(node, from, to, endNode = node) {
  const range = document.createRange();
  range.setStart(node, from);
  range.setEnd(endNode, to);
  return range;
}

/** 원문과 보기 화면에서 같은 단어가 같은 횟수로 나올 때만 짚는다. 다르면 엉뚱한 단어를 짚을 수 있다 */
function findWord(nodes, source, column) {
  const word = wordAt(source, column);
  if (!word) return null;
  const inSource = wordsIn(source).filter(([text]) => text === word[0]);
  const inView = nodes.flatMap((node) =>
    wordsIn(node.data)
      .filter(([text]) => text === word[0])
      .map(([text, index]) => rangeOf(node, index, index + text.length)),
  );
  if (inSource.length !== inView.length) return null;
  return inView[inSource.findIndex(([, index]) => index === word[1])];
}

/** 글자 순서가 원문과 같은 코드 칸은 순서로 바로 찾는다 */
function rangeAt(nodes, from, to) {
  let passed = 0;
  let start = null;
  for (const node of nodes) {
    const end = passed + node.data.length;
    if (!start && from < end) start = [node, from - passed];
    if (start && to <= end) return rangeOf(start[0], start[1], to - passed, node);
    passed = end;
  }
  return null;
}

function codePlace(code, doc, line, column, first) {
  const nodes = textNodes(code);
  const fenced = /^\s*(?:>\s*)*(?:[-*+]\s+|\d+[.)]\s+)?(`{3,}|~{3,})/.test(doc.line(first + 1).text);
  const index = line - first - (fenced ? 1 : 0);
  const rows = nodes.map((node) => node.data).join("").split("\n");
  if (index < 0 || rows[index] === undefined || !rows[index]) return { box: code };

  const from = rows.slice(0, index).reduce((sum, row) => sum + row.length + 1, 0);
  const source = doc.line(line + 1).text;
  const shift = source.length - rows[index].length;
  const word = wordAt(rows[index], column - shift);
  return {
    box: code,
    row: rangeAt(nodes, from, from + rows[index].length),
    word: word && rangeAt(nodes, from + word[1], from + word[1] + word[0].length),
  };
}

/**
 * 돌려주는 것: box(문단·행), row(코드 칸의 그 줄), cell(표의 칸), word(단어 범위), until(하위 목록 앞까지만 칠할 자리).
 * 커서가 빈 줄에 있으면 null
 */
export function markdownPlace(state, body) {
  const head = state.selection.main.head;
  const lineInfo = state.doc.lineAt(head);
  const line = lineInfo.number - 1;
  const column = head - lineInfo.from;
  if (!lineInfo.text.trim()) return null;

  const box = [...body.querySelectorAll(UNITS)]
    .filter((node) => Number(node.dataset.line) <= line && line < Number(node.dataset.lineEnd))
    .at(-1);
  if (!box) return null;
  const first = Number(box.dataset.line);

  if (box.matches("pre, code")) return codePlace(box, state.doc, line, column, first);
  if (box.matches(".mermaid, hr")) return { box };

  if (box.matches("tr")) {
    if (box.closest(".front-matter")) return { box };
    const { index, from, to } = cellAt(lineInfo.text, column);
    const cell = box.cells[index];
    if (!cell) return { box };
    const word = findWord(textNodes(cell), lineInfo.text.slice(from, to), column - from);
    return { box, cell, word };
  }

  const until = box.matches("li") ? box.querySelector("ul, ol") : null;
  const last = until ? Number(until.dataset.line) : Number(box.dataset.lineEnd);
  const start = state.doc.line(first + 1).from;
  const end = state.doc.line(Math.min(Math.max(last, first + 1), state.doc.lines)).to;
  const source = state.sliceDoc(start, end);
  return { box, until, word: findWord(textNodes(box, until), source, head - start) };
}
