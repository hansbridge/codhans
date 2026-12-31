<!-- 코단스 공개 저장소 첫 화면 설명서 — 한국어 먼저, 아래에 영어 요약 (2026-12-10) -->
# 코단스 (CodHans)

마크다운·HTML·코드 파일의 열람과 편집을 위한 가벼운 윈도우 편집기입니다. Claude Code·Codex 같은 코딩 에이전트의 세션과 산출물을 함께 관리합니다.

- **에이전트 문서 관리** — 에이전트가 생성·수정한 문서를 세션별로 모으고, 문서마다 해당 요청을 함께 표시합니다.
- **에이전트와 직접 대화** — Claude Code·Codex 세션을 한 목록에서 관리하고 메시지 전송·도구 허용·중지를 바로 처리합니다. 대화 분할 보기와 새 창을 지원하며, 별도 작업은 사이드세션으로 진행합니다.
- **시각 자료 열람** — 에이전트가 만든 HTML·SVG·Mermaid를 대화 옆 패널에서 열고 버전을 비교합니다.
- **원격 제어** — PC의 에이전트 세션을 휴대폰이나 다른 PC에서 이어 갑니다. 응답 대기 세션이 생기면 휴대폰으로 푸시 알림을 보냅니다.
- **작업실** — 에이전트가 제어하는 브라우저와 방금 수정한 파일을 실시간으로 표시합니다.
- **편집기 기본 기능** — 마크다운·HTML 미리보기, PDF 보기, 터미널, 언어별 문법 참고(족보), 구글 드라이브·깃허브 파일 열기.

![에이전트 세션 목록, 선택한 대화, 그 세션이 만든 문서](docs/screenshots/sessions.png)
*에이전트 세션·문서 관리 — Claude Code·Codex 세션 목록과 선택한 세션의 대화, 생성 문서*

![PC의 에이전트 대화를 휴대폰에서 이어 가는 화면](docs/screenshots/remote.png)
*원격 제어 — PC에서 진행하던 대화를 휴대폰에서 계속 진행*

![작업실의 에이전트 브라우저 탭, 수정 중인 파일, 실시간 미리보기](docs/screenshots/workroom.png)
*작업실 — 에이전트 브라우저 탭, 방금 수정한 파일, 실시간 미리보기*

무료이며 MIT 라이선스입니다. 기능 전체와 구조는 [종합 사양서(PDF)](docs/코단스_종합사양서.pdf)에 있습니다.

## 설치

1. [Releases](https://github.com/hansbridge/codhans/releases/latest)에서 `CodHans_<버전>_x64-setup.exe`를 내려받아 실행합니다.
2. Windows SmartScreen 경고가 표시되면 「추가 정보 → 실행」을 누릅니다. 코드 서명 인증서를 아직 적용하지 않아 나타나는 경고입니다.
3. 사용자 계정에만 설치되므로 관리자 권한이 필요 없습니다. 업데이트는 앱이 자동으로 내려받습니다.

안드로이드판은 같은 릴리스의 `.apk`를 내려받아 설치합니다.

## 외부 연결과 계정

코단스는 개발자 서버를 거치지 않습니다. 외부 연결이 필요한 기능은 모두 사용자 본인의 계정을 사용합니다.

| 기능 | 사용하는 계정 |
| --- | --- |
| 원격 제어·푸시 알림·기기 간 동기화 | 내 Cloudflare 계정에 배포한 [내 서버](server/README.md) (무료 플랜, 카드 등록 불필요) |
| 깃허브 파일 열기 | 내 깃허브 계정 (읽기 전용) |
| 구글 서치 콘솔·애널리틱스·드라이브 | 내 구글 클라우드 프로젝트의 OAuth 클라이언트 |
| 에이전트 | 이 PC에 설치된 Claude Code·Codex와 그 로그인 |

개발자 서버에 따른 사용량 제한이 없으며, 대화와 자료는 내 계정 안에서만 전송됩니다. 원격 대화는 기기 간 종단 간 암호화를 거쳐 내 서버도 내용을 볼 수 없습니다.

## 버그 신고·제안

[Issues](https://github.com/hansbridge/codhans/issues)에서 문의와 제안을 받습니다. 앱에서 에이전트 응답의 「문제 표시」 → 「개발자에게 보내기」를 누르면 내용이 채워진 새 이슈 화면이 열립니다. 모인 이슈는 매주 정리해 다음 버전에 반영합니다.

## 직접 빌드

필요 환경: Node.js 20 이상, Rust(stable), WebView2.

```powershell
npm install
npx tauri build --bundles nsis
```

`HANSEDITOR_ISOLATED=1`을 설정하고 실행하면 기존 설정·레지스트리와 분리된 데이터 폴더로 실행됩니다. 서버는 `server/`에서 `npm install` 후 `npx wrangler dev`로 로컬 실행합니다.

코단스는 Anthropic·OpenAI와 관계없는 개인 프로젝트입니다.

---

## English summary

**CodHans** is a lightweight Windows editor for Markdown, HTML and code, built for people who work alongside coding agents (Claude Code, Codex).

- Collects the documents your agents created or edited, per session, with the request that produced them.
- Chat with Claude Code / Codex sessions directly: one list, send messages, approve tools, stop.
- Continue a PC's agent sessions from your phone or another PC, with push notifications when a session is waiting for you.
- Free and MIT-licensed.

**Bring your own everything.** CodHans never routes through the author's servers. Remote access, notifications and sync run on [your own server](server/README.md), deployed to your own free Cloudflare account with one button (no credit card needed). GitHub, Google and the agents use your own accounts. Remote traffic is end-to-end encrypted between your devices.

Install from [Releases](https://github.com/hansbridge/codhans/releases/latest). If Windows SmartScreen warns, choose "More info → Run anyway" (the installer is not code-signed yet). Report bugs in [Issues](https://github.com/hansbridge/codhans/issues). The UI is Korean.

Not affiliated with Anthropic or OpenAI.
