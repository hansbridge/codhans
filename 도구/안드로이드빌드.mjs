// 코단스 안드로이드판 빌드 — 같은 소스로 두 판을 만든다. 플레이스토어판(aab)은 깃허브 새 버전 알림을 빼고, 깃허브판(apk)은 넣는다 (2026-12-14)
// 쓰는 법: node 도구/안드로이드빌드.mjs play | github [--drive]     만든 파일은 배포/android/<판 번호>/
// --drive: 구글 드라이브 로그인 버튼을 보인다. 구글 심사를 마치기 전에는 등록한 테스트 사용자만 로그인되므로
//          플레이 내부 테스트판에만 붙인다. 정식 출시로 올릴 판은 심사가 끝났을 때만 붙인다
import { execFileSync } from "node:child_process";
import { copyFileSync, mkdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const OUTPUTS = path.join(ROOT, "mobile/src-tauri/gen/android/app/build/outputs");
const KINDS = {
  play: {
    flag: "--aab",
    made: "bundle/universalRelease/app-universal-release.aab",
    name: (version) => `codhans-play-${version}.aab`,
  },
  github: {
    flag: "--apk",
    made: "apk/universal/release/app-universal-release.apk",
    name: (version) => `codhans-android-${version}.apk`,
  },
};

const store = process.argv[2];
const drive = process.argv.includes("--drive");
const kind = KINDS[store];
if (!kind) throw new Error("play 또는 github 를 주세요");

const run = (command, cwd) =>
  execFileSync(command, {
    cwd,
    stdio: "inherit",
    shell: true,
    windowsHide: true,
    env: { ...process.env, CODHANS_STORE: store, CODHANS_DRIVE: drive ? "1" : "" },
  });

run("npm run build", ROOT);
run(`npx tauri android build ${kind.flag}`, path.join(ROOT, "mobile"));

const { version } = JSON.parse(readFileSync(path.join(ROOT, "mobile/src-tauri/tauri.conf.json"), "utf8"));
const out = path.join(ROOT, "배포", "android", version);
mkdirSync(out, { recursive: true });
copyFileSync(path.join(OUTPUTS, kind.made), path.join(out, kind.name(version)));
console.log(`만듦: ${path.join(out, kind.name(version))}`);