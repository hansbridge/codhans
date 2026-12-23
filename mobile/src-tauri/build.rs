// 코단스 안드로이드판 — 빌드 설정: 앱 안의 안드로이드 기능 창구(ed)가 화면에서 부를 수 있는 명령 목록 (2026-12-06, 파일 선택 창·비밀값 잠금 2026-12-10, 드라이브 로그인·전체보기 2026-12-23)
use tauri_build::{Attributes, DefaultPermissionRule, InlinedPlugin};

const ED: &[&str] = &[
  "registerListener",
  "removeListener",
  "storageAccess",
  "requestStorage",
  "pickFile",
  "pickFolder",
  "createFile",
  "persistedUris",
  "releaseUri",
  "readUri",
  "writeUri",
  "readUriData",
  "readNear",
  "listDocs",
  "searchDocs",
  "findDocs",
  "docMeta",
  "createDoc",
  "renameDoc",
  "secretSave",
  "secretLoad",
  "secretDelete",
  "opened",
  "insets",
  "barStyle",
  "fullscreen",
  "edgeHandles",
  "turn",
  "leave",
  "openWith",
  "driveConnect",
  "driveDisconnect",
  "driveList",
  "driveComputers",
  "driveSearch",
  "driveMeta",
  "driveRead",
  "driveReadData",
  "driveWrite",
  "driveCreate",
  "driveRename",
  "driveTrash",
  "githubRequest",
  "openLink",
];

fn main() {
  tauri_build::try_build(
    Attributes::new().plugin(
      "ed",
      InlinedPlugin::new()
        .commands(ED)
        .default_permission(DefaultPermissionRule::AllowAllCommands),
    ),
  )
  .expect("빌드 설정 실패");
}
