// 한스에디터 — 왼쪽 탐색기: 폴더 나무, 이름 검색, 즐겨찾기, 터미널 경로 보내기, 파일 조작. 안드로이드는 파일 선택 창으로 고른 폴더·파일(구글 드라이브 등 포함)과 최근 목록,
// 「모든 파일 접근」을 허용하면 휴대폰 전체. 깃허브는 PC·휴대폰 모두 읽기 전용으로 (2026-12-04, 깃허브 12-07, 파일 선택 창 12-10)
import { homeDir } from "@tauri-apps/api/path";
import { open as openDialog } from "@tauri-apps/plugin-dialog";
import { api, basename, dirname, joinPath, extname, errorText, remoteOf } from "./api.js";
import { IS_ANDROID, RUNNABLE_EXT, isUri, openLink } from "./platform.js";
import * as docfiles from "./docfiles.js";
import * as github from "./github.js";
import { settings, setSetting, pushRecentFolder } from "./store.js";
import { docs, openPath, renderTabs, openWithDialog } from "./docs.js";
import { isFavorite, toggleFavorite, moveFavorite, renameFavorite } from "./favorites.js";
import {
  el,
  icon,
  iconButton,
  menu,
  menuAt,
  toast,
  promptDialog,
  confirmDialog,
  setChildren,
} from "./ui.js";
import { connectionLost, connectPlace, lostToast } from "./reconnect.js";

const host = document.getElementById("explorer");
const CODE_EXT = new Set([
  "html",
  "htm",
  "css",
  "js",
  "mjs",
  "ts",
  "tsx",
  "jsx",
  "json",
  "py",
  "rs",
  "ps1",
  "bat",
  "cmd",
  "sh",
  "yml",
  "yaml",
  "toml",
  "xml",
  "vue",
  "sql",
]);
const IMAGE_EXT = new Set(["png", "jpg", "jpeg", "gif", "webp", "svg", "avif", "ico", "bmp"]);

const terminal = {
  cd: () => {},
  openAt: () => {},
  typeText: () => {},
  runFile: () => {},
  runFileAsAdmin: () => {},
  cwd: () => null,
};

let root = "";
let selected = null;
let selectedIsDir = false;
const expanded = new Set();
const children = new Map();
let query = "";
let results = [];
let searchToken = 0;

export function setTerminalBridge(bridge) {
  Object.assign(terminal, bridge);
}

export function currentFolder() {
  if (!selected) return root;
  return selectedIsDir ? selected : dirname(selected);
}

/* ── 목록 불러오기 ── */

async function load(dir) {
  try {
    children.set(dir, await api.listDir(dir));
  } catch (error) {
    children.set(dir, []);
    if (connectionLost(dir, error)) lostToast(dir, (next) => setRoot(next));
    else if (await gone(dir, error)) forget(dir);
    else toast(`폴더를 읽지 못했어요 — ${errorText(error)}`, { tone: "danger" });
  }
}

/** 펼쳐 두었던 폴더가 지워졌거나 이름이 바뀌었는가(깃허브 404 포함) */
async function gone(dir, error) {
  if (error?.missing) return true;
  if (remoteOf(dir)) return false;
  return (await api.pathKind(dir).catch(() => null)) !== "dir";
}

/** 없어진 폴더는 조용히 접고, 맨 위 폴더였으면 남아 있는 가장 가까운 윗폴더로 옮긴다 */
function forget(dir) {
  expanded.delete(dir);
  children.delete(dir);
  if (dir !== root) return;
  const parent = dirname(dir);
  toast(`「${basename(dir)}」 폴더를 찾을 수 없어 상위 폴더를 보여 드려요`);
  if (parent && parent !== dir) setRoot(parent);
}

/* ── 안드로이드 저장 위치(고른 폴더·파일, 휴대폰 전체)·깃허브(읽기 전용) ── */

/** 처음이거나 연결이 풀렸으면 깃허브 코드 입력을 거쳐 그 자리를 연다 */
async function openPlace(path) {
  const next = await connectPlace(path);
  if (next) await setRoot(next);
}

/** 탐색기 「저장 위치」 메뉴 끝에 붙는 깃허브 항목 */
function githubPlaces(fallback) {
  if (!github.isAvailable()) return [];
  return [
    "-",
    { label: "깃허브 — 읽기 전용", icon: "cloud", action: () => openPlace(github.GITHUB_ROOT) },
    github.isConnected()
      ? {
          label: "깃허브 연결 끊기",
          icon: "close",
          action: async () => {
            await github.disconnect();
            if (github.isGithub(root)) await setRoot(await fallback());
            toast("깃허브 연결을 끊었어요");
          },
        }
      : null,
  ].filter(Boolean);
}

