// 코단스 — 왼쪽 탐색기: 폴더 나무, 이름 검색, 즐겨찾기, 터미널 경로 보내기, 파일 조작. 안드로이드는 구글 드라이브 로그인과 파일 선택 창으로 고른 폴더·파일(구글 드라이브 등 포함)과 최근 목록,
// 「모든 파일 접근」을 허용하면 휴대폰 저장공간. 깃허브는 PC·휴대폰 모두 읽기 전용으로 (2026-12-04, 깃허브 12-07, 파일 선택 창 12-10, 드라이브 로그인 12-23)
import { homeDir } from "@tauri-apps/api/path";
import { open as openDialog } from "@tauri-apps/plugin-dialog";
import {
  api,
  basename,
  dirname,
  errorText,
  extname,
  folderAbove,
  isPhoneRoot,
  joinPath,
  remoteOf,
  trailOf,
} from "./api.js";
import { IS_ANDROID, RUNNABLE_EXT, isUri, openLink } from "./platform.js";
import * as docfiles from "./docfiles.js";
import * as drive from "./drive.js";
import { isGithubAddress, looksLikePath, readPathInput } from "./pathinput.js";
import { PLACES, isPlaces } from "./places.js";
import * as github from "./github.js";
import { settings, setSetting, pushRecentFolder } from "./store.js";
import {
  canViewOffice,
  closeDoc,
  docs,
  officeInside,
  openPath,
  openWithDialog,
  renderTabs,
} from "./docs.js";
import {
  isFavorite,
  isGroup,
  toggleFavorite,
  moveFavorite,
  renameFavorite,
  favoriteTree,
  favoriteCount,
  groupChoices,
  createGroup,
  renameGroup,
  removeGroup,
  toggleGroup,
  setAlias,
  addToGroup,
  DRIVE_GROUP,
} from "./favorites.js";
import {
  el,
  icon,
  iconButton,
  menu,
  menuAt,
  toast,
  promptDialog,
  confirmDialog,
  pathText,
  setChildren,
} from "./ui.js";
import { connectionLost, connectPlace, lostToast } from "./reconnect.js";
import { printPath } from "./print/entry.js";
import { isPrintable } from "./print/source.js";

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
let revealing = null;
const expanded = new Set();
const children = new Map();
/** 읽지 못한 폴더와 그 이유 — 알림이 사라진 뒤에도 빈 폴더로 보이지 않게 그 자리에 둔다 */
const failed = new Map();
/** 처음 펼쳐 목록을 받는 중인 폴더 */
const loading = new Set();
let query = "";
let results = [];
/** 검색칸에 경로를 쳤을 때 보일 것: { target: 이동할 곳, github, entries, note }. 이름으로 찾는 중이면 null */
let pathView = null;
let searchToken = 0;
/** 지금 화면의 결과가 어느 글자의 것인지. 다 찾기 전의 결과로 Enter가 먹지 않게 한다 */
let answered = "";

export function setTerminalBridge(bridge) {
  Object.assign(terminal, bridge);
}

export function currentFolder() {
  if (!selected) return root;
  return selectedIsDir ? selected : dirname(selected);
}

/* ── 목록 불러오기 ── */

