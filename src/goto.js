// 코단스 — 빠른 열기(통합검색): 경로를 붙여 넣거나 이름 일부를 쳐서 바로 연다. PC는 제목 표시줄 가운데, 휴대폰은 제목 줄의 파일 이름을 누르면 화면 전체로 열린다 (2026-12-04, 통합검색 2026-12-23)
import { homeDir } from "@tauri-apps/api/path";
import { api, basename, dirname, errorText, extname, joinPath, remoteOf, trailOf } from "./api.js";
import { IS_ANDROID, isPhone } from "./platform.js";
import { settings } from "./store.js";
import { favoritePaths } from "./favorites.js";
import { docs, active, openPath, openPaths } from "./docs.js";
import { getView, goToLine } from "./editor.js";
import * as github from "./github.js";
import { rowKey, runPlace, searchPlaces } from "./searchplaces.js";
import { el, icon, iconButton, pathText, setChildren, toast } from "./ui.js";

const PLACEHOLDER = IS_ANDROID
  ? "파일 이름 · 경로 · 깃허브 주소"
  : "파일 열기 — 경로를 붙여 넣거나 이름으로 찾기";
/** 휴대폰에서 찾을 곳을 고르는 칸 */
const KINDS = [
  [null, "전체"],
  ["phone", "이 휴대폰"],
  ["drive", "구글 드라이브"],
  ["github", "깃허브"],
];

const box = el("div.goto");
const input = el("input.goto-input", {
  spellcheck: false,
  autocapitalize: "off",
  enterkeyhint: "search",
  placeholder: PLACEHOLDER,
  "aria-label": "빠른 열기",
});
const kindBar = el("div.goto-kinds");
const list = el("div.goto-list", { hidden: true });
box.append(
  iconButton("back", "검색 닫기", () => reset(), "goto-back"),
  icon("search"),
  input,
  iconButton("close", "지우기", () => clearText(), "goto-clear"),
  el("kbd.goto-key", {}, "Ctrl+P"),
  kindBar,
  list,
);

/** 화면의 묶음: { title, rows: [{ path, dir, line, note }], busy, failed, note, action } */
let groups = [];
let cursor = null;
let turn = 0;
let timer = 0;
let home = "";
let kind = null;

/* ── 경로 다듬기 ── */

/**
 * 에이전트·탐색기·터미널에서 복사한 여러 모양의 경로를 다듬는다. PC는 윈도우 경로로 바꾼다.
 * "D:/a/b.md", 'D:\a\b.md', file:///D:/a, /d/a/b.md(깃 배시), ~/a, b.md:42(줄 번호)
 */
