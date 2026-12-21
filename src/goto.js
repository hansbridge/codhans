// 코단스 — 파일 열기 검색창: 경로를 붙여 넣거나 이름 일부를 쳐서 Enter·클릭으로 바로 연다 (2026-12-04)
import { homeDir } from "@tauri-apps/api/path";
import { api, basename, dirname, joinPath, extname } from "./api.js";
import { settings } from "./store.js";
import { favoritePaths } from "./favorites.js";
import { docs, active, openPath, openPaths } from "./docs.js";
import { getView, goToLine } from "./editor.js";
import { el, icon } from "./ui.js";

const box = el("div.goto");
const input = el("input.goto-input", {
  spellcheck: false,
  placeholder: "파일 열기 — 경로를 붙여 넣거나 이름으로 찾기",
  "aria-label": "파일 열기",
});
const list = el("div.goto-list", { hidden: true });
box.append(icon("search"), input, el("kbd.goto-key", {}, "Ctrl+P"), list);

let rows = [];
let cursor = 0;
let token = 0;
let timer = 0;
let home = "";

/* ── 경로 다듬기 ── */

/**
 * 에이전트·탐색기·터미널에서 복사한 여러 모양의 경로를 윈도우 경로로 바꾼다.
 * "D:/a/b.md", 'D:\a\b.md', file:///D:/a, /d/a/b.md(깃 배시), ~/a, b.md:42(줄 번호)
 */