async function load(dir) {
  failed.delete(dir);
  try {
    children.set(dir, await api.listDir(dir));
  } catch (error) {
    children.set(dir, []);
    if (connectionLost(dir, error)) lostToast(dir, (next) => setRoot(next));
    else if (await gone(dir, error)) forget(dir);
    else failed.set(dir, errorText(error));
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
  toast(`「${basename(dir)}」 폴더를 찾을 수 없어 상위 폴더 표시`);
  if (parent && parent !== dir) setRoot(parent);
}

/* ── 안드로이드 저장 위치(고른 폴더·파일, 휴대폰 저장공간)·깃허브(읽기 전용) ── */

/** 처음이거나 연결이 풀렸으면 깃허브 코드 입력을 거쳐 그 자리를 연다 */
async function openPlace(path) {
  const next = await connectPlace(path);
  if (next) await setRoot(next);
}

/** 깃허브 주소가 가리키는 저장소·폴더를 탐색기에 열고, 파일 주소면 그 파일까지 연다 */
async function openGithubAddress(text) {
  const { path, dir } = await github.openAddress(text);
  await setRoot(dir ? path : dirname(path));
  if (!dir) await openPath(path);
}

async function askGithubAddress() {
  const text = await promptDialog(
    "깃허브 주소로 열기",
    "",
    "https://github.com/소유자/저장소",
    "열기",
  );
  if (!text) return;
  await openGithubAddress(text).catch((error) => toast(errorText(error), { tone: "danger" }));
}

const openGithub = () =>
  github.isConnected() ? openPlace(github.GITHUB_ROOT) : setRoot(github.GITHUB_ROOT);

/** 탐색기 「저장 위치」 메뉴 끝에 붙는 깃허브 항목 */
function githubPlaces(fallback) {
  if (!github.isAvailable()) return [];
  return [
    "-",
    { label: "깃허브 — 읽기 전용", icon: "cloud", action: openGithub },
    github.isConnected()
      ? { label: "깃허브 주소로 열기", icon: "link", action: askGithubAddress }
      : null,
    github.isConnected()
      ? {
          label: "깃허브 연결 해제",
          icon: "close",
          action: async () => {
            await github.disconnect();
            if (github.isGithub(root)) await setRoot(await fallback());
            toast("깃허브 연결 해제 완료");
          },
        }
      : null,
  ].filter(Boolean);
}

/** 안드로이드는 휴대폰 맨 위·Download·드라이브 맨 위를 고르지 못하게 막는다. 그 화면에서 그냥 돌아온 사람에게 한 번 알린다 */
let pickerHintShown = false;

async function openFolderPicker(near) {
  const picked = await api.android.pickFolder(near);
  if (!picked) {
    if (!pickerHintShown) {
      pickerHintShown = true;
      toast(
        "휴대폰과 드라이브의 최상위 폴더, Download, 내 드라이브는 전체를 선택할 수 없습니다. 그 안의 하위 폴더를 선택해야 합니다",
        { duration: 9000 },
      );
    }
    return null;
  }
  favGranted = await docfiles.grantedSet().catch(() => favGranted);
  if (!isPhoneRoot(picked)) pushRecentFolder(picked);
  // 구글 드라이브 폴더는 「구글 드라이브」 묶음에 모아 드라이브 맨 위처럼 쓰게 한다
  if (drive.isDriveFolder(picked)) addToGroup(picked, DRIVE_GROUP, "구글 드라이브");
  await setRoot(picked);
  return picked;
}

/** 파일 하나만 골라 연 문서를 폴더째 다시 연다. 고른 폴더 안의 같은 이름 문서로 이어 준다 */
async function reopenInFolder(doc) {
  const picked = await openFolderPicker(doc.path);
  if (!picked) return;
  const found = (await api.searchFiles(picked, doc.name)).find(
    (entry) => !entry.dir && basename(entry.path) === doc.name,
  );
  if (!found) {
    toast(`선택한 폴더에 「${doc.name}」 파일이 없습니다. 문서가 있는 폴더를 선택해야 합니다`);
    return;
  }
  await openPath(found.path);
  // 이미지 없이 열렸던 탭은 닫는다. 저장 안 한 글이 있으면 남긴다
  if (!doc.dirty && found.path !== doc.path) await closeDoc(doc);
}

document.addEventListener("open-doc-folder", (event) => {
  reopenInFolder(event.detail).catch((error) =>
    toast(`폴더 열기 실패 — ${errorText(error)}`, { tone: "danger" }),
  );
});

/** 최근 연 폴더·파일 한 줄. 권한이 사라졌으면 「다시 골라 주세요」를 달고, 누르면 그 자리에서 파일 선택 창을 연다 */
function recentPlace(path, dir, granted) {
  const ok = docfiles.hasAccess(path, granted);
  const open = (target) => (dir ? setRoot(target) : openPath(target));
  return {
    label: basename(path),
    icon: dir ? "folder" : fileIcon({ name: basename(path) }),
    hint: ok ? null : "다시 선택 필요",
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
      .filter((path) => !github.isGithub(path))
      .slice(0, 6)
      .map((path) => recentPlace(path, false, granted)),
  ];
}

/** 깃허브 연결을 끊었을 때 돌아갈 곳: 휴대폰 저장공간을 허용했으면 그 맨 위, 아니면 최근 폴더 */
async function androidFallback() {
  const access = await api.android.storageAccess();
  return access.granted ? access.root : settings.recentFolders[0] || access.root;
}

/** 구글 드라이브 로그인: 한 번 로그인하면 내 드라이브·공유 문서함·컴퓨터를 폴더 고르기 없이 쓴다 */
async function openDrive() {
  if (drive.isConnected()) return setRoot(drive.DRIVE_ROOT);
  await openPlace(drive.DRIVE_ROOT);
}

async function leaveDrive() {
  await drive.disconnect();
  if (drive.isDrive(root)) await setRoot(PLACES);
  else refresh();
  toast("구글 드라이브 연결 해제 완료");
}

function drivePlaces() {
  if (!drive.LOGIN_READY) return [];
  if (!drive.isConnected()) {
    return ["-", { label: "구글 드라이브 로그인", icon: "cloud", action: openDrive }];
  }
  const hint = drive.accountName();
  return [
    "-",
    { label: "구글 드라이브", icon: "cloud", hint, action: openDrive },
    { label: "구글 드라이브 연결 해제", icon: "close", action: leaveDrive },
  ];
}

async function androidPlaces() {
  const recents = await recentPlaces();
  return [
    { label: "모든 저장 위치", icon: "drive", action: () => setRoot(PLACES) },
    { label: "파일 열기", icon: "fileText", action: openWithDialog },
    { label: "폴더 열기", icon: "open", action: () => openFolderPicker() },
    {
      label: "휴대폰 저장공간",
      icon: "phone",
      hint: "모든 파일 접근",
      action: async () => {
        const access = await api.android.storageAccess();
        if (access.granted) setRoot(access.root);
        else api.android.requestStorage();
      },
    },
    ...drivePlaces(),
    ...(recents.length ? ["-", ...recents] : []),
    ...githubPlaces(androidFallback),
  ];
}

export async function setRoot(path) {
  root = path.replace(/[\\/]+$/, "") || path;
  if (/^[A-Za-z]:$/.test(root)) root += "\\";
  // 주소를 받는 화면은 다음에 켤 때 다시 열지 않는다
  if (root !== github.GITHUB_ROOT || github.isConnected()) setSetting("explorerRoot", root);
  if (isUri(root)) pushRecentFolder(root);
  expanded.clear();
  children.clear();
  loading.clear();
  selected = null;
  query = "";
  pathView = null;
  searchToken++;
  if (remoteOf(root)) {
    loading.add(root);
    render();
  }
  await load(root);
  loading.delete(root);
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
  revealing = path;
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
  // 폴더를 읽는 사이 다른 문서로 넘어갔으면 나중 것만 표시한다
  if (revealing !== path) return;
  selected = path;
  render();
  host.querySelector(".ex-row.selected")?.scrollIntoView({ block: "nearest" });
}

/* ── 검색과 경로 이동 ── */

const sameName = (a, b) => a.normalize("NFC").toLowerCase() === b.normalize("NFC").toLowerCase();

const startsLike = (name, part) =>
  name.normalize("NFC").toLowerCase().startsWith(part.normalize("NFC").toLowerCase());

const missing = (path) => ({ entries: [], note: `찾을 수 없는 경로 — ${path}` });

/** 구글 드라이브·깃허브는 주소에 이름이 없어, 이름을 한 단계씩 따라 내려간다 */
async function walkNames(base, text) {
  const names = text.split(/[\\/]+/).filter(Boolean);
  let path = base;
  for (const [index, name] of names.entries()) {
    const entries = await api.listDir(path);
    const next = entries.find((entry) => sameName(entry.name, name));
    if (!next) {
      const near = index === names.length - 1 && entries.filter((e) => startsLike(e.name, name));
      return near?.length ? { entries: near } : missing(text);
    }
    if (!next.dir) return { entries: [next] };
    path = next.path;
  }
  return { target: path, entries: await api.listDir(path) };
}

/** 경로가 가리키는 폴더와 그 안. 아직 다 치지 않은 경로면 마지막 이름으로 이어지는 것들 */
async function viewPath(text) {
  if (isGithubAddress(text)) return { target: text, github: true, entries: [] };

  // PC에서 복사한 「G:\내 드라이브\…」를 휴대폰에 붙여 넣어도 로그인한 드라이브에서 찾는다
  const inDrive =
    IS_ANDROID && drive.isConnected() && text.match(/^(?:[a-z]:)?[\\/]*내 드라이브([\\/].*)?$/i);
  if (inDrive) return walkNames(drive.DRIVE_ROOT, inDrive[1] || "");

  const home = await homeDir().catch(() => "");
  const readings = readPathInput(text, home);
  if (remoteOf(root) && !readings.some((reading) => reading.absolute)) return walkNames(root, text);

  const paths = readings.map(({ path, absolute }) => (absolute ? path : joinPath(root, path)));
  for (const path of paths) {
    const kind = await api.pathKind(path).catch(() => null);
    if (kind === "dir") return { target: path, entries: await api.listDir(path) };
    if (kind === "file") return { entries: [{ name: basename(path), path, dir: false }] };
  }

  const above = dirname(paths[0]);
  if (!above || (await api.pathKind(above).catch(() => null)) !== "dir") return missing(paths[0]);
  const last = basename(paths[0]);
  const near = (await api.listDir(above)).filter((entry) => startsLike(entry.name, last));
  return near.length ? { entries: near } : missing(paths[0]);
}

/** 찾은 것을 화면에 보인다. 그사이 다른 글자를 쳤으면 false */
async function runSearch(text) {
  query = text.trim();
  const token = ++searchToken;
  if (!query) {
    pathView = null;
    answered = "";
    render();
    return false;
  }
  const isPath = looksLikePath(query);
  if (!isPath || !pathView) renderResults(true);
  const view = isPath
    ? await viewPath(query).catch((error) => ({ entries: [], note: errorText(error) }))
    : null;
  const found = isPath ? [] : await api.searchFiles(root, query);
  if (token !== searchToken) return false;
  pathView = view;
  results = found;
  answered = query;
  renderResults(false);
  return true;
}

function goToPath() {
  const { target, github: isAddress } = pathView;
  if (!isAddress) return setRoot(target);
  return openGithubAddress(target).catch((error) => toast(errorText(error), { tone: "danger" }));
}

async function submitSearch(text) {
  if (answered !== text.trim() && !(await runSearch(text))) return;
  if (pathView?.target) return goToPath();
  const entries = pathView ? pathView.entries : results;
  // 치던 경로에 이어지는 것이 여럿이면 어느 것인지 고르게 둔다
  if (entries.length && (!pathView || entries.length === 1)) onRowClick(entries[0]);
}

/** 이름으로 찾은 폴더를 나무에서 펼쳐 보인다 */
async function showFolder(path) {
  if (!chainTo(path)) return setRoot(path);
  query = "";
  pathView = null;
  searchToken++;
  await reveal(path);
  if (!expanded.has(path)) await toggleDir(path);
  host.querySelector(".ex-row.selected")?.scrollIntoView({ block: "nearest" });
}

/* ── 행 동작 ── */

function fileIcon(entry) {
  if (entry.dir) return "folder";
  const ext = extname(entry.name);
  if (ext === "md" || ext === "txt") return "fileText";
  if (IMAGE_EXT.has(ext)) return "fileImage";
  return CODE_EXT.has(ext) ? "fileCode" : "file";
}

/** 저장 위치 모음의 줄: 로그인·권한이 먼저 필요한 곳은 그 화면부터 연다 */
async function openEntryPlace(entry) {
  if (entry.denied) return api.android.requestStorage();
  if (drive.isDrive(entry.path)) return openDrive();
  return openGithub();
}

async function toggleDir(path) {
  if (expanded.has(path)) {
    expanded.delete(path);
  } else {
    expanded.add(path);
    // 구글 드라이브처럼 느린 곳은 받는 동안에도 눌렸다는 것이 보여야 한다
    if (!children.has(path)) loading.add(path);
    render();
    await load(path);
    loading.delete(path);
  }
  render();
}

function onRowClick(entry) {
  if (entry.login || entry.denied) return openEntryPlace(entry);
  if (entry.dir && query) return pathView ? setRoot(entry.path) : showFolder(entry.path);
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
    toast(`생성 실패 — ${errorText(error)}`, { tone: "danger" });
  }
}

