// 코단스 — 예시로 둘러보기: PC·서버 없이 원격 화면(server/public/rc)을 예시 대화로 써 본다. 원격 화면은 그대로 두고, 중계 서버와 PC 자리에 정해 둔 답을 하는 가짜 연결을 끼운다 (2026-12-14)
import "../server/public/rc/rc.css";
import "./rcdemo.css";
import { importDeviceKey, newDeviceKey, open, randomId, seal } from "./rccrypto.js";

const STORE_KEY = "hans-rc";
const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
const DEVICE = "내 휴대폰";
const DEMO_REPLY =
  "예시 화면이라 정해 둔 답이 나와요.\n\n실제로 연결하면 **PC의 에이전트**가 이 메시지를 받아 작업하고, 진행 상황과 결과를 여기에 보여 줘요.";

const wait = (ms) => new Promise((done) => setTimeout(done, ms));
const now = () => new Date().toISOString();
const ago = (minutes) => new Date(Date.now() - minutes * MINUTE).toISOString();

/* ── 예시 자료 ── */

const CLAUDE_OPTIONS = {
  models: [
    { value: "default", label: "기본" },
    { value: "opus", label: "Opus" },
    { value: "sonnet", label: "Sonnet" },
    { value: "haiku", label: "Haiku" },
  ],
  model: "default",
  efforts: [],
  effort: "",
  modes: [
    { value: "full", label: "모두 허용" },
    { value: "auto", label: "자동" },
    { value: "edits", label: "편집 자동 수락" },
    { value: "manual", label: "수동" },
    { value: "plan", label: "기획" },
  ],
  mode: "auto",
};

const COMMANDS = {
  claude: [
    { name: "compact", note: "대화를 요약해 컨텍스트를 줄여요" },
    { name: "review", note: "바뀐 코드를 검토해요" },
  ],
  codex: [{ name: "compact", note: "대화를 요약해 컨텍스트를 줄여요" }],
};

const FOLDERS = ["C:\\문서\\견적서", "C:\\문서\\블로그"];

const sessions = [
  {
    key: "estimate",
    agent: "claude",
    title: "견적서 표 정렬 고치기",
    state: "mine",
    last: Date.now() - 3 * MINUTE,
    cwd: FOLDERS[0],
  },
  {
    key: "title",
    agent: "claude",
    title: "블로그 글 제목 정하기",
    state: "mine",
    last: Date.now() - 12 * MINUTE,
    cwd: FOLDERS[1],
  },
  {
    key: "draft",
    agent: "codex",
    title: "블로그 원고 다듬기",
    state: "working",
    last: Date.now() - MINUTE,
    cwd: FOLDERS[1],
  },
  {
    key: "memo",
    agent: "claude",
    title: "회의 메모 정리",
    state: "rest",
    last: Date.now() - DAY,
    cwd: "C:\\문서\\회의",
  },
];

const chats = {
  estimate: {
    status: "working",
    items: [
      { role: "me", text: "견적서 표에서 금액이 왼쪽으로 붙어 있어. 오른쪽으로 맞춰 줘", time: ago(6) },
      { role: "step", text: "Read · 견적서.html" },
      { role: "step", text: "Edit · 견적서.css" },
      {
        role: "agent",
        text: "금액 칸과 합계 줄을 오른쪽으로 맞췄어요.\n\n- 품목 이름은 왼쪽 그대로예요\n- 인쇄할 때도 같은 정렬로 나와요\n\n화면이 깨지지 않는지 시험을 돌려 볼게요.",
        time: ago(4),
      },
    ],
    cards: [
      {
        id: "test",
        kind: "permission",
        title: "Bash",
        detail: "npm test",
        reason: "표 정렬을 바꾼 뒤 화면이 깨지지 않는지 확인해요",
      },
    ],
  },
  title: {
    status: "working",
    items: [
      { role: "me", text: "거실 리모델링 후기 글 제목을 골라 줘", time: ago(14) },
      { role: "agent", text: "본문을 읽고 세 가지로 추렸어요. 하나를 골라 주세요.", time: ago(12) },
    ],
    cards: [
      {
        id: "pick",
        kind: "question",
        questions: [
          {
            id: "title",
            header: "글 제목",
            text: "어떤 제목으로 할까요?",
            multi: false,
            options: [
              { label: "18일 걸린 거실 공사, 무엇이 달라졌나", note: "기간을 앞에" },
              { label: "34평 거실 리모델링 비용 공개", note: "비용을 앞에" },
              { label: "창호부터 바꾼 이유", note: "순서를 앞에" },
            ],
          },
        ],
      },
    ],
  },
  draft: {
    status: "working",
    items: [
      { role: "me", text: "원고에서 반복되는 표현을 줄여 줘", time: ago(3) },
      { role: "step", text: "Read · 거실 리모델링 후기.md" },
      { role: "step", text: "Edit · 거실 리모델링 후기.md" },
    ],
    cards: [],
  },
  memo: {
    status: "idle",
    items: [
      { role: "me", text: "오늘 회의 메모를 할 일과 결정 사항으로 나눠 줘", time: ago(24 * 60 + 5) },
      {
        role: "agent",
        text: "## 결정 사항\n- 착수일은 1월 5일\n\n## 할 일\n- 창호 견적 두 곳 더 받기\n- 자재 샘플 확인하기",
        time: ago(24 * 60),
      },
    ],
    cards: [],
  },
};

