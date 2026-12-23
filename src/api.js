// 한스에디터 — 앱 안쪽(Rust) 명령 호출과 경로 도우미. 휴대폰 파일 선택 창으로 고른 파일·폴더(content://)는 docfiles.js로, 구글 드라이브 로그인(gdrive://)은 drive.js로, 깃허브(github://)는 github.js로 (2026-12-04, 깃허브 12-07, 파일 선택 창 12-10, 드라이브 12-23)
import { Channel, invoke } from "@tauri-apps/api/core";
import { getCurrentWebviewWindow } from "@tauri-apps/api/webviewWindow";
import * as docfiles from "./docfiles.js";
import * as drive from "./drive.js";
import * as github from "./github.js";
import { PLACES, isPlaces, listPlaces } from "./places.js";
import { IS_ANDROID, isUri, openLink } from "./platform.js";

/** 이 창에 온 것만 듣는다. 창이 여럿일 때 다른 창에 보낸 신호까지 받지 않게 */
export const listen = (event, handler) => getCurrentWebviewWindow().listen(event, handler);

const ed = (command, args = {}) => invoke(`plugin:ed|${command}`, args);

/** 다른 앱에서 받은 파일은 주소만으로 이름을 알 수 없어, 처음 받을 때 이름을 기억해 둔다 */
export const rememberName = docfiles.rememberName;

/* ── 내 컴퓨터·휴대폰 경로가 아닌 곳: 고른 파일·폴더(content://)·구글 드라이브(gdrive://)·깃허브(github://)는 주소 앞머리로 갈라 각자에게 묻는다 ── */

const REMOTES = [
  {
    owns: isUri,
    listDir: docfiles.listDir,
    readText: docfiles.readText,
    writeText: docfiles.writeText,
    readDataUrl: docfiles.readDataUrl,
    search: docfiles.search,
    fileMtimes: docfiles.fileMtimes,
    pathKind: docfiles.pathKind,
    createFile: (path) => docfiles.create(path, false),
    createDir: (path) => docfiles.create(path, true),
    rename: docfiles.rename,
    trash: docfiles.trash,
    name: docfiles.docName,
    parent: docfiles.docParent,
    previewUrl: docfiles.previewUrl,
    overlayPlace: docfiles.overlayPlace,
    resolveLink: docfiles.resolveLink,
    hasNeighbors: docfiles.hasNeighbors,
    trail: docfiles.docTrail,
  },
  {
    owns: drive.isDrive,
    listDir: drive.listDir,
    readText: drive.readText,
    writeText: drive.writeText,
    readDataUrl: drive.readDataUrl,
    search: (root, query, limit) => drive.search(query, limit),
    fileMtimes: drive.fileMtimes,
    pathKind: drive.pathKind,
    createFile: (path) => drive.create(path, false),
    createDir: (path) => drive.create(path, true),
    rename: drive.rename,
    trash: drive.trash,
    name: drive.driveName,
    parent: drive.driveParent,
    previewUrl: drive.previewUrl,
    overlayPlace: drive.overlayPlace,
    resolveLink: drive.resolveLink,
    hasNeighbors: drive.hasNeighbors,
    trail: drive.driveTrail,
  },
  {
    owns: github.isGithub,
    listDir: github.listDir,
    readText: github.readText,
    writeText: github.readOnly,
    readDataUrl: github.readDataUrl,
    search: github.search,
    fileMtimes: github.fileMtimes,
    pathKind: github.pathKind,
    createFile: github.readOnly,
    createDir: github.readOnly,
    rename: github.readOnly,
    trash: github.readOnly,
    name: github.githubName,
    parent: github.githubParent,
    resolveLink: github.resolveLink,
    trail: github.githubTrail,
  },
  {
    owns: isPlaces,
    listDir: listPlaces,
    pathKind: async () => "dir",
    search: async () => [],
    name: () => "저장 위치",
    parent: () => "",
    trail: () => "저장 위치",
  },
];

export const remoteOf = (path) => REMOTES.find((remote) => remote.owns(path));

/** 휴대폰·PC 파일과 인터넷 저장소 파일이 섞인 목록을 각자 물어 같은 순서로 돌려준다 */
async function fileMtimes(paths) {
  const groups = new Map();
  for (const path of paths) {
    const owner = remoteOf(path) || null;
    if (!groups.has(owner)) groups.set(owner, []);
    groups.get(owner).push(path);
  }
  const answers = new Map();
  await Promise.all(
    [...groups].map(async ([owner, list]) => {
      const times = owner
        ? await owner.fileMtimes(list)
        : await invoke("file_mtimes", { paths: list });
      list.forEach((path, index) => answers.set(path, times[index]));
    }),
  );
  return paths.map((path) => answers.get(path));
}