// 휴대폰의 드라이브·고른 폴더는 지우거나 이름을 바꾸고 나면 옛 주소의 윗폴더를 알 수 없다.
// 그래서 다시 읽을 폴더를 먼저 적어 둔다
async function renameEntry(entry) {
  const name = await promptDialog("이름 변경", entry.name, "", "변경", {
    stemOnly: !entry.dir,
  });
  if (!name || name === entry.name) return;
  const folder = dirname(entry.path);
  try {
    const target = await api.renamePath(entry.path, joinPath(folder, name));
    renameFavorite(entry.path, target);
    for (const doc of docs.filter(
      (item) => item.path?.toLowerCase() === entry.path.toLowerCase(),
    )) {
      doc.path = target;
      doc.name = name;
    }
    renderTabs();
    await load(folder);
    selected = target;
    render();
  } catch (error) {
    toast(`이름 변경 실패 — ${errorText(error)}`, { tone: "danger" });
  }
}

async function trashEntry(entry) {
  const ok = await confirmDialog(entry.dir ? "폴더 삭제" : "파일 삭제", "", "삭제", {
    danger: true,
    subject: entry.name,
    place: "휴지통으로 이동",
  });
  if (!ok) return;
  const folder = dirname(entry.path);
  try {
    await api.trashPath(entry.path);
    await load(folder);
    render();
  } catch (error) {
    toast(`이동 실패 — ${errorText(error)}`, { tone: "danger" });
  }
}