async function openFolderPicker() {
  const picked = await api.android.pickFolder();
  if (picked) await setRoot(picked);
}

/** 최근 연 폴더·파일 한 줄. 권한이 사라졌으면 「다시 골라 주세요」를 달고, 누르면 그 자리에서 파일 선택 창을 연다 */
function recentPlace(path, dir, granted) {
  const ok = docfiles.hasAccess(path, granted);
  const open = (target) => (dir ? setRoot(target) : openPath(target));
  return {
    label: basename(path),
    icon: dir ? "folder" : fileIcon({ name: basename(path) }),
    hint: ok ? null : "다시 골라 주세요",
    action: ok
      ? () => open(path)
      : async () => {
          const picked = await (dir ? api.android.pickFolder() : api.android.pickFile());
          if (picked) await open(picked);
        },
  };
}

async function recentPlaces() {
  const granted = await docfiles.grantedSet().catch(() => new Set());
  return [
    ...settings.recentFolders.slice(0, 5).map((path) => recentPlace(path, true, granted)),
    ...settings.recent
      .filter(isUri)
      .slice(0, 6)
      .map((path) => recentPlace(path, false, granted)),
  ];
}

/** 깃허브 연결을 끊었을 때 돌아갈 곳: 휴대폰 전체를 허용했으면 그 맨 위, 아니면 최근 폴더 */
async function androidFallback() {
  const access = await api.android.storageAccess();
  return access.granted ? access.root : settings.recentFolders[0] || access.root;
}

async function androidPlaces() {
  const recents = await recentPlaces();
  return [
    { label: "파일 열기", icon: "fileText", action: openWithDialog },
    { label: "폴더 열기", icon: "open", action: openFolderPicker },
    {
      label: "휴대폰 전체",
      icon: "phone",
      hint: "모든 파일 접근",
      action: async () => {
        const access = await api.android.storageAccess();
        if (access.granted) setRoot(access.root);
        else api.android.requestStorage();
      },
    },
    ...(recents.length ? ["-", ...recents] : []),
    ...githubPlaces(androidFallback),
  ];
}

export async function setRoot(path) {
  root = path.replace(/[\\/]+$/, "") || path;
  if (/^[A-Za-z]:$/.test(root)) root += "\\";
  setSetting("explorerRoot", root);
  if (isUri(root)) pushRecentFolder(root);
  expanded.clear();
  children.clear();
  selected = null;
  query = "";
  await load(root);
  render();
}

export async function refresh() {
  if (!root) return;
  await Promise.all([root, ...expanded].map(load));
  render();
}

/** 맨 위 폴더에서 이 파일까지 거치는 폴더들. 맨 위 폴더 밖이면 null (윈도우·안드로이드·드라이브 공통) */
function chainTo(path) {
  const chain = [];
  for (let dir = dirname(path); dir && chain.length < 64; dir = dirname(dir)) {
    if (dir.toLowerCase() === root.toLowerCase()) return chain;
    chain.unshift(dir);
  }
  return null;
}

export const insideExplorer = (path) => Boolean(root) && chainTo(path) !== null;

/** 파일이 있는 폴더까지 펼쳐 그 파일을 보이게 한다. 나무 밖이면 그 폴더를 맨 위로 삼는다. */
export async function reveal(path) {
  let chain = chainTo(path);
  if (!chain) {
    if (!dirname(path)) return;
    await setRoot(dirname(path));
    chain = [];
  }
  for (const folder of chain) {
    expanded.add(folder);
    if (!children.has(folder)) await load(folder);
  }
  selected = path;
  render();
  host.querySelector(".ex-row.selected")?.scrollIntoView({ block: "nearest" });
}

/* ── 검색 ── */

async function runSearch(text) {
  query = text.trim();
  const token = ++searchToken;
  if (!query) {
    render();
    return;
  }
  renderResults(true);
  const found = await api.searchFiles(root, query);
  if (token !== searchToken) return;
  results = found;
  renderResults(false);
}

/* ── 행 동작 ── */

function fileIcon(entry) {
  if (entry.dir) return "folder";
  const ext = extname(entry.name);
  if (ext === "md" || ext === "txt") return "fileText";
  if (IMAGE_EXT.has(ext)) return "fileImage";
  return CODE_EXT.has(ext) ? "fileCode" : "file";
}

