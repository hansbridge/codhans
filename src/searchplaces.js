// 코단스 — 통합검색이 찾는 곳: 휴대폰은 저장공간·구글 드라이브·연결한 폴더·깃허브, PC는 연 폴더·즐겨찾기 폴더와 모든 드라이브·깃허브. 곳마다 따로 찾아 먼저 온 것부터 보인다 (2026-12-23)
import { api, basename, errorText, extname } from "./api.js";
import * as docfiles from "./docfiles.js";
import * as drive from "./drive.js";
import * as github from "./github.js";
import { IS_ANDROID, isUri } from "./platform.js";
import { docs } from "./docs.js";
import { settings } from "./store.js";
import { favoritePaths } from "./favorites.js";
import { connectPlace } from "./reconnect.js";

const LIMIT = 60;
/** 고른 폴더를 훑는 동안 결과를 다시 묻는 간격 */
const POLL_MS = 700;

/*
  찾는 곳 하나: { kind, title, run(job) }
  - kind: 휴대폰 위쪽 칸(이 휴대폰·구글 드라이브·깃허브)으로 거를 때 쓴다
  - run은 찾는 대로 job.add(항목들)·job.state({ busy, note, action })를 부른다
  job: { text, turn, retry, live(), add(), state() } — live()가 false면 새 검색이 시작돼 그만둔다
*/

const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const cut = (count) => (count >= LIMIT ? `${LIMIT}건까지 표시` : "");

/* ── 드라이브·휴대폰 저장공간: 훑으며 찾는 대로 받는다 ── */

async function walkDisks(roots, job) {
  let count = 0;
  job.state({ busy: true, note: "검색 중" });
  const walk = (root) =>
    api.searchPlace(root, job.text, LIMIT, job.turn, (entries) => {
      count += entries.length;
      job.add(entries);
    });
  const done = (await Promise.all(roots.map(walk))).every(Boolean);
  job.state({ note: done ? "" : cut(count) || "일부만 확인" });
}

/* ── 휴대폰 ── */

function phonePlace(access) {
  return {
    kind: "phone",
    title: "이 휴대폰",
    async run(job) {
      if (access.granted) return walkDisks([access.root], job);
      job.state({
        note: "「모든 파일 접근」 꺼짐",
        action: { label: "허용", run: () => api.android.requestStorage() },
      });
    },
  };
}

/** 파일 선택 창으로 고른 폴더. 처음에는 하위 폴더를 훑느라 오래 걸리고, 다음부터는 저장해 둔 이름 목록에서 바로 찾는다 */
function pickedPlace(uri) {
  const drivePath = drive.isDriveFolder(uri);
  return {
    kind: drivePath ? "drive" : "cloud",
    title: `${docfiles.providerName(uri)} · ${basename(uri)}`,
    async run(job) {
      let retry = job.retry;
      let answer;
      do {
        answer = await docfiles.find(uri, job.text, LIMIT, retry);
        retry = false;
        if (!job.live()) return;
        job.add(answer.entries, { replace: true });
        job.state(
          answer.busy
            ? { busy: true, note: `확인 중 · 폴더 ${answer.folders.toLocaleString()}개` }
            : { note: cut(answer.entries.length) },
        );
        if (answer.busy) await pause(POLL_MS);
      } while (answer.busy && job.live());
      if (answer.error) throw answer.error;
    },
  };
}

function drivePlace() {
  return {
    kind: "drive",
    title: "구글 드라이브",
    async run(job) {
      if (!drive.isConnected()) {
        const run = async () => (await connectPlace(drive.DRIVE_ROOT)) && job.again();
        return job.state({ note: "로그인 안 됨", action: { label: "로그인", run } });
      }
      job.state({ busy: true, note: "검색 중" });
      const entries = await drive.search(job.text, LIMIT);
      job.add(entries);
      job.state({ note: cut(entries.length) });
      // 위치(폴더 › 폴더)는 결과를 먼저 보인 뒤 채운다
      await drive.learnParents(entries.map((entry) => entry.path)).catch(() => {});
      job.add([]);
    },
  };
}

