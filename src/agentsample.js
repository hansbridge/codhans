// 코단스 — 예시로 둘러보기: 휴대폰 「에이전트」 화면의 질문·최근 활동·내가 한 말·문서 칸에 넣는 예시 기록. 세션 칸의 예시 대화(rcdemo.js)와 같은 이야기다 (2026-12-14)
const MINUTE = 60_000;
const DAY = 24 * 60;

const QUOTE = "C:\\문서\\견적서";
const BLOG = "C:\\문서\\블로그";
const MEETING = "C:\\문서\\회의";

/** PC 기록(src-tauri/src/agentdocs.rs의 Output)과 같은 모양으로 만든다 */
export function sampleData() {
  const ago = (minutes) => new Date(Date.now() - minutes * MINUTE).toISOString();

  const turn = (session, minutes, reason, recap) => ({
    session,
    reason,
    from: "",
    time: ago(minutes),
    recap,
    official: Boolean(recap),
    ended: ago(Math.max(1, minutes - 3)),
  });

  const doc = (folder, name, kind, project, events) => ({
    path: `${folder}\\${name}`,
    name,
    kind,
    project,
    exists: true,
    link: false,
    events: events.map(([action, minutes, session, key, note]) => ({
      action,
      time: ago(minutes),
      session,
      turn: key,
      note,
    })),
  });

  return {
    pc: "예시 PC",
    made: ago(0),
    scanned_at: Date.now(),
    sessions: {
      estimate: { agent: "claude", title: "견적서 표 정렬 고치기", cwd: QUOTE, started: ago(40) },
      title: { agent: "claude", title: "블로그 글 제목 정하기", cwd: BLOG, started: ago(90) },
      draft: { agent: "codex", title: "블로그 원고 다듬기", cwd: BLOG, started: ago(3) },
      memo: { agent: "claude", title: "회의 메모 정리", cwd: MEETING, started: ago(DAY + 5) },
    },
    turns: {
      e1: turn(
        "estimate",
        40,
        "거실 리모델링 견적서를 만들어 줘",
        "품목 8개와 합계가 들어간 견적서를 만들었어요.",
      ),
      e2: turn("estimate", 6, "견적서 표에서 금액을 오른쪽으로 맞춰 줘", ""),
      t1: turn(
        "title",
        90,
        "거실 리모델링 후기 글을 써 줘",
        "사진 설명까지 넣은 후기 글 초안을 썼어요.",
      ),
      m1: turn(
        "memo",
        DAY + 5,
        "오늘 회의 메모를 할 일과 결정 사항으로 나눠 줘",
        "회의 메모를 결정 사항 1건과 할 일 2건으로 정리했어요.",
      ),
    },
    questions: [
      {
        turn: "m1",
        session: "memo",
        time: ago(DAY),
        ask: "할 일 2건의 기한도 넣을까요?",
        answered: "",
        answer: "",
      },
      {
        turn: "t1",
        session: "title",
        time: ago(87),
        ask: "후기 글에 공사 비용을 공개할까요?",
        answered: "",
        answer: "",
      },
    ],
    said: [
      {
        turn: "e2",
        session: "estimate",
        time: ago(6),
        text: "견적서 표에서 금액을 오른쪽으로 맞춰 줘",
        reply_to: "",
      },
      {
        turn: "e1",
        session: "estimate",
        time: ago(40),
        text: "거실 리모델링 견적서를 만들어 줘",
        reply_to: "",
      },
      {
        turn: "t1",
        session: "title",
        time: ago(90),
        text: "거실 리모델링 후기 글을 써 줘. 사진마다 설명도 한 줄씩 넣어 줘",
        reply_to: "",
      },
      {
        turn: "m1",
        session: "memo",
        time: ago(DAY + 5),
        text: "오늘 회의 메모를 할 일과 결정 사항으로 나눠 줘",
        reply_to: "",
      },
    ],
    docs: [
      doc(QUOTE, "견적서.css", "제안·견적", "견적서", [
        ["씀", 39, "estimate", "e1", "표와 합계 줄의 모양을 정해요"],
        ["고침", 4, "estimate", "e2", "금액 칸을 오른쪽으로 맞춰요"],
      ]),
      doc(QUOTE, "견적서.html", "제안·견적", "견적서", [
        ["씀", 38, "estimate", "e1", "품목과 합계를 표로 만들어요"],
      ]),
      doc(BLOG, "거실 리모델링 후기.md", "기타", "블로그", [
        ["씀", 88, "title", "t1", "공사 순서대로 후기를 써요"],
      ]),
      doc(MEETING, "회의 정리.md", "기타", "회의", [
        ["씀", DAY + 3, "memo", "m1", "결정 사항과 할 일을 나눠요"],
      ]),
    ],
  };
}
