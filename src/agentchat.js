// 코단스 — 에이전트와 직접 대화: Claude Code(stream-json)·Codex(app-server JSON-RPC) 두 규약을
// 한 모양(말·단계·허락 카드·질문 카드·로그인)으로 바꾼다. 화면은 agentsessions.js가 그린다 (2026-12-08)
import { invoke } from "@tauri-apps/api/core";
import { openUrl } from "@tauri-apps/plugin-opener";
import { localTarget } from "./chattext.js";
import { listen } from "./api.js";
import { settings, setSetting } from "./store.js";
import { checkAnswer, noteDeny, noteDiverge } from "./agentodd.js";
import {
  CODEX_SANDBOX,
  claudeModeOf,
  codexModeOf,
  isKnownMode,
  modeFor,
  modeLabel,
  newChatMode,
  rememberMode,
  savedMode,
} from "./chatmodes.js";

/** 답이 끝나고 이만큼 말이 없으면 그 대화의 프로그램을 내린다(기록은 남아 다시 열면 이어진다) */
const IDLE_CLOSE = 10 * 60_000;
const IMAGE_TYPES = { png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", gif: "image/gif", webp: "image/webp" };

/** key → 대화. key는 「에이전트」 화면의 세션 번호와 같다(Claude는 세션 번호, Codex는 codex:번호). */
export const chats = new Map();
const watchers = new Set();

export function onChat(watcher) {
  watchers.add(watcher);
  return () => watchers.delete(watcher);
}

export function changed(chat) {
  for (const watcher of watchers) watcher(chat);
}

const randomId = () => crypto.randomUUID();

/** 대화를 떼어 낸 창에는 에이전트 연결이 없다. 그 창의 조작은 relay(이름, 대화, 인자들)로 첫 창에 맡긴다 */
let relay = null;
export const relayTo = (send) => (relay = send);

function newChat(agent, id, cwd, title = "") {
  return {
    key: agent === "codex" ? `codex:${id}` : id,
    agent,
    id,
    cwd,
    title,
    items: [],
    cards: [],
    status: "closed",
    login: null,
    unread: false,
    lastActive: Date.now(),
    /** 고른 모델(목록의 값)·추론 강도·권한 모드. 프로그램이 알려 준 실제 모델 이름은 modelNow */
    model: "",
    effort: "",
    /** 실행 권한(chatmodes.js의 값). mode는 고른 것, modeNow는 에이전트가 알려 준 실제 적용값 */
    mode: "",
    modeNow: "",
    modeNote: "",
    modelNow: "",
    /** 응답 중에 미리 보낸 메시지. 답이 끝나면 앞에서부터 하나씩 나간다 */
    queue: [],
    queueHeld: false,
    retryText: null,
    history: false,
  };
}

/* ── 공통: 말·단계 쌓기 ── */

function push(chat, item) {
  chat.items.push({ time: new Date().toISOString(), ...item });
  chat.lastActive = chat.activeAt = Date.now();
}

function streamText(chat, streamId, delta, phase = "") {
  let item = chat.items.findLast((entry) => entry.streamId === streamId);
  if (!item) {
    item = { role: "agent", text: "", streamId, phase, streaming: true, time: new Date().toISOString() };
    chat.items.push(item);
  }
  item.text += delta;
  chat.lastActive = chat.activeAt = Date.now();
}

/** phase: 「commentary」는 일하는 중의 안내, 「final」은 마지막 답변 */
function finishText(chat, streamId, text, phase = "") {
  const item = streamId && chat.items.findLast((entry) => entry.streamId === streamId);
  if (item) {
    item.text = text || item.text;
    item.phase = phase || item.phase;
    item.streaming = false;
  } else if (text?.trim()) {
    push(chat, { role: "agent", text, phase });
  }
}

/** 파일을 만들거나 고치는 Claude 도구 — 「이 세션이 만든 것」에 바로 올린다 */
const WRITE_TOOLS = new Set(["Write", "Edit", "MultiEdit", "NotebookEdit"]);

function stepLine(name, input = {}) {
  const keys = ["command", "file_path", "path", "pattern", "url", "description", "prompt"];
  const detail = keys.map((key) => input[key]).find((value) => typeof value === "string" && value);
  const first = (detail || "").split("\n")[0].slice(0, 200);
  return first ? `${name} · ${first}` : name;
}

function addCard(chat, card) {
  chat.cards.push({ at: Date.now(), ...card });
  chat.lastActive = chat.activeAt = Date.now();
  changed(chat);
}

function dropCard(chat, match) {
  const before = chat.cards.length;
  chat.cards = chat.cards.filter((card) => !match(card));
  if (chat.cards.length !== before) changed(chat);
}

const endWatchers = new Set();

/** 한 차례의 답이 끝났을 때: watcher(대화, 오류로 끝났는지) */
export const onTurnEnd = (watcher) => endWatchers.add(watcher);

function turnEnded(chat, failed = false) {
  const stopped = chat.stopping;
  chat.stopping = false;
  chat.status = "idle";
  if (stopped) push(chat, { role: "note", text: "여기서 멈췄어요" });
  for (const item of chat.items) item.streaming = false;
  chat.unread = true;
  chat.lastActive = chat.activeAt = chat.seenAt = Date.now();
  for (const watcher of endWatchers) watcher(chat, failed || Boolean(stopped));
  changed(chat);
  checkAnswer(chat, chat.items.findLast((item) => item.role === "agent"));
  // 오류로 끝난 뒤 이어 보내면 남은 메시지까지 줄줄이 실패한다. 사용자가 누를 때까지 붙들어 둔다
  if (failed && !stopped && chat.queue.length) chat.queueHeld = true;
  else sendNext(chat);
}

function sendNext(chat) {
  const next = chat.queue.shift();
  if (!next) return;
  chat.queueHeld = false;
  send(chat, next.text, next.files, next.by, next.via);
}

function needLogin(chat, message) {
  chat.login = { state: "need", message };
  chat.status = "idle";
  chat.queueHeld = chat.queue.length > 0;
  changed(chat);
}

/* ── 고를 거리: 모델·추론 강도·권한 모드·「/」 명령 ── */

/** Codex는 「/」 명령을 규약 요청으로 바꿔 보낸다 */
const CODEX_COMMANDS = [
  { name: "compact", note: "컨텍스트 압축 — 지난 대화를 요약해 컨텍스트 공간을 확보해요" },
  { name: "review", note: "코드 리뷰 — 커밋하지 않은 변경을 검토해요" },
];

// Claude가 주는 「Default (recommended)」는 Codex 쪽과 같은 이름으로
const modelLabel = (value, name) => (value === "default" ? "기본 모델" : name || value);

/** 에이전트마다 마지막으로 받은 목록. 프로그램을 띄우기 전에도 고를 수 있게 남겨 둔다 */
const savedClaude = settings.agentCatalog?.claude;
export const catalogs = {
  claude: savedClaude
    ? {
        ...savedClaude,
        models: (savedClaude.models || []).map((model) => ({
          ...model,
          label: modelLabel(model.value, model.label),
        })),
      }
    : null,
  codex: settings.agentCatalog?.codex || null,
};

function keepCatalog(agent, catalog) {
  catalogs[agent] = catalog;
  setSetting("agentCatalog", { ...catalogs });
  for (const chat of chats.values()) if (chat.agent === agent) changed(chat);
}

const short = (text = "", size = 140) => (text.length > size ? `${text.slice(0, size)}…` : text);

function claudeCatalog(body) {
  return {
    models: (body.models || []).map((model) => ({
      value: model.value,
      label: modelLabel(model.value, model.displayName),
      note: model.description || "",
      efforts: model.supportedEffortLevels || [],
    })),
    commands: (body.commands || []).map((command) => ({
      name: command.name,
      note: short((command.description || "").replace(command.descriptionEnding || "", "")),
      hint: command.argumentHint || "",
    })),
  };
}

/** 프로그램을 띄우지 않은 대화에서도 목록을 볼 수 있게, 한 번만 잠깐 띄워 받아 둔다 */
let fetching = {};
export function fetchCatalog(agent, cwd) {
  if (relay || catalogs[agent] || fetching[agent]) return;
  fetching[agent] = (agent === "codex" ? codex.catalog() : claude.catalogOnce(cwd))
    .catch(() => {})
    .finally(() => (fetching[agent] = null));
}

/** 모델·추론 강도·권한 바꾸기 — 열린 Claude 프로그램엔 바로, Codex는 다음 메시지부터 */
export async function setOption(chat, name, value) {
  if (relay) return relay("setOption", chat, [name, value]);
  if (name === "mode") return setMode(chat, value);
  chat[name] = value;
  changed(chat);
  if (chat.agent !== "claude" || chat.status === "closed" || chat.status === "starting") return;
  try {
    await claude.apply(chat, name);
  } catch (error) {
    push(chat, { role: "note", text: `바꾸지 못했어요 — ${error.message || error}` });
    changed(chat);
  }
}

/** 권한 바꾸기. 에이전트가 받아들이지 않으면 앞 값으로 되돌리고 까닭을 남긴다 */
async function setMode(chat, value) {
  const before = chat.mode;
  if (value === before && value === chat.modeNow) return;
  chat.mode = value;
  chat.modeNote = "";
  changed(chat);
  const open = chat.status !== "closed" && chat.status !== "starting";
  if (open && chat.agent === "claude") {
    try {
      await claude.apply(chat, "mode");
      chat.modeNow = value;
    } catch (error) {
      chat.mode = before;
      chat.modeNote = `「${modeLabel(value)}」으로 바꾸지 못했어요 — ${error.message || error}`;
      changed(chat);
      return;
    }
  }
  rememberMode(chat);
  changed(chat);
}

/** 에이전트가 알려 준 실제 적용값을 받는다 */
function noteMode(chat, value) {
  if (!value || chat.modeNow === value) return;
  chat.modeNow = value;
  // 계획을 마치고 스스로 푸는 것처럼 에이전트 쪽에서 바뀐 것도 고른 값으로 이어받는다
  chat.mode = value;
  rememberMode(chat);
  changed(chat);
}

/* ── Claude Code ── */

const claude = {
  process: (chat) => `claude:${chat.procId || chat.id}`,

  async open(chat, { isNew, fork, model }) {
    chat.procId = randomId();
    chat.waiting = new Map();
    const wanted = isKnownMode(chat.mode) ? chat.mode : "";
    const mode = wanted && modeFor(wanted).claude;
    const options = isNew
      ? { sessionId: chat.id, model, mode }
      : { resume: chat.forkFrom || chat.id, fork: Boolean(fork), model, mode };
    await invoke("agentchat_start", {
      chat: this.process(chat),
      kind: "claude",
      cwd: chat.cwd,
      options,
    });
    procs.set(this.process(chat), chat);
    // 명령·모델 목록을 받고, 고른 추론 강도·권한 모드를 첫 말 전에 맞춘다(줄 순서대로 처리된다)
    this.control(chat, { subtype: "initialize" })
      .then((body) => keepCatalog("claude", claudeCatalog(body)))
      .catch(() => {});
    if (chat.effort) this.apply(chat, "effort").catch(() => {});
    if (wanted) {
      // 시작 인자가 받아들여졌는지 한 번 더 확인한다. 안 됐으면 Claude가 알려 줄 실제 값을 기다린다
      this.apply(chat, "mode").then(
        () => noteMode(chat, wanted),
        (error) => {
          chat.mode = chat.modeNow = "";
          chat.modeNote = `「${modeLabel(wanted)}」으로 시작하지 못했어요 — ${error.message || error}`;
          changed(chat);
        },
      );
    }
  },

  apply(chat, name) {
    const value = chat[name];
    const request = {
      model: { subtype: "set_model", model: value || "default" },
      effort: { subtype: "apply_flag_settings", settings: { effortLevel: value || null } },
      mode: { subtype: "set_permission_mode", mode: modeFor(value).claude },
    }[name];
    return this.control(chat, request);
  },

  /** 대화 없이 띄워 목록만 받고 내린다(기록 파일은 말을 보내야 생긴다) */
  async catalogOnce(cwd) {
    const probe = newChat("claude", randomId(), cwd || homeDir());
    probe.procId = randomId();
    probe.waiting = new Map();
    await invoke("agentchat_start", { chat: this.process(probe), kind: "claude", cwd: probe.cwd, options: {} });
    procs.set(this.process(probe), probe);
    const late = new Promise((_, reject) => setTimeout(() => reject(new Error("늦음")), 30_000));
    try {
      const body = await Promise.race([this.control(probe, { subtype: "initialize" }), late]);
      keepCatalog("claude", claudeCatalog(body));
    } finally {
      this.close(probe);
    }
  },

  write(chat, message) {
    return invoke("agentchat_write", { chat: this.process(chat), line: JSON.stringify(message) });
  },

  control(chat, request) {
    const requestId = randomId();
    const answer = new Promise((resolve, reject) => chat.waiting.set(requestId, { resolve, reject }));
    this.write(chat, { type: "control_request", request_id: requestId, request });
    return answer;
  },

  /** now: 하던 작업을 멈추지 않고 다음 도구 사용 사이에 끼워 넣는다 */
  async send(chat, text, files, now = false) {
    const content = [{ type: "text", text: withFileNotes(text, files) }];
    for (const file of files) {
      const media = IMAGE_TYPES[file.split(".").pop().toLowerCase()];
      if (!media) continue;
      const bytes = await invoke("read_bytes", { path: file });
      content.push({ type: "image", source: { type: "base64", media_type: media, data: base64(bytes) } });
    }
    await this.write(chat, {
      type: "user",
      message: { role: "user", content },
      parent_tool_use_id: null,
      ...(now ? { priority: "next" } : {}),
    });
  },

  line(chat, message) {
    // 하위 에이전트의 속말은 부모 대화에 섞지 않는다(자식 세션으로 따로 본다)
    if (message.parent_tool_use_id) return;
    switch (message.type) {
      case "system":
        if (message.subtype === "init") {
          chat.modelNow = message.model || chat.modelNow;
          if (message.session_id && message.session_id !== chat.id) rekey(chat, message.session_id);
        }
        if (message.permissionMode) noteMode(chat, claudeModeOf(message.permissionMode));
        return;
      case "stream_event": {
        const event = message.event || {};
        if (event.type === "message_start") {
          chat.messageId = event.message?.id || randomId();
          chat.streamId = `${chat.messageId}:0`;
          // 끼워 넣은 메시지는 앞 답이 끝난 뒤 저절로 새 답을 시작하기도 한다
          if (chat.status === "idle") chat.status = "working";
        }
        if (event.type === "content_block_start") chat.streamId = `${chat.messageId}:${event.index}`;
        if (event.type === "content_block_delta" && event.delta?.type === "text_delta") {
          streamText(chat, chat.streamId, event.delta.text);
          changed(chat);
        }
        if (event.type === "message_delta" && event.delta?.stop_reason) {
          const phase = event.delta.stop_reason === "tool_use" ? "commentary" : "final";
          for (const item of chat.items) {
            if (item.streamId?.startsWith(`${chat.messageId}:`)) item.phase = phase;
          }
          changed(chat);
        }
        return;
      }
      case "assistant": {
        if (message.error === "authentication_failed" || message.error === "oauth_org_not_allowed") {
          needLogin(chat, "Claude 로그인이 만료됐어요");
          return;
        }
        for (const part of message.message?.content || []) {
          if (part.type === "text") {
            const open = chat.items.find(
              (item) => item.streaming && item.streamId?.startsWith(`${message.message.id}:`),
            );
            finishText(chat, open?.streamId, part.text);
          }
          if (part.type === "tool_use") {
            push(chat, {
              role: "step",
              text: stepLine(part.name, part.input),
              stepId: part.id,
              files: WRITE_TOOLS.has(part.name) ? [part.input?.file_path || part.input?.notebook_path].filter(Boolean) : undefined,
            });
          }
        }
        changed(chat);
        return;
      }
      case "user":
        for (const part of message.message?.content || []) {
          if (part.type !== "tool_result") continue;
          const step = chat.items.findLast((item) => item.stepId === part.tool_use_id);
          if (!step) continue;
          step.failed = Boolean(part.is_error);
          const images = [].concat(part.content || []).filter((item) => item?.type === "image");
          if (images.length) step.images = images.map((image) => keepImage(image.source, step.text));
        }
        changed(chat);
        return;
      case "result":
        if (message.is_error && message.subtype !== "success" && !chat.stopping) {
          push(chat, { role: "note", text: message.result || "응답을 완료하지 못했어요" });
        }
        turnEnded(chat, Boolean(message.is_error));
        return;
      case "control_request":
        if (message.request?.subtype === "can_use_tool") this.ask(chat, message);
        return;
      case "control_cancel_request":
        dropCard(chat, (card) => card.requestId === message.request_id);
        return;
      case "control_response": {
        const response = message.response || {};
        const waiter = chat.waiting.get(response.request_id);
        if (!waiter) return;
        chat.waiting.delete(response.request_id);
        response.subtype === "error"
          ? waiter.reject(new Error(response.error || "요청이 거절됐어요"))
          : waiter.resolve(response.response || {});
        return;
      }
      case "auth_status":
        if (message.error) needLogin(chat, message.error);
        return;
    }
  },

  ask(chat, message) {
    const request = message.request;
    if (request.tool_name === "AskUserQuestion") {
      addCard(chat, {
        kind: "question",
        requestId: message.request_id,
        input: request.input,
        questions: (request.input?.questions || []).map((question) => ({
          id: question.question,
          header: question.header || "",
          text: question.question,
          multi: Boolean(question.multiSelect),
          options: (question.options || []).map((option) => ({
            label: option.label,
            note: option.description || "",
          })),
        })),
      });
      return;
    }
    addCard(chat, {
      kind: "permission",
      requestId: message.request_id,
      title: request.title || request.display_name || request.tool_name,
      detail: stepLine(request.tool_name, request.input),
      reason: request.description || request.decision_reason || "",
      input: request.input,
      always: (request.permission_suggestions || []).length ? request.permission_suggestions : null,
    });
  },

  answer(chat, card, choice) {
    let response;
    if (card.kind === "question") {
      response = { behavior: "allow", updatedInput: { ...card.input, answers: choice } };
    } else if (choice === "deny") {
      response = { behavior: "deny", message: "사용자가 허용하지 않았어요" };
    } else {
      response = { behavior: "allow", updatedInput: card.input };
      if (choice === "always" && card.always) response.updatedPermissions = card.always;
    }
    return this.write(chat, {
      type: "control_response",
      response: { subtype: "success", request_id: card.requestId, response },
    });
  },

  interrupt(chat) {
    return this.control(chat, { subtype: "interrupt" });
  },

  close(chat) {
    procs.delete(this.process(chat));
    return invoke("agentchat_stop", { chat: this.process(chat) });
  },

  /** 이 PC 브라우저로 로그인. 원격 기기에서는 manualUrl을 보여 주고 받은 코드를 loginCode로 넣는다. */
  async login(chat, { console = false } = {}) {
    const urls = await this.control(chat, {
      subtype: "claude_authenticate",
      loginWithClaudeAi: !console,
    });
    chat.login = { state: "browser", manualUrl: urls.manualUrl };
    changed(chat);
    await openUrl(urls.automaticUrl || urls.manualUrl);
    await this.control(chat, { subtype: "claude_oauth_wait_for_completion" });
  },

  async loginCode(chat, pasted) {
    const [authorizationCode, state = ""] = pasted.trim().split("#");
    await this.control(chat, { subtype: "claude_oauth_callback", authorizationCode, state });
  },
};

/* ── Codex ── */

const codex = {
  started: null,
  nextId: 1,
  waiting: new Map(),
  threads: new Map(),
  loginWaiter: null,

  async ensure() {
    if (!this.started) {
      this.started = (async () => {
        await invoke("agentchat_start", { chat: "codex", kind: "codex", cwd: homeDir() });
        await this.rpc("initialize", {
          clientInfo: { name: "hanseditor", title: "코단스", version: settings.appVersion || "3" },
          capabilities: null,
        });
        this.write({ jsonrpc: "2.0", method: "initialized" });
        // 코단스 안내·스킬·작업실 도구는 이 앱이 띄운 Codex에만(사용자 config.toml은 그대로)
        this.extras = await invoke("agent_session_extras", { kind: "codex" }).catch(() => null);
        if (this.extras?.skillsRoots?.length) {
          await this.rpc("skills/extraRoots/set", { extraRoots: this.extras.skillsRoots }).catch(() => {});
        }
      })().catch((error) => {
        this.started = null;
        throw error;
      });
    }
    return this.started;
  },

  write(message) {
    return invoke("agentchat_write", { chat: "codex", line: JSON.stringify(message) });
  },

  rpc(method, params) {
    const id = this.nextId++;
    const answer = new Promise((resolve, reject) => this.waiting.set(id, { resolve, reject }));
    this.write({ jsonrpc: "2.0", id, method, params });
    return answer;
  },

  /** 모델 목록과 그 폴더의 스킬(「/」 명령으로 보인다) */
  async catalog(cwd = "") {
    await this.ensure();
    const [models, skills] = await Promise.all([
      this.rpc("model/list", {}),
      this.rpc("skills/list", cwd ? { cwds: [cwd] } : {}).catch(() => ({ data: [] })),
    ]);
    const skillList = (skills.data || []).flatMap((entry) => entry.skills || []).filter((skill) => skill.enabled);
    keepCatalog("codex", {
      models: (models.data || [])
        .filter((model) => !model.hidden)
        .map((model) => ({
          value: model.model,
          label: model.displayName || model.model,
          note: model.description || "",
          efforts: (model.supportedReasoningEfforts || []).map((entry) => entry.reasoningEffort),
        })),
      commands: [
        ...CODEX_COMMANDS,
        ...skillList.map((skill) => ({ name: skill.name, note: short(skill.description), skill: skill.path })),
      ],
    });
  },

  async open(chat, { isNew, fork, model }) {
    await this.ensure();
    this.catalog(chat.cwd).catch(() => {});
    const extra = model ? { model } : {};
    const extras = this.extras;
    // 별도 계정으로 실행하면 G드라이브처럼 이 계정에만 보이는 드라이브를 열지 못한다(D-03)
    extra.config = { ...CODEX_SANDBOX };
    if (isKnownMode(chat.mode)) {
      const { approvalPolicy, approvalsReviewer, sandbox } = modeFor(chat.mode).codex;
      Object.assign(extra, { approvalPolicy, approvalsReviewer, sandbox });
    }
    if (extras?.instructions) extra.developerInstructions = extras.instructions;
    if (extras?.servers) {
      for (const [name, server] of Object.entries(extras.servers)) {
        extra.config[`mcp_servers.${name}`] = server;
      }
    }
    let result;
    if (isNew) result = await this.rpc("thread/start", { cwd: chat.cwd, ...extra });
    else if (fork) result = await this.rpc("thread/fork", { threadId: chat.forkFrom, ...extra });
    else result = await this.rpc("thread/resume", { threadId: chat.id, excludeTurns: true, ...extra });
    const threadId = result.thread?.id;
    if (threadId && threadId !== chat.id) rekey(chat, threadId);
    chat.modelNow = result.thread?.model || result.model || chat.modelNow;
    noteMode(chat, codexModeOf(result));
    this.threads.set(chat.id, chat);
  },

  /** now: 진행 중인 응답에 바로 끼워 넣는다 */
  async send(chat, text, files, now = false) {
    const command = text.trim().match(/^\/(compact|review)\b/)?.[1];
    if (command === "compact") return this.rpc("thread/compact/start", { threadId: chat.id });
    if (command === "review") {
      return this.rpc("review/start", { threadId: chat.id, target: { type: "uncommittedChanges" } });
    }
    const input = [{ type: "text", text: withFileNotes(text, files), text_elements: [] }];
    for (const file of files) {
      if (IMAGE_TYPES[file.split(".").pop().toLowerCase()]) input.push({ type: "localImage", path: file });
    }
    // 「$스킬이름」으로 부른 스킬은 Codex 앱처럼 스킬 입력으로 붙인다
    for (const skill of catalogs.codex?.commands || []) {
      if (skill.skill && text.includes(`$${skill.name}`)) input.push({ type: "skill", name: skill.name, path: skill.skill });
    }
    if (now) {
      await this.rpc("turn/steer", { threadId: chat.id, input, expectedTurnId: chat.turnId });
      return;
    }
    const options = {};
    if (isKnownMode(chat.mode) && chat.mode !== chat.modeNow) {
      const { approvalPolicy, approvalsReviewer, policy } = modeFor(chat.mode).codex;
      Object.assign(options, { approvalPolicy, approvalsReviewer, sandboxPolicy: policy });
    }
    if (chat.model) options.model = chat.model;
    if (chat.effort) options.effort = chat.effort;
    await this.rpc("turn/start", { threadId: chat.id, input, ...options });
  },

  line(message) {
    if (message.id !== undefined && !message.method) {
      const waiter = this.waiting.get(message.id);
      if (!waiter) return;
      this.waiting.delete(message.id);
      message.error ? waiter.reject(new Error(message.error.message)) : waiter.resolve(message.result);
      return;
    }
    const params = message.params || {};
    if (message.method === "account/login/completed") return this.loginDone(params);
    const chat = this.threads.get(params.threadId);
    if (!chat) return;
    if (message.id !== undefined) return this.ask(chat, message);
    this.notice(chat, message.method, params);
  },

  notice(chat, method, params) {
    switch (method) {
      case "turn/started":
        chat.status = "working";
        chat.turnId = params.turn?.id;
        changed(chat);
        return;
      case "item/agentMessage/delta":
        streamText(chat, params.itemId, params.delta, chat.phases?.[params.itemId]);
        changed(chat);
        return;
      case "thread/settings/updated":
        noteMode(chat, codexModeOf(params.threadSettings || {}));
        return;
      case "item/started": {
        const item = params.item || {};
        if (item.type === "agentMessage") {
          chat.phases = { ...chat.phases, [item.id]: codexPhase(item.phase) };
          return;
        }
        if (item.type === "commandExecution") {
          push(chat, { role: "step", text: `명령 · ${String(item.command).split("\n")[0]}`, stepId: item.id });
        } else if (item.type === "fileChange") {
          const files = (item.changes || []).map((change) => change.path).join(", ");
          push(chat, {
            role: "step",
            text: `파일 · ${files}`,
            stepId: item.id,
            files: (item.changes || []).map((change) => change.path),
          });
        } else if (item.type === "mcpToolCall" || item.type === "webSearch") {
          push(chat, { role: "step", text: stepLine(item.tool || item.type, item.arguments || item) });
        } else return;
        changed(chat);
        return;
      }
      case "item/completed": {
        const item = params.item || {};
        if (item.type === "agentMessage") finishText(chat, item.id, item.text, codexPhase(item.phase));
        if (item.type === "imageView") {
          const image = imageAt(item.path);
          push(chat, { role: "step", text: `이미지 열람 · ${image.path}`, images: [image] });
        }
        if (item.type === "imageGeneration" || item.kind === "image_gen.generation") {
          const image = item.savedPath
            ? imageAt(item.savedPath)
            : item.result && keepImage({ data: item.result, media_type: "image/png" }, "생성한 이미지");
          if (image) push(chat, { role: "picture", text: "", images: [image] });
        }
        if (item.type === "commandExecution" || item.type === "fileChange") {
          const step = chat.items.findLast((entry) => entry.stepId === item.id);
          if (step) step.failed = item.status === "failed" || item.status === "declined";
        }
        changed(chat);
        return;
      }
      case "turn/completed":
        if (params.turn?.error) push(chat, { role: "note", text: params.turn.error.message });
        turnEnded(chat, params.turn?.status === "failed");
        return;
      case "error":
        if (params.error?.codexErrorInfo === "unauthorized") needLogin(chat, "ChatGPT 로그인이 만료됐어요");
        else if (!params.willRetry) push(chat, { role: "note", text: params.error?.message || "오류가 났어요" });
        changed(chat);
        return;
      case "serverRequest/resolved":
        dropCard(chat, (card) => card.rpcId === params.requestId);
        return;
    }
  },

  ask(chat, message) {
    const params = message.params || {};
    const base = { rpcId: message.id, method: message.method };
    if (message.method === "item/tool/requestUserInput") {
      addCard(chat, {
        ...base,
        kind: "question",
        questions: (params.questions || []).map((question) => ({
          id: question.id,
          header: question.header || "",
          text: question.question,
          multi: false,
          secret: question.isSecret,
          options: (question.options || []).map((option) => ({
            label: option.label,
            note: option.description || "",
          })),
        })),
      });
      return;
    }
    const isCommand = message.method === "item/commandExecution/requestApproval";
    const isFile = message.method === "item/fileChange/requestApproval";
    addCard(chat, {
      ...base,
      kind: "permission",
      title: isCommand ? "명령 실행" : isFile ? "파일 수정" : "권한 확장",
      detail: isCommand ? params.command : isFile ? params.grantRoot || "" : JSON.stringify(params.permissions),
      reason: params.reason || "",
      permissions: params.permissions,
      always: isCommand || isFile ? true : null,
    });
  },

  answer(chat, card, choice) {
    let result;
    if (card.kind === "question") {
      const answers = {};
      for (const [id, value] of Object.entries(choice)) {
        answers[id] = { answers: String(value).split(", ").filter(Boolean) };
      }
      result = { answers };
    } else if (card.method === "item/permissions/requestApproval") {
      result =
        choice === "deny"
          ? { permissions: {}, scope: "turn" }
          : { permissions: card.permissions || {}, scope: choice === "always" ? "session" : "turn" };
    } else {
      result = { decision: choice === "deny" ? "decline" : choice === "always" ? "acceptForSession" : "accept" };
    }
    dropCard(chat, (entry) => entry === card);
    return this.write({ jsonrpc: "2.0", id: card.rpcId, result });
  },

  interrupt(chat) {
    return chat.turnId ? this.rpc("turn/interrupt", { threadId: chat.id, turnId: chat.turnId }) : null;
  },

  async close(chat) {
    this.threads.delete(chat.id);
    if (!this.threads.size) {
      this.started = null;
      await invoke("agentchat_stop", { chat: "codex" });
    } else {
      // 다른 스레드가 남아 프로그램은 두되, 이 스레드는 내려 다음에 열 때 기록을 새로 읽게 한다
      await this.rpc("thread/unsubscribe", { threadId: chat.id }).catch(() => {});
    }
  },

  async login(chat, { device = false } = {}) {
    await this.ensure();
    const started = await this.rpc("account/login/start", { type: device ? "chatgptDeviceCode" : "chatgpt" });
    chat.login = device
      ? { state: "code", url: started.verificationUrl, code: started.userCode }
      : { state: "browser" };
    changed(chat);
    if (!device) await openUrl(started.authUrl);
    await new Promise((resolve, reject) => (this.loginWaiter = { resolve, reject }));
  },

  loginDone(params) {
    const waiter = this.loginWaiter;
    this.loginWaiter = null;
    if (!waiter) return;
    params.success ? waiter.resolve() : waiter.reject(new Error(params.error || "로그인하지 못했어요"));
  },
};

const DRIVERS = { claude, codex };
/** 프로그램 이름(Rust 쪽 대화 이름) → Claude 대화 */
const procs = new Map();

/* ── 도우미 ── */

const codexPhase = (phase) => ({ commentary: "commentary", final_answer: "final" })[phase] || "";

/** 에이전트가 대화로 보내온 그림. 파일이 없으므로 화면이 켜져 있는 동안 들고 있는다 */
const keepImage = ({ data, media_type: type }, name) => ({
  path: `live:${randomId()}`,
  name,
  kind: "이미지",
  exists: true,
  url: URL.createObjectURL(
    new Blob([Uint8Array.from(atob(data), (letter) => letter.charCodeAt(0))], { type }),
  ),
});

/** 이 PC에 있는 그림 파일. Codex는 file:/// 주소로 알려 주기도 한다 */
function imageAt(address) {
  const path = localTarget(address)?.path || address;
  return { path, name: path.split(/[\\/]/).pop(), kind: "이미지", exists: true };
}

/** 새 Codex 대화는 스레드 id를 받으면 키가 바뀐다 — 옛 키로 찾아도 같은 대화 */
const aliases = new Map();

export const realKey = (key) => aliases.get(key) || key;

const keyWatchers = new Set();

/** 새 대화의 키가 정해졌을 때: watcher(앞 키, 새 키) */
export const onRekey = (watcher) => keyWatchers.add(watcher);

/** 대화의 세션 번호를 바꾼다 */
export function rekey(chat, id) {
  chats.delete(chat.key);
  const oldKey = chat.key;
  if (chat.agent === "codex") codex.threads.delete(chat.id);
  chat.id = id;
  chat.key = chat.agent === "codex" ? `codex:${id}` : id;
  chats.set(chat.key, chat);
  aliases.set(oldKey, chat.key);
  for (const watcher of keyWatchers) watcher(oldKey, chat.key);
  changed(chat);
}

function withFileNotes(text, files) {
  const others = files.filter((file) => !IMAGE_TYPES[file.split(".").pop().toLowerCase()]);
  return others.length ? `${text}\n\n${others.map((file) => `@${file}`).join("\n")}` : text;
}

function base64(bytes) {
  const array = bytes instanceof ArrayBuffer ? new Uint8Array(bytes) : Uint8Array.from(bytes);
  let binary = "";
  for (let index = 0; index < array.length; index += 0x8000) {
    binary += String.fromCharCode(...array.subarray(index, index + 0x8000));
  }
  return btoa(binary);
}

let home = "";
function homeDir() {
  return home || "C:\\";
}

/* ── 바깥에 여는 것 ── */

export function chatOf(key) {
  return chats.get(realKey(key));
}

/** 기록에 있는 세션을 대화로 연다(아직 프로그램은 띄우지 않는다 — 처음 말할 때 띄운다) */
export function chatFor(session, key) {
  key = realKey(key);
  if (chats.has(key)) return chats.get(key);
  const agent = key.startsWith("codex:") ? "codex" : "claude";
  const id = agent === "codex" ? key.slice(6) : key;
  const chat = newChat(agent, id, session?.cwd || "", session?.title || "");
  chat.mode = savedMode(key);
  chats.set(key, chat);
  return chat;
}

/** 지난 대화를 기록에서 깐다(한 번만) */
export async function loadHistory(chat) {
  if (chat.history || chat.isNew) return;
  chat.history = chat.loading = true;
  try {
    const items = await invoke("agentchat_history", { agent: chat.agent, id: chat.id, limit: HISTORY_ITEMS });
    chat.items = [...items.map((item) => ({ ...item, old: true })), ...chat.items];
    chat.historyMore = items.length >= HISTORY_ITEMS;
    chat.seenAt = Date.now();
  } catch (error) {
    chat.missing = true;
    chat.items.unshift({ role: "note", text: String(error), old: true });
  }
  chat.loading = false;
  changed(chat);
}

/** 새 대화. 첫 말을 보낼 때 프로그램이 뜬다. */
/** 한 마디도 안 한 새 대화는 다른 대화로 옮길 때 버린다 */
export function discardIfEmpty(key) {
  key = realKey(key);
  const chat = chats.get(key);
  if (!chat?.isNew || chat.items.length || chat.status !== "closed") return;
  chats.delete(key);
  changed(chat);
}

export function startChat(agent, cwd, { model = "", mode = newChatMode() } = {}) {
  const id = agent === "codex" ? `new-${randomId()}` : randomId();
  const chat = newChat(agent, id, cwd, "새 대화");
  chat.isNew = true;
  // 이 앱에서 시작한 대화는 지난 기록이 없다 — 나중에 기록을 읽어 앞에 붙이면 같은 말이 두 번 보인다
  chat.history = true;
  chat.model = model;
  chat.mode = mode;
  chats.set(chat.key, chat);
  changed(chat);
  return chat;
}

/** 지난 세션에서 갈라 새 세션으로 잇는다(D-4 다른 곳에서 쓰는 중일 때) */
export function forkChat(source) {
  const chat = newChat(source.agent, `fork-${randomId()}`, source.cwd, `${source.title} (포크)`);
  chat.forkFrom = source.id;
  chat.mode = isKnownMode(source.modeNow) ? source.modeNow : source.mode;
  chat.model = source.model;
  chat.effort = source.effort;
  chat.items = source.items.map((item) => ({ ...item, old: true }));
  chat.history = true;
  chats.set(chat.key, chat);
  changed(chat);
  return chat;
}

async function ensureOpen(chat) {
  if (chat.status !== "closed") return;
  chat.status = "starting";
  changed(chat);
  const driver = DRIVERS[chat.agent];
  try {
    await driver.open(chat, { isNew: chat.isNew, fork: Boolean(chat.forkFrom), model: chat.model });
    chat.isNew = false;
    chat.forkFrom = null;
    chat.status = "idle";
    rememberMode(chat);
  } catch (error) {
    chat.status = "closed";
    push(chat, { role: "note", text: `열지 못했어요 — ${error.message || error}` });
    changed(chat);
    throw error;
  }
}

/** 지난 대화를 한 번에 읽어 오는 수 */
const HISTORY_ITEMS = 200;

/** 이 앱이 마지막으로 본 때보다 이만큼 늦은 말이 기록에 있으면 다른 앱에서 한 말로 본다 */
const CATCH_UP_MARGIN = 1_000;

/**
 * 같은 세션을 Claude 앱·Codex 앱에서도 쓰는 경우: 그쪽에서 한 말을 이 앱의 프로그램은 모른다.
 * 보내기 전에 기록이 늘었으면 프로그램을 다시 띄워 최신 기록부터 이어 가고, 화면의 지난 대화도 다시 깐다.
 */
async function catchUp(chat) {
  if (chat.isNew || chat.forkFrom || !chat.seenAt) return;
  const touched = await invoke("agentchat_touched", { agent: chat.agent, id: chat.id }).catch(() => 0);
  if (touched <= chat.seenAt) return;
  // 제목 붙이기 같은 기록 손질도 파일을 고치므로, 실제로 새 말이 있는지 본다
  const items = await invoke("agentchat_history", { agent: chat.agent, id: chat.id, limit: HISTORY_ITEMS }).catch(() => null);
  const said = (items || []).filter((item) => item.role !== "step").map((item) => Date.parse(item.time) || 0);
  if (!said.length || Math.max(...said) <= chat.seenAt + CATCH_UP_MARGIN) return;
  if (chat.status === "idle") await close(chat);
  chat.items = items.map((item) => ({ ...item, old: true }));
  chat.seenAt = Date.now();
  push(chat, { role: "note", text: "다른 앱에서 이어 간 대화까지 다시 불러와 이어 가요" });
  noteDiverge(chat);
  changed(chat);
}

/** 말 보내기. files는 첨부할 파일 경로(그림은 그림으로, 나머지는 경로로 알린다). */
export async function send(chat, text, files = [], by = "", via = "") {
  if (!text.trim() && !files.length) return;
  await catchUp(chat);
  await ensureOpen(chat);
  push(chat, { role: "me", text, files, by, via });
  chat.retryText = { text, files };
  chat.status = "working";
  chat.unread = false;
  if (chat.title === "새 대화") chat.title = text.split("\n")[0].slice(0, 60);
  changed(chat);
  try {
    // 휴대폰에서 온 말은 에이전트가 짧게 답하도록 표시를 붙인다(공유 지침에 적힌 약속)
    await DRIVERS[chat.agent].send(chat, via === "phone" ? `(휴대폰) ${text}` : text, files);
  } catch (error) {
    push(chat, { role: "note", text: `보내지 못했어요 — ${error.message || error}` });
    chat.status = "idle";
    chat.queueHeld = chat.queue.length > 0;
    changed(chat);
  }
}

const isBusy = (chat) => chat.status === "working" || chat.status === "starting";

/** 응답 중이면 대기열에 넣고, 아니면 바로 보낸다. via는 "phone"(원격 기기) */
export function queueSend(chat, text, by = "", via = "", files = []) {
  if (relay) return relay("queueSend", chat, [text, by, via, files]);
  if (!text.trim() && !files.length) return;
  if (!isBusy(chat)) {
    send(chat, text, files, by, via);
    return;
  }
  chat.queue.push({ id: randomId(), text, files, by, via });
  changed(chat);
}

/** 대기 중인 메시지를 빼서 돌려준다(고치기·지우기) */
export function takeQueued(chat, id) {
  if (relay) return relay("takeQueued", chat, [id]);
  const at = chat.queue.findIndex((item) => item.id === id);
  if (at < 0) return null;
  const [item] = chat.queue.splice(at, 1);
  if (!chat.queue.length) chat.queueHeld = false;
  changed(chat);
  return item;
}

/** 대기 중인 메시지를 지금 보낸다. 응답 중이면 하던 작업을 멈추지 않고 이어서 전달한다 */
export async function sendQueuedNow(chat, id) {
  if (relay) return relay("sendQueuedNow", chat, [id]);
  const item = takeQueued(chat, id);
  if (!item) return;
  if (!isBusy(chat)) {
    await send(chat, item.text, item.files, item.by, item.via);
    return;
  }
  const said = { role: "me", ...item, midway: true };
  push(chat, said);
  changed(chat);
  try {
    await DRIVERS[chat.agent].send(chat, item.text, item.files, true);
  } catch {
    // 그사이 응답이 끝났거나 끼워 넣을 수 없는 작업이면 다시 맨 앞에 세운다
    chat.items.splice(chat.items.indexOf(said), 1);
    chat.queue.unshift(item);
    if (!isBusy(chat)) sendNext(chat);
    changed(chat);
  }
}

/** 허용·질문 카드에 답한다. 허용은 allow·always·deny, 질문은 {질문 id: 고른 답}. */
export async function answer(chat, card, choice, by = "") {
  if (relay) return relay("answer", chat, [card, choice, by]);
  await DRIVERS[chat.agent].answer(chat, card, choice);
  if (card.kind === "permission" && choice === "deny") noteDeny(chat, card.title || "");
  dropCard(chat, (entry) => entry === card);
  const label = card.kind === "question" ? "답변함" : { allow: "허용", always: "항상 허용", deny: "거부" }[choice];
  push(chat, { role: "note", text: `${label}${by ? ` (${by})` : ""} · ${card.title || "질문"}` });
  chat.status = "working";
  changed(chat);
}

export function interrupt(chat) {
  if (relay) return relay("interrupt", chat, []);
  if (chat.status !== "working") return;
  chat.stopping = true;
  changed(chat);
  DRIVERS[chat.agent].interrupt(chat)?.catch?.(() => {});
}

export async function close(chat) {
  if (relay) return relay("close", chat, []);
  if (chat.status === "closed") return;
  await DRIVERS[chat.agent].close(chat).catch(() => {});
  chat.status = "closed";
  chat.cards = [];
  changed(chat);
}

/** 로그인 이어 가기: 브라우저에서 로그인 → 끝나면 프로그램을 새로 띄워 보내려던 메시지를 다시 보낸다 */
export async function login(chat, { device = false, console = false } = {}) {
  if (relay) return relay("login", chat, [{ device, console }]);
  try {
    await ensureOpen(chat);
    await DRIVERS[chat.agent].login(chat, { device, console });
    await relaunch(chat);
  } catch (error) {
    chat.login = { state: "need", message: `로그인하지 못했어요 — ${error.message || error}` };
    changed(chat);
  }
}

/** 세션 목록에 넣지 않고 Claude 로그인만 한다(「AI 한 줄 요약」). 못 하면 그 까닭을 돌려준다 */
export async function loginOnce(cwd) {
  const chat = newChat("claude", randomId(), cwd, "로그인");
  chat.history = true;
  await login(chat);
  await close(chat);
  return chat.login?.message || "";
}

/** 원격 기기에서 받은 Claude 로그인 코드 넣기 */
export async function loginCode(chat, code) {
  await claude.loginCode(chat, code);
}

async function relaunch(chat) {
  chat.login = null;
  await close(chat);
  push(chat, { role: "note", text: "로그인했어요 — 이어서 보내요" });
  const retry = chat.retryText;
  if (retry) {
    chat.items.splice(chat.items.findLastIndex((item) => item.role === "me"), 1);
    await send(chat, retry.text, retry.files);
  } else {
    changed(chat);
  }
}

/** 지난 기록을 앞쪽으로 더 불러온다 */
export async function loadEarlier(chat) {
  if (relay) return relay("loadEarlier", chat, []);
  const limit = (chat.historyLimit || HISTORY_ITEMS) + HISTORY_ITEMS;
  const items = await invoke("agentchat_history", { agent: chat.agent, id: chat.id, limit });
  const [first] = chat.items;
  const at = items.findIndex((item) => item.time === first?.time && item.text === first?.text);
  chat.items = [...items.slice(0, Math.max(0, at)).map((item) => ({ ...item, old: true })), ...chat.items];
  chat.historyLimit = limit;
  chat.historyMore = at > 0 && items.length >= limit;
  changed(chat);
}

export function markRead(chat) {
  if (!chat.unread) return;
  chat.unread = false;
  changed(chat);
}

/** 내 차례인 대화: 허락·질문 카드가 있거나, 로그인이 필요하거나, 답이 끝나 아직 안 본 것 */
export const needsMe = (chat) => chat.cards.length > 0 || Boolean(chat.login) || chat.unread;

export function setHome(path) {
  home = path;
}

/* ── 출력 받기 ── */

listen("agentchat-line", ({ payload }) => {
  let message;
  try {
    message = JSON.parse(payload.line);
  } catch {
    return;
  }
  if (payload.chat === "codex") return codex.line(message);
  const chat = procs.get(payload.chat);
  if (chat) claude.line(chat, message);
});

listen("agentchat-exit", ({ payload }) => {
  if (payload.chat === "codex") {
    codex.started = null;
    for (const chat of codex.threads.values()) exited(chat, payload);
    codex.threads.clear();
    return;
  }
  const chat = procs.get(payload.chat);
  procs.delete(payload.chat);
  if (chat) exited(chat, payload);
});

function exited(chat, payload) {
  const wasWorking = chat.status === "working" || chat.status === "starting";
  chat.status = "closed";
  chat.cards = [];
  if (wasWorking) {
    const tail = (payload.stderr || []).slice(-3).join(" / ");
    push(chat, { role: "note", text: `에이전트가 멈췄어요${tail ? ` — ${tail}` : ""}` });
    chat.queueHeld = chat.queue.length > 0;
  }
  changed(chat);
}

/* ── 가볍게 유지: 쉬는 대화의 프로그램 내리기(D 가볍게 유지 — 10분·3개) ── */

export function sweep(viewing = []) {
  const keep = Number(settings.agentKeepOpen) || 3;
  const idle = [...chats.values()]
    .filter((chat) => chat.status === "idle" && !chat.cards.length && !viewing.includes(chat.key))
    .sort((a, b) => b.lastActive - a.lastActive);
  idle.forEach((chat, index) => {
    if (index >= keep || Date.now() - chat.lastActive > IDLE_CLOSE) close(chat);
  });
}