document.addEventListener("favorites-changed", () => render());
refreshFavGranted();
// 로그인 없이 보는 깃허브는 볼 수 있는 횟수가 적어 저절로 다시 읽지 않는다
window.addEventListener("focus", () => {
  if (!query && !(github.isGithub(root) && !github.isConnected())) refresh();
  refreshFavGranted();
});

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
  if (drive.isDrive(entry.path)) {
    return {
      label: "드라이브 링크 복사",
      icon: "copy",
      action: () => navigator.clipboard.writeText(drive.driveWebLink(entry.path)),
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
        canViewOffice(entry.path) && !officeInside()
          ? {
              label: "코단스에서 보기",
              icon: "book",
              action: () => openPath(entry.path, { inside: true }),
            }
          : null,
        favoriteItem(entry.path),
        {
          label: "기본 프로그램으로 열기",
          icon: "external",
          desktop: true,
          action: () => api.openDefault(entry.path),
        },
        isPrintable(entry.name) && !drive.isGoogleDoc(entry.path)
          ? { label: "인쇄", icon: "printer", action: () => printPath(entry.path) }
          : null,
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
              label: "삭제",
              icon: "trash",
              danger: true,
              desktop: !drive.isDrive(entry.path),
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
        if (entry.login || entry.denied) return;
        selected = entry.path;
        selectedIsDir = entry.dir;
        render();
        rowMenu(entry, event.clientX, event.clientY);
      },
    },
    [
      el("span.twisty", {}, entry.dir ? icon(isOpen ? "chevronDown" : "chevronRight") : null),
      icon(entry.icon || fileIcon(entry)),
      el("span.ex-name", {}, entry.name),
      detail ? el("span.ex-detail", {}, pathText(detail)) : null,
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
  if (failed.has(dir)) {
    const why = `폴더 읽기 실패 — ${failed.get(dir)}`;
    out.push(el("p.ex-note.danger", { style: `--depth:${depth}` }, why));
  }
  if (loading.has(dir)) {
    out.push(el("p.ex-note", { style: `--depth:${depth}` }, "불러오는 중…"));
  }
  let section = null;
  for (const entry of children.get(dir) || []) {
    if (entry.section && entry.section !== section) {
      section = entry.section;
      out.push(el("h3.ex-section", {}, [section, entry.note ? el("span", {}, entry.note) : null]));
    }
    out.push(row(entry, depth, entry.denied ? "허용 필요" : null));
    if (entry.dir && expanded.has(entry.path)) treeRows(entry.path, depth + 1, out);
  }
  return out;
}

