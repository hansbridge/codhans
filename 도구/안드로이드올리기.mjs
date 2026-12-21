// 코단스 안드로이드판 판 내기 — apk를 공개 저장소 릴리스에 올릴 이름으로 복사하고, 앱이 켤 때 보는 android.json(새 판 정보)을 만든다.
// --upload를 주면 gh로 공개 저장소의 그 판 릴리스(태그 v<판 번호>)에 올린다 (2026-12-09, 깃허브 릴리스로 2026-12-10)
// 쓰는 법: node 도구/안드로이드올리기.mjs <apk 경로> [--notes "바뀐 점"] [--upload]
//   판 번호는 mobile/src-tauri/tauri.conf.json에서 읽는다. 만든 파일은 배포/android/<판 번호>/ 에 둔다(저장소에 넣지 않는 폴더)
import { execFileSync } from "node:child_process";
import { copyFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const REPO = "hansbridge/codhans";
const [apk, ...options] = process.argv.slice(2);
if (!apk || apk.startsWith("--")) throw new Error("apk 경로를 먼저 주세요");
const notesAt = options.indexOf("--notes");
const notes = notesAt >= 0 ? options[notesAt + 1] || "" : "";

const { version } = JSON.parse(readFileSync(path.join(ROOT, "mobile/src-tauri/tauri.conf.json"), "utf8"));
const tag = `v${version}`;
const file = `codhans-android-${version}.apk`;
const out = path.join(ROOT, "배포", "android", version);
mkdirSync(out, { recursive: true });
// 안드로이드빌드.mjs가 만든 파일은 이미 그 자리에 있다
if (path.resolve(apk) !== path.join(out, file)) copyFileSync(path.resolve(apk), path.join(out, file));

const info = {
  version,
  url: `https://github.com/${REPO}/releases/download/${tag}/${file}`,
  notes,
  at: new Date().toISOString(),
};
writeFileSync(path.join(out, "android.json"), JSON.stringify(info, null, 2));
console.log(`만듦: ${out}\n${JSON.stringify(info, null, 2)}`);

if (options.includes("--upload")) {
  execFileSync(
    "gh",
    ["release", "upload", tag, path.join(out, file), path.join(out, "android.json"), "--repo", REPO, "--clobber"],
    { stdio: "inherit", windowsHide: true },
  );
  console.log(`올림: ${REPO} ${tag}`);
}
