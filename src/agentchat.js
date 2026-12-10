// 코단스 — 에이전트와 직접 대화: Claude Code(stream-json)·Codex(app-server JSON-RPC) 두 규약을
// 한 모양(말·단계·허락 카드·질문 카드·로그인)으로 바꾼다. 화면은 agentsessions.js가 그린다 (2026-12-08)
import { invoke } from "@tauri-apps/api/core";
import { openUrl } from "@tauri-apps/plugin-opener";
import { listen } from "./api.js";
import { settings, setSetting } from "./store.js";
import { checkAnswer, noteDeny, noteDiverge } from "./agentodd.js";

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

function changed(chat) {
  for (const watcher of watchers) watcher(chat);
}

const randomId = () => crypto.randomUUID();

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
    mode: "",
    modelNow: "",
    retryText: null,
    history: false,
  };
}

/* ── 공통: 말·단계 쌓기 ── */

function push(chat, item) {
  chat.items.push({ time: new Date().toISOString(), ...item });
  chat.lastActive = chat.activeAt = Date.now();
}

function streamText(chat, streamId, delta) {
  let item = chat.items.findLast((entry) => entry.streamId === streamId);
  if (!item) {
    item = { role: "agent", text: "", streamId, streaming: true, time: new Date().toISOString() };
    chat.items.push(item);
  }
  item.text += delta;
  chat.lastActive = chat.activeAt = Date.now();
}