/** 탐색기 머리 둘째 줄: 지나온 위치, 맨 위 폴더면 어디 저장소인지 */
function rootPlace() {
  if (isPlaces(root)) return { trail: "구글 드라이브 · 휴대폰 · 깃허브", home: "" };
  if (isUri(root)) return { trail: docfiles.docTrail(root), home: "선택한 폴더" };
  if (drive.isDrive(root)) return { trail: drive.driveTrail(root), home: drive.accountName() };
  if (github.isGithub(root)) return { trail: github.githubTrail(root), home: "읽기 전용" };
  if (isPhoneRoot(root)) return { trail: "내장 저장공간", home: "" };
  return { trail: root, home: root };
}

function header() {
  const name = isPhoneRoot(root) ? "휴대폰 저장공간" : basename(root) || root;
  const { trail, home } = rootPlace();
  const place = trail === name ? home : trail;
  return el("div.ex-head", {}, [
    el("div.ex-root", { title: root }, [el("strong", {}, name), el("span", {}, pathText(place))]),
    el("div.ex-tools", {}, [
      iconButton("up", "상위 폴더", () => folderAbove(root) && setRoot(folderAbove(root))),
      IS_ANDROID
        ? iconButton("fileText", "파일 열기 — 휴대폰·구글 드라이브·원드라이브 등", openWithDialog)
        : null,
      iconButton("open", "폴더 열기", async () => {
        if (IS_ANDROID) return openFolderPicker();
        const picked = await openDialog({ directory: true, defaultPath: root });
        if (picked) setRoot(picked);
      }),
      IS_ANDROID
        ? iconButton(
            "drive",
            "저장 위치 — 구글 드라이브·휴대폰·깃허브, 최근 연 폴더·파일",
            async (event) => {
              const anchor = event.currentTarget;
              menuAt(anchor, await androidPlaces());
            },
          )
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
            else toast("열린 터미널 없음");
          }),
      iconButton("refresh", "새로고침", () => {
        github.forgetTrees();
        refresh();
      }),
    ]),
  ]);
}

/* ── 즐겨찾기: 폴더는 탐색기 맨 위로, 파일은 바로 열기. 끌어서 순서를 바꾼다 ── */

// 화면의 즐겨찾기 줄이 가리키는 칸: 항목은 { path }, 묶음은 { id }
const favTargets = new WeakMap();
let favGranted = null;

/** 안드로이드에서 고른 폴더는 권한이 풀릴 수 있어, 즐겨찾기를 그릴 때 한 번 읽어 둔다 */
function refreshFavGranted() {
  if (!IS_ANDROID) return;
  docfiles
    .grantedSet()
    .then((set) => {
      favGranted = set;
      render();
    })
    .catch(() => {});
}

async function openFavorite(path) {
  if (IS_ANDROID && isUri(path) && favGranted && !docfiles.hasAccess(path, favGranted)) {
    const picked = await (extname(path) ? api.android.pickFile() : api.android.pickFolder());
    if (!picked) return;
    renameFavorite(path, picked);
    refreshFavGranted();
    path = picked;
  }
  const kind = await api.pathKind(path).catch((error) => {
    if (connectionLost(path, error)) lostToast(path, (next) => openFavorite(next));
    else toast(`열기 실패 — ${errorText(error)}`, { tone: "danger" });
    return null;
  });
  if (!kind) return;
  if (kind === "dir") setRoot(path);
  else if (kind === "file") openPath(path);
  else toast("찾을 수 없는 경로 · 삭제 또는 이동됨");
}

/** 「묶음으로 옮기기」 하위 목록. 묶음을 옮길 때는 자기와 그 안의 묶음을 뺀다 */
function moveTargets(what, event) {
  const choices = groupChoices(what.id || null).map((choice) => ({
    label: `${"\u3000".repeat(choice.depth)}${choice.name}`,
    icon: "folder",
    action: () => moveFavorite(what, { into: choice.id }),
  }));
  menu(
    [{ label: "최상위", icon: "up", action: () => moveFavorite(what) }, ...choices],
    event.clientX,
    event.clientY,
  );
}

async function askGroupName(title, initial = "") {
  const name = (await promptDialog(title, initial, "예: 업무, 구글 드라이브", "확인"))?.trim();
  return name || null;
}

async function newGroup(parentId = null) {
  const name = await askGroupName(parentId ? "하위 그룹 이름" : "새 그룹 이름");
  if (name) createGroup(name, parentId);
}