async function toggleDir(path) {
  if (expanded.has(path)) {
    expanded.delete(path);
  } else {
    expanded.add(path);
    await load(path);
  }
  render();
}

function onRowClick(entry) {
  selected = entry.path;
  selectedIsDir = entry.dir;
  if (entry.dir) toggleDir(entry.path);
  else {
    openPath(entry.path);
    render();
  }
}

async function createIn(dir, isDir) {
  const name = await promptDialog(
    isDir ? "새 폴더 이름" : "새 파일 이름",
    isDir ? "" : "새 파일.md",
    "",
    "만들기",
  );
  if (!name) return;
  try {
    const target = joinPath(dir, name);
    const path = await (isDir ? api.createDir(target) : api.createFile(target));
    expanded.add(dir);
    await load(dir);
    selected = path;
    render();
    if (!isDir) openPath(path);
  } catch (error) {
    toast(`만들지 못했어요 — ${errorText(error)}`, { tone: "danger" });
  }
}

async function renameEntry(entry) {
  const name = await promptDialog("새 이름", entry.name, "", "바꾸기");
  if (!name || name === entry.name) return;
  try {
    const target = await api.renamePath(entry.path, joinPath(dirname(entry.path), name));
    renameFavorite(entry.path, target);
    for (const doc of docs.filter(
      (item) => item.path?.toLowerCase() === entry.path.toLowerCase(),
    )) {
      doc.path = target;
      doc.name = name;
    }
    renderTabs();
    await load(dirname(entry.path));
    selected = target;
    render();
  } catch (error) {
    toast(`이름을 바꾸지 못했어요 — ${errorText(error)}`, { tone: "danger" });
  }
}

async function trashEntry(entry) {
  const ok = await confirmDialog(
    "휴지통으로 옮길까요?",
    "휴지통에서 복원할 수 있어요.",
    "휴지통으로",
    true,
    entry.name,
  );
  if (!ok) return;
  try {
    await api.trashPath(entry.path);
    await load(dirname(entry.path));
    render();
  } catch (error) {
    toast(`옮기지 못했어요 — ${errorText(error)}`, { tone: "danger" });
  }
}

document.addEventListener("favorites-changed", () => render());
window.addEventListener("focus", () => !query && refresh());

const favoriteItem = (path) => ({
  label: isFavorite(path) ? "즐겨찾기에서 제거" : "즐겨찾기에 추가",
  icon: "star",
  action: () => toggleFavorite(path),
});

/** 깃허브 항목은 「링크 복사」, 파일 선택 창으로 고른 항목은 주소가 사람이 쓸 수 없어 이름 복사, 내 컴퓨터·휴대폰 파일은 경로 복사 */
function copyItem(entry) {
  if (isUri(entry.path)) {
    return {
      label: "이름 복사",
      icon: "copy",
      action: () => navigator.clipboard.writeText(entry.name),
    };
  }
  if (github.isGithub(entry.path)) {
    return {
      label: "깃허브 링크 복사",
      icon: "copy",
      action: () => navigator.clipboard.writeText(github.githubWebLink(entry.path, entry.dir)),
    };
  }
  return {
    label: "경로 복사",
    icon: "copy",
    action: () => navigator.clipboard.writeText(entry.path),
  };
}