const overlayPlace = (path) => remoteOf(path)?.overlayPlace?.(path) || path;

/** 링크는 늘 / 로 적힌다. 윈도우 경로 옆에 붙일 때만 \ 로 바꾼다 */
const nativeSlashes = (path, link) => (path.startsWith("/") ? link : link.replace(/\//g, "\\"));

/**
 * 미리보기 서버로 보여 줄 수 있는가(옆 이미지·CSS까지 나온다). PC·휴대폰 안 경로와, 폴더째 고른 문서, 구글 드라이브 문서가 그렇다.
 * 파일 하나만 고른 문서와 깃허브 문서는 본문만 보인다
 */
export const isServed = (path) =>
  Boolean(path) && (!remoteOf(path) || Boolean(remoteOf(path).hasNeighbors?.(path)));

export const api = {
  startupPaths: () => invoke("startup_paths"),
  showMain: () => invoke("show_main"),
  openWorkroom: () => invoke("open_workroom"),
  agentSessionsLive: () => invoke("agent_sessions_live"),
  agentSessionUnlink: (session, restore = false) => invoke("agent_session_unlink", { session, restore }),
  readText: (path, encoding = null) =>
    remoteOf(path)
      ? remoteOf(path).readText(path, encoding)
      : invoke("read_text", { path, encoding }),
  writeText: (path, text, encoding) =>
    remoteOf(path)
      ? remoteOf(path).writeText(path, text, encoding)
      : invoke("write_text", { path, text, encoding }),
  /** 그림처럼 글자가 아닌 파일을 화면에 바로 그릴 data 주소로 (고른 파일·깃허브) */
  readDataUrl: (path) => remoteOf(path).readDataUrl(path),
  listDir: (path) => (remoteOf(path) ? remoteOf(path).listDir(path) : invoke("list_dir", { path })),
  listDrives: () => invoke("list_drives"),
  searchFiles: (root, query, limit = 400) =>
    remoteOf(root)
      ? remoteOf(root).search(root, query, limit)
      : invoke("search_files", { root, query, limit }),
  /**
   * 통합검색: 드라이브·휴대폰 저장공간 하나를 통째로 훑는다. 찾는 대로 onFound(항목들)를 부르고,
   * 다 훑었으면 true. 더 큰 turn으로 새 검색을 시작하면 앞 검색은 멈춘다
   */
  searchPlace: (root, query, limit, turn, onFound) => {
    const found = new Channel();
    found.onmessage = onFound;
    return invoke("search_place", { root, query, limit, turn, found });
  },
  fileMtimes,
  pathKind: (path) =>
    remoteOf(path) ? remoteOf(path).pathKind(path) : invoke("path_kind", { path }),
  /** 만들기·이름 바꾸기는 실제로 생긴 주소를 돌려준다(고른 폴더 안 항목은 이름을 바꾸면 주소가 바뀔 수 있다) */
  createFile: (path) =>
    remoteOf(path)
      ? remoteOf(path).createFile(path)
      : invoke("create_file", { path }).then(() => path),
  createDir: (path) =>
    remoteOf(path)
      ? remoteOf(path).createDir(path)
      : invoke("create_dir", { path }).then(() => path),
  renamePath: (from, to) =>
    remoteOf(from)
      ? remoteOf(from).rename(from, to)
      : invoke("rename_path", { from, to }).then(() => to),
  trashPath: (path) =>
    remoteOf(path) ? remoteOf(path).trash(path) : invoke("trash_path", { path }),
  revealPath: (path) => invoke("reveal_path", { path }),
  openDefault: (path) => {
    if (drive.isDrive(path)) return openLink(drive.driveWebLink(path));
    return IS_ANDROID ? ed("openWith", { place: path }) : invoke("open_default", { path });
  },
  listShells: () => invoke("list_shells"),
  openAdminShell: (cwd) => invoke("open_admin_shell", { cwd }),
  ptySpawn: (shell, cwd, cols, rows) => invoke("pty_spawn", { shell, cwd, cols, rows }),
  ptyWrite: (id, data) => invoke("pty_write", { id, data }),
  ptyResize: (id, cols, rows) => invoke("pty_resize", { id, cols, rows }),
  ptyKill: (id) => invoke("pty_kill", { id }),
  previewUrl: (path) =>
    remoteOf(path) ? remoteOf(path).previewUrl(path) : invoke("preview_url", { path }),
  previewSetOverlay: (path, text) =>
    invoke("preview_set_overlay", { path: overlayPlace(path), text }),
  previewClearOverlay: (path) => invoke("preview_clear_overlay", { path: overlayPlace(path) }),
  /** 문서 속 상대 링크가 가리키는 파일. 못 찾으면 null */
  resolveLink: async (path, link) =>
    remoteOf(path) ? remoteOf(path).resolveLink(path, link) : joinPath(dirname(path), nativeSlashes(path, link)),
  android: {
    storageAccess: () => ed("storageAccess"),
    requestStorage: () => ed("requestStorage"),
    pickFile: docfiles.pickFile,
    pickFolder: docfiles.pickFolder,
    createFile: (name) => ed("createFile", { name }),
    opened: () => ed("opened"),
    insets: () => ed("insets"),
    barStyle: (dark) => ed("barStyle", { dark }),
    turn: () => ed("turn"),
    fullscreen: (on) => ed("fullscreen", { on }),
    edgeHandles: (spots) => ed("edgeHandles", { spots }),
    leave: () => ed("leave"),
  },
};

/* ── 경로 ── */

const PHONE_ROOT = /^\/storage\/emulated\/\d+/;

/** 「모든 파일 접근」으로 보는 휴대폰 저장공간의 맨 위. 폴더 이름이 사용자 번호(0)라 화면에는 이름을 따로 붙인다 */
export const isPhoneRoot = (path) => IS_ANDROID && path?.replace(PHONE_ROOT, "") === "";

/** 사람이 읽는 위치. 휴대폰은 「이 휴대폰 › 문서 › 견적」, PC는 경로 그대로 */
export function trailOf(path) {
  if (!path) return "";
  if (remoteOf(path)) return remoteOf(path).trail(path);
  if (!PHONE_ROOT.test(path)) return path;
  return ["이 휴대폰", ...path.replace(PHONE_ROOT, "").split("/").filter(Boolean)].join(" › ");
}

export function basename(path) {
  if (remoteOf(path)) return remoteOf(path).name(path);
  return (
    path
      .replace(/[\\/]+$/, "")
      .split(/[\\/]/)
      .pop() || path
  );
}

/** 탐색기에서 한 단계 위. 휴대폰 저장공간·드라이브·깃허브의 맨 위에서는 저장 위치 모음으로 올라간다 */
export function folderAbove(path) {
  if (IS_ANDROID && !isPlaces(path) && (isPhoneRoot(path) || !dirname(path))) return PLACES;
  return dirname(path);
}

export function dirname(path) {
  if (remoteOf(path)) return remoteOf(path).parent(path);
  const trimmed = path.replace(/[\\/]+$/, "");
  const index = Math.max(trimmed.lastIndexOf("\\"), trimmed.lastIndexOf("/"));
  if (index < 0) return "";
  const parent = trimmed.slice(0, index);
  return /^[A-Za-z]:$/.test(parent) ? parent + "\\" : parent;
}

/** 윈도우 경로는 \ 로, 안드로이드 경로(/storage/...)는 / 로 잇는다 */
export function joinPath(dir, name) {
  if (remoteOf(dir)) return `${dir}/${name}`;
  const separator = dir.startsWith("/") ? "/" : "\\";
  return dir.replace(/[\\/]+$/, "") + separator + name;
}

export function extname(path) {
  const name = basename(path);
  const dot = name.lastIndexOf(".");
  return dot > 0 ? name.slice(dot + 1).toLowerCase() : "";
}

/** 문서 폴더 기준 상대 경로. 드라이브가 다르면 절대 경로 그대로. */
export function relativePath(fromDir, target) {
  if (remoteOf(target) || remoteOf(fromDir)) return target;
  const from = fromDir.replace(/[\\/]+$/, "").split(/[\\/]/);
  const to = target.split(/[\\/]/);
  if (from[0].toLowerCase() !== to[0].toLowerCase()) return target;

  let shared = 0;
  while (shared < from.length && from[shared].toLowerCase() === to[shared]?.toLowerCase()) shared++;
  const ups = from.slice(shared).map(() => "..");
  return [...ups, ...to.slice(shared)].join("/");
}

export function errorText(error) {
  return typeof error === "string" ? error : error?.message || String(error);
}