function favoriteMenu(node, event) {
  event.preventDefault();
  const { path } = node;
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
      isUri(path)
        ? null
        : { label: "경로 복사", icon: "copy", action: () => navigator.clipboard.writeText(path) },
      "-",
      {
        label: "즐겨찾기 이름 바꾸기",
        icon: "pencil",
        action: async () => {
          const alias = await promptDialog(
            "즐겨찾기 표시 이름 (비우면 원래 이름)",
            node.alias || basename(path),
            basename(path),
          );
          if (alias !== null) setAlias(path, alias.trim() === basename(path) ? "" : alias.trim());
        },
      },
      { label: "그룹으로 이동", icon: "folderInput", action: () => moveTargets({ path }, event) },
      { label: "즐겨찾기에서 제거", icon: "star", action: () => toggleFavorite(path) },
    ].filter(Boolean),
    event.clientX,
    event.clientY,
  );
}

function groupMenu(group, event) {
  event.preventDefault();
  menu(
    [
      { label: "하위 그룹 추가", icon: "folderPlus", action: () => newGroup(group.id) },
      {
        label: "그룹 이름 바꾸기",
        icon: "pencil",
        action: async () => {
          const name = await askGroupName("그룹 이름", group.name);
          if (name) renameGroup(group.id, name);
        },
      },
      {
        label: "그룹 이동",
        icon: "folderInput",
        action: () => moveTargets({ id: group.id }, event),
      },
      "-",
      {
        label: "그룹 해제 (항목은 유지)",
        icon: "trash",
        action: () => removeGroup(group.id),
      },
    ],
    event.clientX,
    event.clientY,
  );
}

/** 마우스 아래의 놓을 자리. 묶음 줄의 윗부분은 그 앞, 나머지는 그 안. 맨 위 제목 줄은 묶음 밖 맨 끝 */
function dropPlace(x, y) {
  const under = document.elementFromPoint(x, y);
  const row = under?.closest(".fav, .fav-head");
  if (!row) return null;
  if (row.matches(".fav-head")) return { row, mark: "drop-into", to: {} };
  const target = favTargets.get(row);
  const box = row.getBoundingClientRect();
  return target.id && y - box.top > box.height * 0.35
    ? { row, target, mark: "drop-into", to: { into: target.id } }
    : { row, target, mark: "drop-before", to: { before: target } };
}

/**
 * PC에서 끌어 옮기기. 파일을 창에 끌어다 여는 기능(dragDropEnabled)이 켜져 있으면
 * 윈도우에서는 웹의 dragover·drop이 오지 않아 포인터를 직접 따라간다
 */
function startFavDrag(event, moving) {
  if (event.pointerType !== "mouse" || event.button !== 0) return;
  const row = event.currentTarget;
  const start = [event.clientX, event.clientY];
  let dragging = false;
  let place = null;
  row.setPointerCapture(event.pointerId);

  const unmark = () => place?.row.classList.remove("drop-before", "drop-into");

  const onMove = ({ clientX, clientY }) => {
    dragging ||= Math.hypot(clientX - start[0], clientY - start[1]) > 5;
    if (!dragging) return;
    row.classList.add("dragging");
    unmark();
    place = dropPlace(clientX, clientY);
    place?.row.classList.add(place.mark);
  };

  const finish = (endEvent) => {
    row.removeEventListener("pointermove", onMove);
    row.removeEventListener("pointerup", finish);
    row.removeEventListener("pointercancel", finish);
    row.classList.remove("dragging");
    unmark();
    if (!dragging) return;
    // 끌고 나서 손을 떼는 것은 누른 것이 아니다
    const skipClick = (click) => click.stopPropagation();
    window.addEventListener("click", skipClick, true);
    setTimeout(() => window.removeEventListener("click", skipClick, true));
    if (endEvent.type === "pointerup" && place && place.row !== row) moveFavorite(moving, place.to);
  };

  row.addEventListener("pointermove", onMove);
  row.addEventListener("pointerup", finish);
  row.addEventListener("pointercancel", finish);
}

/** 끌어 옮길 수 있는 즐겨찾기 줄 */
function favRow(spec, target, props, children) {
  const row = el(
    spec,
    { ...props, onpointerdown: (event) => startFavDrag(event, target) },
    children,
  );
  favTargets.set(row, target);
  return row;
}
/** 즐겨찾기 줄 옆의 「어디에 있는지」. 휴대폰 맨 위는 내부 이름이 「0」이라 「휴대폰」으로 쓴다 */
function parentLabel(path) {
  const parent = dirname(path);
  if (!parent && isUri(path)) return docfiles.providerName(path);
  return isPhoneRoot(parent) ? "휴대폰" : basename(parent);
}

const indent = (depth) => ({ style: `padding-left: ${14 + depth * 16}px` });