export function parsePathInput(text) {
  let value = text.trim().replace(/^["'`<(]+|["'`>),.]+$/g, "");
  if (/^file:\/\//i.test(value)) {
    value = decodeURI(value.replace(IS_ANDROID ? /^file:\/\//i : /^file:\/\/\/?/i, ""));
  }
  if (!IS_ANDROID) value = value.replace(/^\/([a-zA-Z])\//, "$1:/");
  if (/^~[\\/]/.test(value) && home) value = joinPath(home, value.slice(2));

  const lineMatch = value.match(/:(\d+)(?::\d+)?$/);
  if (lineMatch) value = value.slice(0, lineMatch.index);
  if (!IS_ANDROID) value = value.replace(/\//g, "\\");

  return {
    path: value,
    line: lineMatch ? Number(lineMatch[1]) : null,
    absolute: IS_ANDROID
      ? value.startsWith("/")
      : /^[a-zA-Z]:\\/.test(value) || value.startsWith("\\\\"),
  };
}

const isGithubAddress = (text) => /^(https?:\/\/)?(www\.)?github\.com\/[^/\s]+\/[^/\s]+/i.test(text);
const looksLikePath = (text) => /[\\/]|^[a-zA-Z]:|^~|^file:/i.test(text.trim());

/* ── 결과 만들기 ── */

function baseFolders() {
  const folders = [settings.explorerRoot, active?.path && dirname(active.path)];
  return [...new Set(folders.filter(Boolean))].filter((folder) => !remoteOf(folder));
}

async function pathGroup(text) {
  if (isGithubAddress(text)) {
    const row = { github: text, path: text, note: "열기" };
    return { title: "깃허브 주소", rows: [row] };
  }
  const parsed = parsePathInput(text);
  const candidates = parsed.absolute
    ? [parsed.path]
    : baseFolders().map((folder) => joinPath(folder, parsed.path));

  for (const path of candidates) {
    const found = await api.pathKind(path).catch(() => null);
    const row = { path, line: parsed.line, dir: found === "dir" };
    if (found === "file") return { title: "경로", rows: [{ ...row, note: "열기" }] };
    if (found === "dir") return { title: "경로", rows: [{ ...row, note: "탐색기에서 열기" }] };
  }
  return { title: "경로", rows: [], note: `찾을 수 없는 경로 — ${candidates[0] || parsed.path}` };
}

const termsOf = (text) => text.toLowerCase().split(/\s+/).filter(Boolean);

function matches(name, terms) {
  const lower = name.toLowerCase();
  return terms.every((term) => lower.includes(term));
}

/** 아무것도 치지 않았을 때와 이름 검색의 맨 위에 보이는 익숙한 파일들. 폴더인지는 열 때 확인한다 */
function familiarGroups(terms = []) {
  const seen = new Set();
  const take = (paths, limit) =>
    paths
      .filter((path) => {
        const key = rowKey(path);
        if (seen.has(key) || !matches(basename(path), terms)) return false;
        seen.add(key);
        return true;
      })
      .slice(0, limit)
      .map((path) => ({ path, dir: !extname(path) }));

  const open = take(docs.map((doc) => doc.path).filter(Boolean), 8);
  const recent = take(settings.recent, 8);
  const favorite = take(favoritePaths(), 12);
  return [
    { title: "열린 탭", rows: open },
    { title: "최근 파일", rows: recent },
    { title: "즐겨찾기", rows: favorite },
  ].filter((group) => group.rows.length);
}

/** 곳마다 묶음 하나를 먼저 놓고, 결과가 오는 대로 채운다 */
async function searchNames(text, retry) {
  const current = ++turn;
  const familiar = kind ? [] : familiarGroups(termsOf(text));
  show(familiar.length ? familiar : [{ title: "검색", rows: [], busy: true, note: "검색 중" }]);

  const places = await searchPlaces({ kind, home });
  if (current !== turn) return;
  const known = new Set(familiar.flatMap((group) => group.rows.map((row) => rowKey(row.path))));
  const placeGroups = places.map((place) => ({ title: place.title, rows: [], busy: true }));
  groups = [...familiar, ...placeGroups, ...(IS_ANDROID && !kind ? [addFolderGroup()] : [])];
  paint();

  places.forEach((place, index) => {
    const group = placeGroups[index];
    const mine = new Map();
    const forgetMine = () => {
      for (const key of mine.keys()) known.delete(key);
      mine.clear();
    };
    const job = {
      text,
      turn: startedAt(current),
      retry,
      live: () => current === turn,
      again: () => refresh(true),
      add(entries, { replace = false } = {}) {
        if (current !== turn) return;
        if (replace) forgetMine();
        for (const entry of entries) {
          const key = rowKey(entry.path);
          if (known.has(key)) continue;
          known.add(key);
          mine.set(key, { path: entry.path, dir: entry.dir });
        }
        group.rows = [...mine.values()];
        paint();
      },
      state(next) {
        if (current !== turn) return;
        Object.assign(group, { busy: false, failed: false, note: "", action: null }, next);
        paint();
      },
    };
    runPlace(place, job);
  });
}

/** 러스트 쪽 검색을 멈추고 새로 시작하는 번호. 창이 여럿이어도 나중 것이 더 크다 */
const session = Date.now() * 1000;
const startedAt = (current) => session + current;

const addFolderGroup = () => ({
  title: "다른 폴더",
  rows: [],
  action: {
    label: "폴더 추가",
    run: async () => (await api.android.pickFolder()) && refresh(),
  },
});

/* ── 목록 그리기 ── */

let painting = 0;

function show(next) {
  groups = next;
  cursor = null;
  draw();
}

/** 여러 곳의 결과가 한꺼번에 와도 한 번만 그린다 */
function paint() {
  if (painting) return;
  painting = requestAnimationFrame(() => {
    painting = 0;
    draw();
  });
}

const flatRows = () => groups.flatMap((group) => group.rows);

/** 고른 줄. 사용자가 옮기지 않았으면 첫 줄 */
const cursorRow = () => flatRows().find((row) => row.path === cursor) || flatRows()[0];

/** 이름에서 찾은 글자를 강조한다 */
function marked(name) {
  const terms = termsOf(input.value).map((term) => term.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
  if (!terms.length) return [name];
  return name
    .split(new RegExp(`(${terms.join("|")})`, "gi"))
    .map((part, index) => (index % 2 ? el("mark", {}, part) : part));
}

function rowNode(row) {
  const name = row.github || basename(row.path);
  const where = row.github ? "" : trailOf(dirname(row.path));
  return el(
    `div.goto-row${row === cursorRow() ? ".on" : ""}`,
    {
      title: remoteOf(row.path) ? name : row.path,
      onmousedown: (event) => event.preventDefault(),
      onclick: () => choose(row),
      onmousemove: () => highlight(row.path),
    },
    [
      icon(row.dir ? "folder" : "file"),
      el("span.goto-name", {}, marked(name)),
      el("span.goto-path", {}, pathText(where)),
      row.note ? el("span.goto-note", {}, row.line ? `${row.line}번째 줄` : row.note) : null,
    ],
  );
}

function groupNode(group) {
  const counted = !group.note && !group.busy && !group.action && input.value.trim();
  const count = counted ? `${group.rows.length}건` : group.note;
  return el(`section.goto-group${group.failed ? ".failed" : ""}`, {}, [
    el("header", {}, [
      el("strong", {}, group.title),
      count ? el("span", {}, count) : null,
      group.action
        ? el(
            "button.link",
            {
              type: "button",
              onmousedown: (event) => event.preventDefault(),
              onclick: () => group.action.run(),
            },
            group.action.label,
          )
        : null,
    ]),
    group.busy ? el("div.goto-busy") : null,
    ...group.rows.map(rowNode),
  ]);
}

/** 휴대폰: 결과가 없는 곳도 이름과 상태를 보인다. PC: 찾은 것이 있거나 찾는 중인 곳만 보인다 */
const visible = (group) => isPhone() || group.rows.length || group.busy || group.failed || group.note;

function draw() {
  const shown = groups.filter(visible);
  const nothing = !shown.length && input.value.trim() && isOpen();
  list.hidden = !shown.length && !nothing;
  setChildren(
    list,
    ...shown.map(groupNode),
    nothing ? el("p.goto-none", {}, "일치하는 파일·폴더 없음") : null,
  );
  box.classList.toggle("filled", Boolean(input.value));
}

function highlight(path) {
  if (path === cursor) return;
  cursor = path;
  const index = flatRows().indexOf(cursorRow());
  list.querySelectorAll(".goto-row").forEach((node, at) => node.classList.toggle("on", at === index));
}

function moveCursor(step) {
  const rows = flatRows();
  if (!rows.length) return;
  const next = rows[(rows.indexOf(cursorRow()) + step + rows.length) % rows.length];
  highlight(next.path);
  list.querySelector(".goto-row.on")?.scrollIntoView({ block: "nearest" });
}

async function refresh(retry = false) {
  clearTimeout(timer);
  const text = input.value.trim();
  if (!text) {
    turn++;
    return show(isOpen() ? familiarGroups() : []);
  }
  if (!looksLikePath(text)) return searchNames(text, retry);

  const current = ++turn;
  const group = await pathGroup(text);
  if (current === turn) show([group]);
}

async function choose(row) {
  if (!row) return;
  reset();
  if (row.github) return openGithub(row.github);
  if (row.line) {
    await openPath(row.path);
    return goToLine(row.line);
  }
  await openPaths([row.path]);
  if (!IS_ANDROID && !row.dir) getView()?.focus();
}

async function openGithub(text) {
  try {
    const { path } = await github.openAddress(text);
    await openPaths([path]);
  } catch (error) {
    toast(errorText(error), { tone: "danger" });
  }
}

/* ── 열고 닫기 ── */

const isOpen = () => box.classList.contains("open") || document.activeElement === input;

function renderKinds() {
  setChildren(
    kindBar,
    ...KINDS.map(([id, label]) =>
      el(
        `button${id === kind ? ".on" : ""}`,
        {
          type: "button",
          onclick: () => {
            kind = id;
            renderKinds();
            refresh();
          },
        },
        label,
      ),
    ),
  );
}

function clearText() {
  input.value = "";
  refresh();
  input.focus();
}

function reset() {
  input.value = "";
  turn++;
  box.classList.remove("open");
  document.dispatchEvent(new CustomEvent("goto-toggled", { detail: false }));
  show([]);
  input.blur();
}

input.addEventListener("input", () => {
  clearTimeout(timer);
  box.classList.toggle("filled", Boolean(input.value));
  timer = setTimeout(refresh, looksLikePath(input.value) ? 60 : 180);
});

input.addEventListener("keydown", async (event) => {
  // 한글을 조합하는 중의 Enter·화살표는 글자를 확정하는 키다
  if (event.isComposing) return;
  if (event.key === "ArrowDown" || event.key === "ArrowUp") {
    event.preventDefault();
    moveCursor(event.key === "ArrowDown" ? 1 : -1);
  } else if (event.key === "Enter") {
    event.preventDefault();
    // 휴대폰 자판의 검색 단추는 자판만 내려 결과를 넓게 보인다
    if (isPhone()) return input.blur();
    clearTimeout(timer);
    // 결과가 오기 전에 Enter를 눌러도 붙여 넣은 경로면 바로 연다
    if (looksLikePath(input.value)) {
      const group = await pathGroup(input.value.trim());
      if (group.rows[0]) choose(group.rows[0]);
      else show([group]);
    } else {
      choose(cursorRow());
    }
  } else if (event.key === "Escape") {
    event.preventDefault();
    reset();
    if (!IS_ANDROID) getView()?.focus();
  }
});

input.addEventListener("blur", () =>
  setTimeout(() => {
    if (isOpen()) return;
    turn++;
    show([]);
    document.dispatchEvent(new CustomEvent("goto-toggled", { detail: false }));
  }, 120),
);
input.addEventListener("focus", () => {
  input.select();
  document.dispatchEvent(new CustomEvent("goto-toggled", { detail: true }));
  refresh();
});

// 설정에서 「모든 파일 접근」을 허용하고 돌아오면 이어서 찾는다
document.addEventListener("visibilitychange", () => {
  if (IS_ANDROID && !document.hidden && box.classList.contains("open") && input.value) refresh();
});

export function mountGoto() {
  homeDir()
    .then((path) => (home = path))
    .catch(() => {});
  renderKinds();
  return box;
}

export function focusGoto() {
  box.classList.toggle("open", isPhone());
  // 전체보기에서는 이 줄이 감춰져 있다. 보이게 한 뒤에야 글자를 받는다(안 그러면 친 글자가 문서로 들어간다)
  document.dispatchEvent(new CustomEvent("goto-opening"));
  input.focus();
  input.select();
}