export function parsePathInput(text) {
  let value = text.trim().replace(/^["'`<(]+|["'`>),.]+$/g, "");
  if (/^file:\/\//i.test(value)) {
    value = decodeURI(value.replace(/^file:\/\/\/?/i, ""));
  }
  value = value.replace(/^\/([a-zA-Z])\//, "$1:/");
  if (/^~[\\/]/.test(value) && home) value = joinPath(home, value.slice(2));

  const lineMatch = value.match(/:(\d+)(?::\d+)?$/);
  if (lineMatch) value = value.slice(0, lineMatch.index);
  value = value.replace(/\//g, "\\");

  return {
    path: value,
    line: lineMatch ? Number(lineMatch[1]) : null,
    absolute: /^[a-zA-Z]:\\/.test(value) || value.startsWith("\\\\"),
  };
}

const looksLikePath = (text) => /[\\/]|^[a-zA-Z]:|^~|^file:/i.test(text.trim());

/* ── 결과 만들기 ── */

function baseFolders() {
  const folders = [settings.explorerRoot, active?.path && dirname(active.path)];
  return [...new Set(folders.filter(Boolean))];
}

async function pathRows(text) {
  const parsed = parsePathInput(text);
  const candidates = parsed.absolute
    ? [parsed.path]
    : baseFolders().map((folder) => joinPath(folder, parsed.path));

  for (const path of candidates) {
    const kind = await api.pathKind(path).catch(() => null);
    if (kind === "file") return [{ path, line: parsed.line, note: "열기" }];
    if (kind === "dir") return [{ path, dir: true, note: "폴더를 탐색기에서 열기" }];
  }
  return [{ missing: true, path: candidates[0] || parsed.path }];
}

function matches(name, terms) {
  const lower = name.toLowerCase();
  return terms.every((term) => lower.includes(term));
}

// 폴더인지는 열 때 확인한다. 확장자 없는 이름은 폴더로 본다.
const favoriteRows = () =>
  favoritePaths().map((path) => ({ path, dir: !extname(path), note: "즐겨찾기" }));

/** 검색창을 눌렀을 때 아무것도 치지 않았으면 즐겨찾기와 최근 파일을 먼저 보여 준다 */
function startRows() {
  const seen = new Set();
  return [...favoriteRows(), ...settings.recent.map((path) => ({ path, note: "최근" }))]
    .filter((row) => !seen.has(row.path.toLowerCase()) && seen.add(row.path.toLowerCase()))
    .slice(0, 14);
}

async function nameRows(text, current) {
  const terms = text.toLowerCase().split(/\s+/).filter(Boolean);
  const seen = new Set();
  const take = (items) =>
    items.filter((row) => {
      const key = row.path.toLowerCase();
      if (seen.has(key) || !matches(basename(row.path), terms)) return false;
      seen.add(key);
      return true;
    });

  const quick = [
    ...take(favoriteRows()),
    ...take(docs.filter((doc) => doc.path).map((doc) => ({ path: doc.path, note: "열린 탭" }))),
    ...take(settings.recent.map((path) => ({ path, note: "최근" }))),
  ];
  show([...quick, { searching: true }]);

  const root = settings.explorerRoot || home;
  const found = root ? await api.searchFiles(root, text, 60).catch(() => []) : [];
  if (current !== token) return null;
  const disk = take(found.map((entry) => ({ path: entry.path, dir: entry.dir })));
  return [...quick, ...disk].slice(0, 60);
}

/* ── 목록 그리기 ── */

function show(next) {
  rows = next;
  cursor = Math.min(cursor, Math.max(0, rows.length - 1));
  list.hidden = !rows.length;
  list.replaceChildren(
    ...rows.map((row, index) => {
      if (row.searching) return el("div.goto-row.status", {}, "폴더를 찾는 중…");
      if (row.missing)
        return el("div.goto-row.status", {}, [`찾을 수 없는 경로 — `, el("span", {}, row.path)]);
      return el(
        `div.goto-row${index === cursor ? ".on" : ""}`,
        {
          onmousedown: (event) => event.preventDefault(),
          onclick: () => choose(row),
          onmousemove: () => highlight(index),
        },
        [
          icon(row.dir ? "folder" : "file"),
          el("span.goto-name", {}, basename(row.path)),
          el("span.goto-path", {}, dirname(row.path)),
          row.note ? el("span.goto-note", {}, row.line ? `${row.line}번째 줄` : row.note) : null,
        ],
      );
    }),
  );
}

function highlight(index) {
  if (index === cursor) return;
  cursor = index;
  list
    .querySelectorAll(".goto-row")
    .forEach((node, at) => node.classList.toggle("on", at === cursor));
}

const openable = () => rows.filter((row) => row.path && !row.missing && !row.searching);

async function refresh() {
  const text = input.value.trim();
  const current = ++token;
  cursor = 0;
  if (!text) return show(document.activeElement === input ? startRows() : []);

  const next = looksLikePath(text) ? await pathRows(text) : await nameRows(text, current);
  if (next && current === token) show(next);
}

async function choose(row) {
  if (!row?.path || row.missing) return;
  reset();
  if (row.dir) {
    await openPaths([row.path]);
    return;
  }
  await openPath(row.path);
  if (row.line) goToLine(row.line);
  else getView()?.focus();
}

function reset() {
  input.value = "";
  token++;
  show([]);
  input.blur();
}

/* ── 키보드 ── */

input.addEventListener("input", () => {
  clearTimeout(timer);
  timer = setTimeout(refresh, looksLikePath(input.value) ? 60 : 180);
});

input.addEventListener("keydown", (event) => {
  const items = rows.map((row, index) => (row.path && !row.missing ? index : -1));
  const valid = items.filter((index) => index >= 0);

  if (event.key === "ArrowDown" || event.key === "ArrowUp") {
    event.preventDefault();
    if (!valid.length) return;
    const position = valid.indexOf(cursor);
    const step = event.key === "ArrowDown" ? 1 : -1;
    highlight(valid[(position + step + valid.length) % valid.length]);
    list.querySelector(".goto-row.on")?.scrollIntoView({ block: "nearest" });
  } else if (event.key === "Enter") {
    event.preventDefault();
    clearTimeout(timer);
    // 결과가 오기 전에 Enter를 눌러도 붙여 넣은 경로면 바로 연다
    if (looksLikePath(input.value) && !openable().length) {
      pathRows(input.value).then((found) => (found[0]?.missing ? show(found) : choose(found[0])));
    } else {
      choose(rows[cursor]?.path ? rows[cursor] : openable()[0]);
    }
  } else if (event.key === "Escape") {
    event.preventDefault();
    reset();
    getView()?.focus();
  }
});

input.addEventListener("blur", () => setTimeout(() => show([]), 120));
input.addEventListener("focus", () => {
  input.select();
  refresh();
});

export function mountGoto() {
  homeDir()
    .then((path) => (home = path))
    .catch(() => {});
  return box;
}

export function focusGoto() {
  input.focus();
  input.select();
}