function rowMenu(entry, x, y) {
  const folder = entry.dir ? entry.path : dirname(entry.path);
  const remote = Boolean(remoteOf(entry.path));
  const editable = !github.isGithub(entry.path);
  const quoted = `"${entry.path}"`;
  const items = entry.dir
    ? [
        {
          label: "터미널에서 이 폴더로 이동(cd)",
          icon: "folderInput",
          desktop: true,
          action: () => terminal.cd(entry.path),
        },
        {
          label: "새 터미널에서 열기",
          icon: "terminal",
          desktop: true,
          action: () => terminal.openAt(entry.path),
        },
        { label: "이 폴더를 루트로 열기", icon: "up", action: () => setRoot(entry.path) },
        favoriteItem(entry.path),
      ]
    : [
        { label: "열기", icon: "fileText", action: () => openPath(entry.path) },
        favoriteItem(entry.path),
        {
          label: "기본 프로그램으로 열기",
          icon: "external",
          desktop: true,
          action: () => api.openDefault(entry.path),
        },
        RUNNABLE_EXT.has(extname(entry.name))
          ? {
              label: "터미널에서 실행",
              icon: "play",
              desktop: true,
              action: () => terminal.runFile(entry.path),
            }
          : null,
        RUNNABLE_EXT.has(extname(entry.name))
          ? {
              label: "관리자 권한으로 실행",
              icon: "shield",
              desktop: true,
              action: () => terminal.runFileAsAdmin(entry.path),
            }
          : null,
      ];

  menu(
    [
      ...items.filter(Boolean),
      "-",
      {
        label: "경로를 터미널에 붙여넣기",
        icon: "terminal",
        hint: "실행 안 함",
        desktop: true,
        action: () => terminal.typeText(quoted),
      },
      copyItem(entry),
      {
        label: "파일 탐색기에서 보기",
        icon: "folder",
        desktop: true,
        action: () => api.revealPath(entry.path),
      },
      ...(editable
        ? [
            "-",
            { label: "새 파일", icon: "newFile", action: () => createIn(folder, false) },
            { label: "새 폴더", icon: "folderPlus", action: () => createIn(folder, true) },
            { label: "이름 바꾸기", icon: "pencil", action: () => renameEntry(entry) },
            {
              label: "휴지통으로",
              icon: "trash",
              danger: true,
              desktop: true,
              action: () => trashEntry(entry),
            },
          ]
        : []),
    ].filter((item) => !(remote && item.desktop)),
    x,
    y,
  );
}

/* ── 그리기 ── */

function row(entry, depth, detail = null) {
  const isOpen = expanded.has(entry.path);
  const node = el(
    `div.ex-row${entry.path === selected ? ".selected" : ""}${entry.hidden ? ".dim" : ""}`,
    {
      title: entry.path,
      style: `--depth:${depth}`,
      onclick: () => onRowClick(entry),
      oncontextmenu: (event) => {
        event.preventDefault();
        selected = entry.path;
        selectedIsDir = entry.dir;
        render();
        rowMenu(entry, event.clientX, event.clientY);
      },
    },
    [
      el("span.twisty", {}, entry.dir ? icon(isOpen ? "chevronDown" : "chevronRight") : null),
      icon(fileIcon(entry)),
      el("span.ex-name", {}, entry.name),
      detail ? el("span.ex-detail", {}, detail) : null,
      el(
        `button.row-action${isFavorite(entry.path) ? ".fav-on" : ""}`,
        {
          type: "button",
          title: isFavorite(entry.path) ? "즐겨찾기에서 제거" : "즐겨찾기에 추가",
          onclick: (event) => {
            event.stopPropagation();
            toggleFavorite(entry.path);
          },
        },
        [icon("star")],
      ),
      entry.dir && !IS_ANDROID && !remoteOf(entry.path)
        ? el(
            "button.row-action",
            {
              type: "button",
              title: "터미널에서 이 폴더로 이동(cd)",
              onclick: (event) => {
                event.stopPropagation();
                terminal.cd(entry.path);
              },
            },
            [icon("terminal")],
          )
        : null,
    ],
  );
  return node;
}

function treeRows(dir, depth, out) {
  for (const entry of children.get(dir) || []) {
    out.push(row(entry, depth));
    if (entry.dir && expanded.has(entry.path)) treeRows(entry.path, depth + 1, out);
  }
  return out;
}

/** 탐색기 머리 둘째 줄: 지나온 위치, 맨 위 폴더면 어디 저장소인지 */
function rootPlace() {
  if (isUri(root)) return { trail: docfiles.docTrail(root), home: "고른 폴더" };
  if (github.isGithub(root)) return { trail: github.githubTrail(root), home: "읽기 전용" };
  return { trail: root, home: root };
}