const chatMessage = (key) => {
  const session = sessions.find((entry) => entry.key === key);
  const chat = (chats[key] ||= { status: "idle", items: [], cards: [] });
  if (session.agent === "claude") chat.options ||= { ...CLAUDE_OPTIONS };
  const { agent, title } = session;
  return { t: "chat", key, agent, title, login: null, model: "", remoteApprove: true, ...chat };
};

/* ── 중계 서버와 PC 자리에 끼우는 가짜 연결 ── */

const deviceKeyText = newDeviceKey();
const deviceKey = await importDeviceKey(deviceKeyText);

class DemoSocket extends EventTarget {
  static OPEN = 1;

  readyState = 0;

  constructor() {
    super();
    setTimeout(() => {
      this.readyState = DemoSocket.OPEN;
      this.dispatchEvent(new Event("open"));
    }, 0);
  }

  close() {
    this.readyState = 3;
  }

  frame(body) {
    this.dispatchEvent(new MessageEvent("message", { data: JSON.stringify(body) }));
  }

  async reply(message) {
    this.frame({ t: "msg", d: await seal(deviceKey, message) });
  }

  async send(raw) {
    const body = JSON.parse(raw);
    if (body.t === "hello") {
      this.frame({ t: "ok" });
      this.frame({ t: "pc", on: true });
    }
    if (body.t === "up") await this.handle(await open(deviceKey, body.d));
  }

  list() {
    return this.reply({
      t: "list",
      pc: "예시 PC",
      at: Date.now(),
      ready: true,
      sessions,
      folders: FOLDERS,
      commands: COMMANDS,
    });
  }

  /** 대화의 상태를 바꾸고 목록의 「응답 대기·작업 중」도 맞춘다 */
  async update(key, status) {
    const session = sessions.find((entry) => entry.key === key);
    chats[key].status = status;
    session.state = status === "working" ? "working" : "rest";
    session.last = Date.now();
    await this.reply(chatMessage(key));
    await this.list();
  }

  /** 잠시 일하는 모습을 보인 뒤 답한다. 그 사이 멈췄으면 답하지 않는다 */
  async work(key, step, text) {
    await this.update(key, "working");
    await wait(1200);
    if (chats[key].status !== "working") return;
    const waiting = chats[key].queue?.splice(0) || [];
    if (step) chats[key].items.push({ role: "step", text: step });
    chats[key].items.push({ role: "agent", text, time: now(), last: Boolean(step) });
    for (const item of waiting) {
      chats[key].items.push({ role: "me", text: item.text, by: DEVICE, time: now() });
    }
    if (waiting.length) return this.work(key, "", DEMO_REPLY);
    await this.update(key, "idle");
  }

  async handle(message) {
    const { key, ref } = message;
    const done = (extra = {}) => this.reply({ t: "ok", ref, ...extra });
    switch (message.t) {
      case "hello":
        return this.list();
      case "open":
        return this.reply(chatMessage(key));
      case "set":
        chats[key].options[message.name] = message.value;
        await done();
        return this.reply(chatMessage(key));
      case "stop":
        chats[key].items.push({ role: "note", text: "멈췄어요" });
        await done();
        return this.update(key, "idle");
      case "queue": {
        const [item] = chats[key].queue.splice(
          chats[key].queue.findIndex(({ id }) => id === message.id),
          1,
        );
        if (item && message.act === "now") {
          chats[key].items.push({ role: "me", text: item.text, by: DEVICE, time: now() });
        }
        await done();
        return this.reply(chatMessage(key));
      }
      case "send":
        if (chats[key].status === "working") {
          (chats[key].queue ||= []).push({ id: randomId(4), text: message.text });
          await done();
          return this.reply(chatMessage(key));
        }
        chats[key].items.push({ role: "me", text: message.text, by: DEVICE, time: now() });
        await done();
        return this.work(key, "", DEMO_REPLY);
      case "answer":
        await done();
        return this.answer(key, message.choice);
      case "new": {
        const made = `new-${randomId(4)}`;
        const { agent, cwd = FOLDERS[0] } = message;
        sessions.unshift({ key: made, agent, title: "새 대화", state: "rest", last: Date.now(), cwd });
        await done({ key: made });
        return this.list();
      }
    }
  }

  async answer(key, choice) {
    const chat = chats[key];
    const [card] = chat.cards.splice(0);
    if (!card) return;
    if (card.kind === "question") {
      const picked = Object.values(choice).flat().join(", ");
      chat.items.push({ role: "note", text: `답함 (${DEVICE}) · ${picked}` });
      return this.work(key, "Edit · 거실 리모델링 후기.md", `글 제목을 「${picked}」로 바꿨어요.`);
    }
    const denied = choice === "deny";
    chat.items.push({ role: "note", text: `${denied ? "거부" : "허용"} (${DEVICE}) · ${card.detail}` });
    return denied
      ? this.work(key, "", "알겠어요. 시험은 돌리지 않았어요. 고친 정렬은 그대로 있어요.")
      : this.work(key, "Bash · npm test", "시험을 모두 통과했어요. 견적서 표 정렬을 마쳤어요.");
  }
}

/* ── 시작: 이미 페어링한 기기처럼 원격 화면을 연다 ── */

window.WebSocket = DemoSocket;
localStorage.setItem(
  STORE_KEY,
  JSON.stringify({ room: "demo", dev: "demo", token: "demo", key: deviceKeyText, pc: "예시 PC", name: DEVICE }),
);
await import("../server/public/rc/rc.js");
localStorage.removeItem(STORE_KEY);