function finishText(chat, streamId, text) {
  const item = streamId && chat.items.findLast((entry) => entry.streamId === streamId);
  if (item) {
    item.text = text || item.text;
    item.streaming = false;
  } else if (text?.trim()) {
    push(chat, { role: "agent", text });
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

function turnEnded(chat) {
  chat.status = "idle";
  chat.unread = true;
  chat.lastActive = chat.activeAt = chat.seenAt = Date.now();
  changed(chat);
  checkAnswer(chat, chat.items.findLast((item) => item.role === "agent"));
  const next = chat.queue?.shift();
  if (next) send(chat, next.text, next.files, next.by, next.via);
}

function needLogin(chat, message) {
  chat.login = { state: "need", message };
  chat.status = "idle";
  changed(chat);
}

/* ── 고를 거리: 모델·추론 강도·권한 모드·「/」 명령 ── */

/** Claude 권한 모드 — Claude Code 화면과 같은 이름 */
export const CLAUDE_MODES = [
  { value: "default", label: "권한 요청" },
  { value: "acceptEdits", label: "편집 자동 수락" },
  { value: "plan", label: "계획 모드" },
  { value: "auto", label: "자동 모드" },
];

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
  if (catalogs[agent] || fetching[agent]) return;
  fetching[agent] = (agent === "codex" ? codex.catalog() : claude.catalogOnce(cwd))
    .catch(() => {})
    .finally(() => (fetching[agent] = null));
}

/** 모델·추론 강도·권한 모드 바꾸기 — 열린 Claude 프로그램엔 바로, Codex는 다음 말부터 */
export async function setOption(chat, name, value) {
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

/* ── Claude Code ── */

const claude = {
  process: (chat) => `claude:${chat.procId || chat.id}`,

  async open(chat, { isNew, fork, model }) {
    chat.procId = randomId();
    chat.waiting = new Map();
    const options = isNew
      ? { sessionId: chat.id, model }
      : { resume: chat.forkFrom || chat.id, fork: Boolean(fork), model };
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
    if (chat.mode) this.apply(chat, "mode").catch(() => {});
  },

  apply(chat, name) {
    const value = chat[name];
    const request = {
      model: { subtype: "set_model", model: value || "default" },
      effort: { subtype: "apply_flag_settings", settings: { effortLevel: value || null } },
      mode: { subtype: "set_permission_mode", mode: value || "default" },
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

  async send(chat, text, files) {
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
        return;
      case "stream_event": {
        const event = message.event || {};
        if (event.type === "message_start") chat.streamId = event.message?.id || randomId();
        if (event.type === "content_block_delta" && event.delta?.type === "text_delta") {
          streamText(chat, chat.streamId, event.delta.text);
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
          if (part.type === "text") finishText(chat, message.message.id, part.text);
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
          if (step) step.failed = Boolean(part.is_error);
        }
        return;
      case "result":
        if (message.is_error && message.subtype !== "success") {
          push(chat, { role: "note", text: message.result || "응답을 완료하지 못했어요" });
        }
        turnEnded(chat);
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
    if (extras?.instructions) extra.developerInstructions = extras.instructions;
    if (extras?.servers) {
      extra.config = Object.fromEntries(
        Object.entries(extras.servers).map(([name, server]) => [`mcp_servers.${name}`, server]),
      );
    }
    let result;
    if (isNew) result = await this.rpc("thread/start", { cwd: chat.cwd, ...extra });
    else if (fork) result = await this.rpc("thread/fork", { threadId: chat.forkFrom, ...extra });
    else result = await this.rpc("thread/resume", { threadId: chat.id, excludeTurns: true, ...extra });
    const threadId = result.thread?.id;
    if (threadId && threadId !== chat.id) rekey(chat, threadId);
    chat.modelNow = result.thread?.model || result.model || chat.modelNow;
    this.threads.set(chat.id, chat);
  },

  async send(chat, text, files) {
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
    const options = {};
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
        streamText(chat, params.itemId, params.delta);
        changed(chat);
        return;
      case "item/started": {
        const item = params.item || {};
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
        if (item.type === "agentMessage") finishText(chat, item.id, item.text);
        if (item.type === "commandExecution" || item.type === "fileChange") {
          const step = chat.items.findLast((entry) => entry.stepId === item.id);
          if (step) step.failed = item.status === "failed" || item.status === "declined";
        }
        changed(chat);
        return;
      }
      case "turn/completed":
        if (params.turn?.error) push(chat, { role: "note", text: params.turn.error.message });
        turnEnded(chat);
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

/** 새 Codex 대화는 스레드 id를 받으면 키가 바뀐다 — 옛 키로 찾아도 같은 대화 */
const aliases = new Map();

export const realKey = (key) => aliases.get(key) || key;

function rekey(chat, id) {
  chats.delete(chat.key);
  const oldKey = chat.key;
  if (chat.agent === "codex") codex.threads.delete(chat.id);
  chat.id = id;
  chat.key = chat.agent === "codex" ? `codex:${id}` : id;
  chats.set(chat.key, chat);
  aliases.set(oldKey, chat.key);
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
  chats.set(key, chat);
  return chat;
}

/** 지난 대화를 기록에서 깐다(한 번만) */
export async function loadHistory(chat) {
  if (chat.history || chat.isNew) return;
  chat.history = true;
  try {
    const items = await invoke("agentchat_history", { agent: chat.agent, id: chat.id, limit: 200 });
    chat.items = [...items.map((item) => ({ ...item, old: true })), ...chat.items];
    chat.seenAt = Date.now();
  } catch (error) {
    chat.missing = true;
    chat.items.unshift({ role: "note", text: String(error), old: true });
  }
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

export function startChat(agent, cwd, model = "") {
  const id = agent === "codex" ? `new-${randomId()}` : randomId();
  const chat = newChat(agent, id, cwd, "새 대화");
  chat.isNew = true;
  // 이 앱에서 시작한 대화는 지난 기록이 없다 — 나중에 기록을 읽어 앞에 붙이면 같은 말이 두 번 보인다
  chat.history = true;
  chat.model = model;
  chats.set(chat.key, chat);
  changed(chat);
  return chat;
}

/** 지난 세션에서 갈라 새 세션으로 잇는다(D-4 다른 곳에서 쓰는 중일 때) */
export function forkChat(source) {
  const chat = newChat(source.agent, `fork-${randomId()}`, source.cwd, `${source.title} (포크)`);
  chat.forkFrom = source.id;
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
  } catch (error) {
    chat.status = "closed";
    push(chat, { role: "note", text: `열지 못했어요 — ${error.message || error}` });
    changed(chat);
    throw error;
  }
}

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
  const items = await invoke("agentchat_history", { agent: chat.agent, id: chat.id, limit: 200 }).catch(() => null);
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
    changed(chat);
  }
}

/** 다른 곳(보고함·원격 기기)에서 온 말: 일하는 중이면 답이 끝난 뒤 보낸다. via는 "phone"(원격 기기) */
export function queueSend(chat, text, by, via = "") {
  if (chat.status === "working" || chat.status === "starting") {
    (chat.queue ||= []).push({ text, files: [], by, via });
    push(chat, { role: "note", text: `${by}에서 보낸 메시지 — 현재 응답이 끝나면 전송해요` });
    changed(chat);
    return;
  }
  send(chat, text, [], by, via);
}

/** 허용·질문 카드에 답한다. 허용은 allow·always·deny, 질문은 {질문 id: 고른 답}. */
export async function answer(chat, card, choice, by = "") {
  await DRIVERS[chat.agent].answer(chat, card, choice);
  if (card.kind === "permission" && choice === "deny") noteDeny(chat, card.title || "");
  dropCard(chat, (entry) => entry === card);
  const label = card.kind === "question" ? "답변함" : { allow: "허용", always: "항상 허용", deny: "거부" }[choice];
  push(chat, { role: "note", text: `${label}${by ? ` (${by})` : ""} · ${card.title || "질문"}` });
  chat.status = "working";
  changed(chat);
}

export function interrupt(chat) {
  if (chat.status !== "working") return;
  DRIVERS[chat.agent].interrupt(chat)?.catch?.(() => {});
}

export async function close(chat) {
  if (chat.status === "closed") return;
  await DRIVERS[chat.agent].close(chat).catch(() => {});
  chat.status = "closed";
  chat.cards = [];
  changed(chat);
}

/** 로그인 이어 가기: 브라우저에서 로그인 → 끝나면 프로그램을 새로 띄워 보내려던 메시지를 다시 보낸다 */
export async function login(chat, { device = false, console = false } = {}) {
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