function header() {
  const name = basename(root) || root;
  const { trail, home } = rootPlace();
  const place = trail === name ? home : trail;
  return el("div.ex-head", {}, [
    el("div.ex-root", { title: root }, [el("strong", {}, name), el("span", {}, place)]),
    el("div.ex-tools", {}, [
      iconButton("up", "상위 폴더", () => dirname(root) && setRoot(dirname(root))),
      IS_ANDROID
        ? iconButton("fileText", "파일 열기 — 휴대폰·구글 드라이브·원드라이브 등", openWithDialog)
        : null,
      iconButton("open", "폴더 열기", async () => {
        if (IS_ANDROID) return openFolderPicker();
        const picked = await openDialog({ directory: true, defaultPath: root });
        if (picked) setRoot(picked);
      }),
      IS_ANDROID
        ? iconButton("drive", "저장 위치 — 최근 연 폴더·파일, 휴대폰 전체", async (event) => {
            const anchor = event.currentTarget;
            menuAt(anchor, await androidPlaces());
          })
        : iconButton("drive", "드라이브", async (event) => {
            const anchor = event.currentTarget;
            const drives = await api.listDrives();
            menuAt(anchor, [
              ...drives.map((drive) => ({
                label: `${drive.label} (${drive.root.slice(0, 2)})`,
                icon: /google drive|mybox|dropbox|onedrive|icloud/i.test(drive.label)
                  ? "cloud"
                  : "drive",
                action: () => setRoot(drive.root),
              })),
              ...githubPlaces(homeDir),
            ]);
          }),
      IS_ANDROID
        ? null
        : iconButton("crosshair", "터미널 현재 폴더를 루트로 열기", () => {
            const cwd = terminal.cwd();
            if (cwd) setRoot(cwd);
            else toast("열린 터미널이 없어요");
          }),
      iconButton("refresh", "새로고침", refresh),
    ]),
  ]);
}

/* ── 즐겨찾기: 폴더는 탐색기 맨 위로, 파일은 바로 열기. 끌어서 순서를 바꾼다 ── */

let dragging = null;

async function openFavorite(path) {
  const kind = await api.pathKind(path).catch((error) => {
    if (connectionLost(path, error)) lostToast(path, (next) => openFavorite(next));
    else toast(`열지 못했어요 — ${errorText(error)}`, { tone: "danger" });
    return null;
  });
  if (!kind) return;
  if (kind === "dir") setRoot(path);
  else if (kind === "file") openPath(path);
  else toast("찾을 수 없는 경로예요. 삭제됐거나 옮겨졌어요");
}

function favoriteMenu(path, event) {
  event.preventDefault();
  menu(
    [
      extname(path)
        ? null
        : {
            label: "터미널에서 이 폴더로 이동(cd)",
            icon: "folderInput",
            desktop: true,
            action: () => terminal.cd(path),
          },
      {
        label: "파일 탐색기에서 보기",
        icon: "folder",
        desktop: true,
        action: () => api.revealPath(path),
      },
      { label: "경로 복사", icon: "copy", action: () => navigator.clipboard.writeText(path) },
      "-",
      { label: "즐겨찾기에서 제거", icon: "star", action: () => toggleFavorite(path) },
    ].filter(Boolean),
    event.clientX,
    event.clientY,
  );
}

function favoriteRow(path) {
  const name = basename(path) || path;
  return el(
    "div.fav",
    {
      title: `${path}\n드래그해 순서를 바꿀 수 있어요`,
      draggable: true,
      onclick: () => openFavorite(path),
      oncontextmenu: (event) => favoriteMenu(path, event),
      ondragstart: (event) => {
        dragging = path;
        event.dataTransfer.effectAllowed = "move";
      },
      ondragover: (event) => {
        if (!dragging) return;
        event.preventDefault();
        event.currentTarget.classList.add("drop-before");
      },
      ondragleave: (event) => event.currentTarget.classList.remove("drop-before"),
      ondrop: (event) => {
        event.preventDefault();
        event.currentTarget.classList.remove("drop-before");
        if (dragging && dragging !== path) moveFavorite(dragging, path);
        dragging = null;
      },
      ondragend: () => (dragging = null),
    },
    [
      icon(extname(name) ? fileIcon({ name }) : "folder"),
      el("span.fav-name", {}, name),
      el("span.fav-where", {}, basename(dirname(path))),
    ],
  );
}

function favoritesBlock() {
  return el("section.ex-favorites", {}, [
    el("div.fav-head", {}, [icon("star"), el("span", {}, "즐겨찾기")]),
    settings.favorites.length
      ? el("div.fav-list", {}, settings.favorites.map(favoriteRow))
      : el("p.fav-empty", {}, "탐색기 줄의 ☆를 누르거나 폴더·파일·탭을 오른쪽 클릭해 넣어요"),
  ]);
}

function searchBox() {
  const input = el("input.field.search", {
    placeholder: "파일 이름 찾기 (하위 폴더까지)",
    value: query,
    spellcheck: false,
  });
  let timer = 0;
  input.addEventListener("input", () => {
    clearTimeout(timer);
    timer = setTimeout(() => runSearch(input.value), 250);
  });
  input.addEventListener("keydown", (event) => {
    if (event.key === "Escape") {
      input.value = "";
      runSearch("");
    }
    if (event.key === "Enter" && results[0]) onRowClick(results[0]);
  });
  return input;
}