/** 저장공간 전체를 볼 수 있으면 그 안의 고른 폴더는 따로 찾지 않는다. 드라이브 로그인도 같다 */
async function androidPlaces() {
  const access = await api.android.storageAccess();
  const picked = (await docfiles.pickedFolders()).filter((uri) => {
    if (access.granted && docfiles.isPhoneFolder(uri)) return false;
    return !(drive.isConnected() && drive.isDriveFolder(uri));
  });
  return [
    phonePlace(access),
    ...(drive.LOGIN_READY ? [drivePlace()] : []),
    ...picked.map(pickedPlace),
  ];
}

/* ── PC: 연 폴더와 즐겨찾기 폴더를 먼저, 이어서 모든 드라이브 ── */

const inside = (path, folder) =>
  path.toLowerCase().startsWith(`${folder.toLowerCase().replace(/\\+$/, "")}\\`);

function nearFolders(home) {
  const folders = [
    settings.explorerRoot || home,
    ...favoritePaths().filter((path) => !extname(path)),
  ].filter((path) => path && !github.isGithub(path) && !isUri(path));
  const unique = [...new Set(folders)];
  return unique.filter((path) => !unique.some((other) => other !== path && inside(path, other)));
}

async function pcPlaces(home) {
  const drives = await api.listDrives().catch(() => []);
  const near = nearFolders(home).filter(
    (path) => !drives.some((item) => item.root.toLowerCase() === path.toLowerCase()),
  );
  const nearPlace = {
    kind: "near",
    title: "연 폴더 · 즐겨찾기",
    run: (job) => walkDisks(near, job),
  };
  return [
    ...(near.length ? [nearPlace] : []),
    ...drives.map((item) => ({
      kind: "disk",
      title: `${item.label} (${item.root.slice(0, 2)})`,
      run: (job) => walkDisks([item.root], job),
    })),
  ];
}

/* ── 깃허브: 내 레포 이름과, 최근·즐겨찾기·열린 레포의 파일 이름 ── */

/** 「github://주인/레포@브랜치/…」에서 브랜치 맨 위까지 */
const branchOf = (path) => path.match(/^github:\/\/[^/]+\/[^/@]+@[^/]+/)?.[0];

function knownBranches() {
  const paths = [
    settings.explorerRoot,
    ...settings.recent,
    ...favoritePaths(),
    ...docs.map((doc) => doc.path),
  ];
  return [...new Set(paths.filter(github.isGithub).map(branchOf).filter(Boolean))].slice(0, 8);
}

function githubPlace(chosen) {
  const branches = knownBranches();
  if (!github.isAvailable() || (!github.isConnected() && !branches.length && !chosen)) return [];
  return [
    {
      kind: "github",
      title: "깃허브",
      async run(job) {
        if (!github.isConnected() && !branches.length) {
          const run = async () => (await connectPlace(github.GITHUB_ROOT)) && job.again();
          return job.state({ note: "연결 안 됨", action: { label: "연결", run } });
        }
        job.state({ busy: true, note: "검색 중" });
        const roots = github.isConnected() ? [github.GITHUB_ROOT, ...branches] : branches;
        const answers = await Promise.allSettled(
          roots.map(async (root) => job.add(await github.search(root, job.text, LIMIT))),
        );
        const failed = answers.find((answer) => answer.status === "rejected");
        if (failed) throw failed.reason;
        job.state({});
      },
    },
  ];
}

/* ── 한 번에 찾기 ── */

/** 찾을 곳 목록. kind를 주면 그곳만, 깃허브를 골랐으면 연결 전이라도 연결 버튼을 보인다 */
export async function searchPlaces({ kind = null, home = "" } = {}) {
  const near = IS_ANDROID ? await androidPlaces() : await pcPlaces(home);
  const all = [...near, ...githubPlace(kind === "github")];
  return kind ? all.filter((place) => place.kind === kind) : all;
}

/** 실패한 곳은 이유와 「재시도」를 그 자리에 둔다 */
export async function runPlace(place, job) {
  try {
    await place.run(job);
  } catch (error) {
    if (!job.live()) return;
    const reason = errorText(error);
    const lost = /다시 골라|다시 연결/.test(reason);
    job.state({
      failed: true,
      note: reason,
      action: { label: lost ? "다시 연결" : "재시도", run: () => job.again(true) },
    });
  }
}

/** 같은 파일이 여러 곳에서 나와도 한 번만 보이게 맞대는 이름표 */
export function rowKey(path) {
  if (!isUri(path)) return path.toLowerCase();
  return decodeURIComponent(path.split("/document/").pop());
}