function favoriteRow(node, depth) {
  const { path } = node;
  const name = basename(path) || path;
  const lost = IS_ANDROID && isUri(path) && favGranted && !docfiles.hasAccess(path, favGranted);
  return favRow(
    "div.fav",
    { path },
    {
      ...indent(depth),
      title: `${isUri(path) ? name : path}\n이동·이름 변경: ${IS_ANDROID ? "길게 누르기" : "드래그 또는 오른쪽 클릭"}`,
      onclick: () => openFavorite(path),
      oncontextmenu: (event) => favoriteMenu(node, event),
    },
    [
      icon(extname(name) ? fileIcon({ name }) : "folder"),
      el("span.fav-name", {}, node.alias || name),
      el("span.fav-where", {}, lost ? "다시 선택 필요" : node.alias ? name : parentLabel(path)),
    ],
  );
}

function groupRow(group, depth) {
  const count = favoriteCount(group);
  return favRow(
    "div.fav.fav-group",
    { id: group.id },
    {
      ...indent(depth),
      onclick: () => toggleGroup(group.id),
      oncontextmenu: (event) => groupMenu(group, event),
    },
    [
      el("span.twisty", {}, icon(group.open ? "chevronDown" : "chevronRight")),
      el("span.fav-name", {}, group.name),
      el("span.fav-where", {}, count ? `${count}` : "비어 있음"),
    ],
  );
}

function favoriteNodes(nodes, depth) {
  return nodes.flatMap((node) =>
    isGroup(node)
      ? [groupRow(node, depth), ...(node.open ? favoriteNodes(node.items, depth + 1) : [])]
      : [favoriteRow(node, depth)],
  );
}

function favoritesBlock() {
  const nodes = favoriteTree();
  return el("section.ex-favorites", {}, [
    el("div.fav-head", {}, [
      icon("star"),
      el("span", {}, "즐겨찾기"),
      iconButton("folderPlus", "새 그룹", () => newGroup(), "fav-add"),
    ]),
    nodes.length
      ? el("div.fav-list", {}, favoriteNodes(nodes, 0))
      : el(
          "p.fav-empty",
          {},
          IS_ANDROID ? "☆ 또는 길게 눌러 추가" : "☆ 또는 오른쪽 클릭 메뉴에서 추가",
        ),
  ]);
}

function searchBox() {
  const input = el("input.field.search", {
    placeholder: isPlaces(root) ? "폴더 경로로 이동" : "이름 검색 · 폴더 경로로 이동",
    "aria-label": "이름 검색 또는 폴더 경로로 이동",
    title: "이름은 하위 폴더까지 검색, 폴더 경로는 붙여넣으면 바로 이동",
    value: query,
    spellcheck: false,
    autocapitalize: "off",
    enterkeyhint: "go",
  });
  let timer = 0;
  input.addEventListener("input", () => {
    clearTimeout(timer);
    timer = setTimeout(() => runSearch(input.value), 250);
  });
  input.addEventListener("paste", () => {
    // 붙여 넣은 글자가 칸에 들어간 다음에 읽는다
    setTimeout(async () => {
      if (!looksLikePath(input.value)) return;
      clearTimeout(timer);
      if ((await runSearch(input.value)) && pathView?.target) goToPath();
    });
  });
  input.addEventListener("keydown", (event) => {
    if (event.isComposing) return;
    if (event.key === "Escape") {
      clearTimeout(timer);
      input.value = "";
      runSearch("");
    }
    if (event.key === "Enter") {
      clearTimeout(timer);
      submitSearch(input.value);
    }
    const next = pathView?.entries.find((entry) => entry.dir);
    if (
      event.key === "Tab" &&
      !event.shiftKey &&
      next &&
      !pathView.target &&
      !remoteOf(next.path)
    ) {
      event.preventDefault();
      input.value = joinPath(next.path, "");
      runSearch(input.value);
    }
  });
  return input;
}

/** 깃허브를 연결하지 않았으면 공개 저장소 주소를 받거나 내 깃허브를 연결한다 */
function githubGate() {
  const input = el("input.field", {
    inputmode: "url",
    placeholder: "https://github.com/소유자/저장소",
    "aria-label": "공개 저장소 주소",
    spellcheck: false,
    autocapitalize: "off",
  });
  const note = el("small", { role: "alert" });
  const open = async (text) => {
    note.textContent = "";
    if (!text.trim()) return input.focus();
    await openGithubAddress(text).catch((error) => (note.textContent = errorText(error)));
  };
  const submit = (event) => {
    event.preventDefault();
    open(input.value);
  };
  return el("div.ex-gate", {}, [
    el("form", { onsubmit: submit }, [
      el("h3", {}, "공개 저장소 열기"),
      el("p", {}, "깃허브 주소를 붙여넣으면 로그인 없이 열 수 있습니다."),
      input,
      note,
      el("button.btn.primary", { type: "submit" }, "열기"),
      el(
        "button.ex-gate-example",
        { type: "button", onclick: () => open("hansbridge/codhans") },
        "코단스 저장소 열기",
      ),
    ]),
    el("div.ex-gate-mine", {}, [
      el("p", {}, "비공개 저장소는 깃허브 로그인이 필요합니다."),
      el(
        "button.btn",
        { type: "button", onclick: () => openPlace(github.GITHUB_ROOT) },
        "내 깃허브 연결",
      ),
    ]),
  ]);
}