/** 깃허브 앱을 어느 저장소에도 설치하지 않으면 목록이 비어 있다 — 왜 비었는지와 갈 곳을 보여 준다 */
function githubEmpty() {
  if (root !== github.GITHUB_ROOT || children.get(root)?.length !== 0) return null;
  return el("div.ex-ask", {}, [
    el(
      "p",
      {},
      "볼 수 있는 레포가 없어요. 깃허브에서 코단스에 보여 줄 레포를 선택해 주세요.",
    ),
    el("div.ex-ask-actions", {}, [
      el(
        "button.btn.primary",
        { type: "button", onclick: () => openLink(github.INSTALL_URL) },
        "레포 선택하기",
      ),
      el("button.btn", { type: "button", onclick: refresh }, "다시 보기"),
    ]),
  ]);
}

function render() {
  const focused =
    document.activeElement?.classList.contains("search") && host.contains(document.activeElement);
  const list = el("div.ex-tree", {}, githubEmpty() || treeRows(root, 0, []));
  setChildren(host, header(), favoritesBlock(), searchBox(), list);
  if (focused) host.querySelector(".search").focus();
  if (query) renderResults(false);
}

function renderResults(loading) {
  const list = host.querySelector(".ex-tree");
  if (loading) {
    list.replaceChildren(el("p.ex-note", {}, "찾는 중…"));
    return;
  }
  const base = joinPath(root, "");
  const where = (entry) => {
    if (isUri(entry.path)) return docfiles.docTrail(dirname(entry.path));
    if (github.isGithub(entry.path)) return github.githubTrail(dirname(entry.path));
    return dirname(entry.path).slice(base.length) || ".";
  };
  list.replaceChildren(
    ...(results.length
      ? results.map((entry) => row(entry, 0, where(entry)))
      : [el("p.ex-note", {}, "맞는 이름이 없어요")]),
  );
}

/** 최근 목록 한 줄(탐색기 줄 모양). 권한이 사라진 항목은 흐리게 「다시 골라 주세요」 */
const recentRow = (item) =>
  el(`div.ex-row${item.hint ? ".dim" : ""}`, { style: "--depth:0", onclick: item.action }, [
    el("span.twisty"),
    icon(item.icon),
    el("span.ex-name", {}, item.label),
    item.hint ? el("span.ex-detail", {}, item.hint) : null,
  ]);

/** 안드로이드 첫 화면: 파일 선택 창으로 폴더·파일을 고르거나 최근 것을 연다. 「모든 파일 접근」을 허용했으면 휴대폰 전체 */
async function androidHome() {
  const access = await api.android.storageAccess();
  if (access.granted) return access.root;
  const recents = await recentPlaces();
  setChildren(
    host,
    el("div.ex-ask", {}, [
      el("p", {}, "폴더나 파일을 고르면 열려요. 구글 드라이브·원드라이브도 파일 선택 창의 메뉴에 있어요."),
      el("div.ex-ask-actions", {}, [
        el("button.btn.primary", { type: "button", onclick: openFolderPicker }, "폴더 열기"),
        el("button.btn", { type: "button", onclick: openWithDialog }, "파일 열기"),
        el(
          "button.btn",
          { type: "button", onclick: api.android.requestStorage },
          "휴대폰 전체 둘러보기",
        ),
      ]),
    ]),
    recents.length ? el("div.ex-tree", {}, recents.map(recentRow)) : null,
  );
  return null;
}

export async function initExplorer() {
  const kind = settings.explorerRoot
    ? await api.pathKind(settings.explorerRoot).catch(() => null)
    : null;
  const saved = kind === "dir" ? settings.explorerRoot : null;
  let start = saved;
  if (IS_ANDROID && !remoteOf(saved)) {
    const home = await androidHome();
    if (!home) {
      // 설정 화면에서 「모든 파일 접근」을 허용하고 돌아오면 휴대폰 전체로 연다. 그사이 폴더를 골랐으면 그만 본다
      const retry = async () => {
        if (root) return document.removeEventListener("visibilitychange", retry);
        if (document.visibilityState !== "visible") return;
        if (!(await api.android.storageAccess()).granted) return;
        document.removeEventListener("visibilitychange", retry);
        initExplorer();
      };
      document.addEventListener("visibilitychange", retry);
      return;
    }
    start ||= home;
  }
  await setRoot(start || (await homeDir()));
}