/** 깃허브 앱을 어느 저장소에도 설치하지 않으면 목록이 비어 있다 — 왜 비었는지와 갈 곳을 보여 준다 */
function githubEmpty() {
  if (root !== github.GITHUB_ROOT || children.get(root)?.length !== 0) return null;
  return el("div.ex-ask", {}, [
    el("p", {}, "볼 수 있는 레포가 없습니다. 깃허브에서 코단스에 허용할 레포를 선택해야 합니다."),
    el("div.ex-ask-actions", {}, [
      el(
        "button.btn.primary",
        { type: "button", onclick: () => openLink(github.INSTALL_URL) },
        "레포 선택",
      ),
      el("button.btn", { type: "button", onclick: refresh }, "새로고침"),
    ]),
  ]);
}

/** 지금 목록이 무엇을 보이는지. 같은 목록을 다시 그릴 때만 보던 자리를 지킨다 */
let shownList = "";

function render() {
  if (root === github.GITHUB_ROOT && !github.isConnected()) {
    setChildren(host, header(), githubGate());
    return;
  }
  const focused =
    document.activeElement?.classList.contains("search") && host.contains(document.activeElement);
  const list = el("div.ex-tree", {}, githubEmpty() || treeRows(root, 0, []));
  const key = `${root}\n${query}`;
  const places = [host, host.querySelector(".ex-tree")].map((node) => node?.scrollTop || 0);
  setChildren(host, header(), favoritesBlock(), searchBox(), list);
  if (focused) host.querySelector(".search").focus();
  if (query) renderResults(false);
  if (key === shownList) [host.scrollTop, list.scrollTop] = places;
  shownList = key;
}

function renderResults(searching) {
  const list = host.querySelector(".ex-tree");
  if (searching) {
    list.replaceChildren(el("p.ex-note", {}, "검색 중…"));
    return;
  }
  if (pathView) {
    list.replaceChildren(...pathRows());
    return;
  }
  const base = joinPath(root, "");
  const where = (entry) => {
    if (remoteOf(entry.path)) return trailOf(dirname(entry.path));
    return dirname(entry.path).slice(base.length) || ".";
  };
  list.replaceChildren(
    ...(results.length
      ? results.map((entry) => row(entry, 0, where(entry)))
      : [el("p.ex-note", {}, "일치하는 이름 없음")]),
  );
}

/** 경로를 친 결과: 이동할 폴더가 있으면 맨 위에, 그 아래에 안의 것들 */
function pathRows() {
  const { target, github: isAddress, entries, note } = pathView;
  const move =
    target &&
    el("button.ex-move", { type: "button", onclick: goToPath }, [
      icon("folderInput"),
      el("span", {}, isAddress ? "깃허브 주소 열기" : "이 폴더로 이동"),
      IS_ANDROID ? null : el("kbd", {}, "Enter"),
    ]);
  const rows = entries.map((entry) => row(entry, 0));
  return [move, ...rows, note ? el("p.ex-note", {}, note) : null].filter(Boolean);
}

/** 최근 목록 한 줄(탐색기 줄 모양). 권한이 사라진 항목은 흐리게 「다시 골라 주세요」 */
const recentRow = (item) =>
  el(`div.ex-row${item.hint ? ".dim" : ""}`, { style: "--depth:0", onclick: item.action }, [
    el("span.twisty"),
    icon(item.icon),
    el("span.ex-name", {}, item.label),
    item.hint ? el("span.ex-detail", {}, pathText(item.hint)) : null,
  ]);

/** 안드로이드 첫 화면: 파일 선택 창으로 폴더·파일을 고르거나 최근 것을 연다. 「모든 파일 접근」을 허용했으면 휴대폰 저장공간 */
async function androidHome() {
  const access = await api.android.storageAccess();
  if (access.granted) return access.root;
  const recents = await recentPlaces();
  setChildren(
    host,
    el("div.ex-ask", {}, [
      el(
        "p",
        {},
        "폴더나 파일을 선택하면 열립니다. 구글 드라이브·원드라이브는 파일 선택 창의 메뉴에 있습니다.",
      ),
      el("div.ex-ask-actions", {}, [
        el(
          "button.btn.primary",
          { type: "button", onclick: () => openFolderPicker() },
          "폴더 열기",
        ),
        el("button.btn", { type: "button", onclick: openWithDialog }, "파일 열기"),
        el(
          "button.btn",
          { type: "button", onclick: api.android.requestStorage },
          "휴대폰 저장공간 둘러보기",
        ),
        drive.LOGIN_READY
          ? el("button.btn", { type: "button", onclick: openDrive }, "구글 드라이브 로그인")
          : null,
        el("button.btn", { type: "button", onclick: openGithub }, "깃허브 열기"),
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
      // 설정 화면에서 「모든 파일 접근」을 허용하고 돌아오면 휴대폰 저장공간을 연다. 그사이 폴더를 골랐으면 그만 본다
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
