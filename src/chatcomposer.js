// 코단스 — 대화 입력창: 답을 받는 동안에도 그대로 두는 글 칸, 위쪽 높이 손잡이, 대기 메시지, 첨부, 모델·권한 고르기 (2026-12-30)
import { open as pickFiles } from "@tauri-apps/plugin-dialog";
import * as chat from "./agentchat.js";
import { addFiles, attachmentNodes, isReady, sentPaths, watchDrops } from "./chatattach.js";
import { withQuotes } from "./chatquote.js";
import { MODES, isKnownMode, modeLabel, newChatMode, setNewChatMode } from "./chatmodes.js";
import { setSetting, settings } from "./store.js";
import { api } from "./api.js";
import { closeLayer, el, icon, iconButton, popover, syncChildren, toast } from "./ui.js";

const COMMAND_ROWS = 8;
/** 손으로 정하는 높이의 가장 작은 값, 대화 칸에 견준 가장 큰 비율 */
const MIN_HEIGHT = 48;
const MAX_SHARE = 0.7;
const DRAFT_DELAY = 500;
const DRAFTS_KEY = "hanseditor.chatdrafts";
const DRAFT_LIMIT = 40;

/** 목록을 아직 못 받았을 때 보일 모델 */
const FALLBACK_MODELS = {
  claude: [
    { value: "default", label: "기본" },
    { value: "opus", label: "Opus" },
    { value: "sonnet", label: "Sonnet" },
    { value: "haiku", label: "Haiku" },
  ],
  codex: [],
};

/* ── 쓰던 글: 대화마다 따로, 앱을 다시 켜도 남는다 ── */

const drafts = new WeakMap();

function savedDrafts() {
  try {
    return JSON.parse(localStorage.getItem(DRAFTS_KEY) || "{}");
  } catch {
    return {};
  }
}

/** 저장하거나 다른 창에 넘길 모양. 문서 옆에서 저절로 붙은 문서(auto)와 덜 끝난 첨부는 뺀다 */
const packDraft = ({ text, files }) => ({
  text,
  files: files
    .filter((file) => file.state === "ready" && !file.auto)
    .map(({ path, name, image, own, kind, text }) => ({ path, name, image, own, kind, text })),
});

const unpackDraft = ({ text = "", files = [] } = {}) => ({
  text,
  files: files.map((file) => ({ ...file, state: "ready" })),
  start: text.length,
  end: text.length,
  scroll: 0,
});

/** { text, files, start, end, scroll } */
export function draftOf(open) {
  if (!drafts.has(open)) drafts.set(open, unpackDraft(savedDrafts()[open.key]));
  return drafts.get(open);
}

let saveTimer = 0;
const unsaved = new Set();

export function saveDrafts() {
  clearTimeout(saveTimer);
  if (!unsaved.size) return;
  const saved = savedDrafts();
  for (const open of unsaved) {
    delete saved[open.key];
    const draft = packDraft(draftOf(open));
    if (draft.text.trim() || draft.files.length) saved[open.key] = draft;
  }
  unsaved.clear();
  const entries = Object.entries(saved).slice(-DRAFT_LIMIT);
  localStorage.setItem(DRAFTS_KEY, JSON.stringify(Object.fromEntries(entries)));
}

function keepDraft(open) {
  unsaved.add(open);
  clearTimeout(saveTimer);
  saveTimer = setTimeout(saveDrafts, DRAFT_DELAY);
}

export const exportDraft = (open) => packDraft(draftOf(open));

export function importDraft(open, draft) {
  drafts.set(open, unpackDraft(draft));
  keepDraft(open);
}

/** 다른 세션에서 넘어온 메시지를 입력창에 붙인다 */
export function attachQuote(open, quote) {
  draftOf(open).files.push(quote);
  keepDraft(open);
}

/** 보관 기간이 지나 지워진 첨부는 뺀다 */
async function dropMissing(draft) {
  for (const file of draft.files.filter(({ state, path }) => state === "ready" && path)) {
    const kind = await api.pathKind(file.path).catch(() => "");
    if (kind === "missing") draft.files = draft.files.filter((item) => item !== file);
  }
}

/* ── 고를 거리 ── */

/** 대화에서 고를 수 있는 것: 모델·effort·권한 */
export function optionsFor(open) {
  const catalog = chat.catalogs[open.agent];
  if (!catalog) chat.fetchCatalog(open.agent, open.cwd);
  const models = catalog?.models?.length ? catalog.models : FALLBACK_MODELS[open.agent];
  const isCodex = open.agent === "codex";
  const model = isCodex ? open.model : open.model || "default";
  const picked = models.find((entry) => entry.value === model) || models[0];
  return {
    models: isCodex ? [{ value: "", label: "기본 모델" }, ...models] : models,
    model,
    efforts: picked?.efforts || [],
    effort: open.effort || "",
    modes: MODES.map(({ value, label, note }) => ({ value, label, note })),
    mode: open.modeNow || open.mode || "",
    commands: catalog?.commands || [],
  };
}

/** 입력 맨 앞의 「/이름」·「$이름」에 맞는 명령. Codex 스킬은 $로 부른다 */
function commandMatches(open, text) {
  const head = text.match(/^([/$])([^\s]*)$/);
  if (!head) return [];
  const [, mark, typed] = head;
  const lower = typed.toLowerCase();
  const place = ({ name }) => name.toLowerCase().indexOf(lower);
  return optionsFor(open)
    .commands.filter((command) => (mark === "$" ? command.skill : true) && place(command) >= 0)
    .sort((a, b) => place(a) - place(b));
}

/** 모델·effort 고르기. 목록이 그대로면 손대지 않아 펼쳐 둔 동안 닫히지 않는다 */
function picker(title, onpick) {
  const node = el("select.cv-model", { title, onchange: () => onpick(node.value) });
  let key = "";
  return {
    node,
    paint(list, value) {
      const next = JSON.stringify(list.map((entry) => [entry.value, entry.label]));
      if (next !== key) {
        key = next;
        node.replaceChildren(
          ...list.map((entry) =>
            el("option", { value: entry.value, title: entry.note || "" }, entry.label),
          ),
        );
      }
      if (node.value !== value) node.value = value;
    },
  };
}

/** 권한 메뉴: 다섯 가지와 설명, 언제부터 듣는지, 새 대화의 처음 값 */
function modeMenu(anchor, open) {
  const current = open.modeNow || open.mode;
  const rows = MODES.map((mode) =>
    el(
      `button.cv-mode-row${mode.value === current ? ".on" : ""}`,
      {
        type: "button",
        role: "menuitemradio",
        "aria-checked": String(mode.value === current),
        onclick: () => {
          closeLayer();
          chat.setOption(open, "mode", mode.value);
        },
      },
      [
        el("strong", {}, [mode.label, mode.value === current ? icon("check") : null]),
        el("small", {}, mode.note),
      ],
    ),
  );
  const preset = el(
    "select",
    { onchange: ({ target }) => setNewChatMode(target.value) },
    MODES.map((mode) =>
      el("option", { value: mode.value, selected: mode.value === newChatMode() }, mode.label),
    ),
  );
  const when =
    open.agent === "codex" && open.status !== "closed"
      ? "이 세션에만 적용 · 다음 메시지부터"
      : "이 세션에만 적용 · 즉시 반영";
  const about =
    open.agent === "codex" ? "Codex가 실행하는 명령의 인터넷 접속은 차단되지 않음" : null;
  popover(
    anchor,
    el("div.cv-modes", { role: "menu" }, [
      ...rows,
      el("footer", {}, [
        el("span", {}, when),
        about ? el("span", {}, about) : null,
        el("label", {}, ["새 대화 기본값", preset]),
      ]),
    ]),
  );
}

/* ── 대기 메시지 ── */

function queueRow(open, item, index, edit) {
  const files = item.files.length ? ` · 첨부 ${item.files.length}` : "";
  const button = (iconName, label, onclick) =>
    el("button.cv-tool", { type: "button", onclick }, [icon(iconName), label]);
  return el("li", {}, [
    el("b", {}, String(index + 1)),
    el("span.cv-queue-text", { title: item.text }, `${item.text || "첨부만"}${files}`),
    item.by ? el("small", {}, item.by) : null,
    button("send", "바로 보내기", () => chat.sendQueuedNow(open, item.id)),
    button("pencil", "편집", () => edit(item)),
    button("trash", "삭제", () => chat.takeQueued(open, item.id)),
  ]);
}

/* ── 입력창 ── */

/** 대화 칸마다 하나. 대화를 바꿔도 같은 칸을 쓰고 글·커서·스크롤만 갈아 끼운다 */
export function createComposer({ onSend = () => {} } = {}) {
  let open = null;

  const input = el("textarea.cv-input", { rows: 2, spellcheck: false, "aria-label": "메시지" });
  const grip = el("div.cv-grip", {
    role: "separator",
    tabIndex: 0,
    title: "드래그해 입력창 높이 조절 · 더블클릭하면 자동 높이",
    "aria-orientation": "horizontal",
    "aria-label": "입력창 높이",
  });
  const menu = el("div.cv-cmds", { hidden: true, role: "listbox" });
  const files = el("div.cv-attached", { hidden: true });
  const queue = el("ol.cv-queue-list");
  const queueHead = el("span");
  const queueBox = el("section.cv-queue", { hidden: true, "aria-label": "대기 메시지" }, [
    el("header", {}, queueHead),
    queue,
  ]);
  const problem = el("p.cv-mode-note", { role: "alert", hidden: true });

  const model = picker("모델", (value) => chat.setOption(open, "model", value));
  const effort = picker("effort(추론 강도)", (value) => chat.setOption(open, "effort", value));
  const mode = el("button.cv-mode", { type: "button", onclick: () => modeMenu(mode, open) });
  const stop = el("button.btn.cv-stop", { type: "button", onclick: () => chat.interrupt(open) }, [
    icon("stop"),
    "중지",
  ]);
  const sendLabel = el("span");
  const send = el("button.btn.primary.cv-send", { type: "button", onclick: submit }, [
    icon("send"),
    sendLabel,
  ]);
  const box = el("div.cv-box", {}, [
    grip,
    files,
    input,
    el("div.cv-compose-bar", {}, [
      iconButton("attach", "파일 첨부 — 붙여넣기(Ctrl+V)·끌어 놓기 지원", attach),
      el(
        "button.cv-slash",
        { type: "button", title: "명령 — 스킬·/compact 등", onclick: slash },
        "/",
      ),
      model.node,
      effort.node,
      mode,
      el("span.cv-spacer"),
      stop,
      send,
    ]),
  ]);
  const node = el("div.cv-compose", {}, [queueBox, problem, menu, box]);

  /* 글 */

  function remember() {
    Object.assign(draftOf(open), {
      text: input.value,
      start: input.selectionStart,
      end: input.selectionEnd,
      scroll: input.scrollTop,
    });
  }

  /** 같은 대화의 글을 다른 칸에서 고쳤으면 이 칸의 옛 글로 덮지 않는다 */
  function rememberPlace() {
    if (open && input.value === draftOf(open).text) remember();
  }

  function setText(text) {
    input.value = text;
    remember();
    keepDraft(open);
  }

  /** 지금 커서 자리에 넣는다. 되돌리기 기록이 남게 편집 명령으로 넣는다 */
  function insert(text) {
    input.focus();
    if (!document.execCommand("insertText", false, text)) {
      input.setRangeText(text, input.selectionStart, input.selectionEnd, "end");
    }
    remember();
    keepDraft(open);
  }

  async function submit() {
    const target = open;
    const draft = draftOf(open);
    if (!input.value.trim() && !draft.files.length) return;
    if (!draft.files.every(isReady)) {
      toast("첨부가 끝나지 않았습니다. 실패한 첨부는 다시 시도하거나 제거해야 합니다");
      return;
    }
    const { files: picked } = draft;
    const typed = input.value;
    const isQuote = ({ kind }) => kind === "quote";
    const text = withQuotes(typed, picked.filter(isQuote));
    draft.files = [];
    setText("");
    paintFiles();
    input.focus();
    onSend();
    const sent = await chat.queueSend(
      target,
      text,
      "",
      "",
      await sentPaths(picked.filter((file) => !isQuote(file))),
    );
    if (sent !== false || draftOf(target).text) return;
    // 첫 창이 받지 못했다. 쓴 글을 잃지 않게 되돌려 둔다
    Object.assign(draftOf(target), { text: typed, files: picked });
    if (target === open) load();
  }

  /** 대기 메시지를 입력창으로 되돌려 고친다. 쓰던 글이 있으면 그 앞에 붙인다 */
  async function edit(item) {
    const taken = await chat.takeQueued(open, item.id);
    if (!taken) return;
    addFiles(open, taken.files, filesChanged);
    setText([taken.text, input.value].filter((text) => text.trim()).join("\n\n"));
    input.focus();
    input.setSelectionRange(taken.text.length, taken.text.length);
  }

  /* 첨부 */

  function paintFiles() {
    if (!open) return;
    const list = draftOf(open).files;
    files.hidden = !list.length;
    syncChildren(files, attachmentNodes(open, filesChanged));
  }

  function filesChanged() {
    paintFiles();
    keepDraft(open);
  }

  async function attach() {
    const picked = await pickFiles({
      multiple: true,
      title: "첨부 파일 선택",
      defaultPath: open.cwd,
    });
    if (picked) addFiles(open, [].concat(picked), filesChanged);
    input.focus();
  }

  watchDrops(node, input, {
    current: () => open,
    changed: filesChanged,
  });

  /* 「/」 명령 */

  let matches = [];
  let active = 0;

  function choose(command) {
    const mark = open.agent === "codex" && command.skill ? "$" : "/";
    setText(`${mark}${command.name} `);
    menu.hidden = true;
    input.focus();
  }

  function paintMenu() {
    const { value } = input;
    matches = value[0] === "/" || value[0] === "$" ? commandMatches(open, value) : [];
    menu.hidden = !matches.length;
    if (!matches.length) return;
    active = Math.min(active, matches.length - 1);
    const from = Math.max(0, active - COMMAND_ROWS + 1);
    menu.replaceChildren(
      ...matches.slice(from, from + COMMAND_ROWS).map((command) =>
        el(
          `button.cv-cmd${command === matches[active] ? ".on" : ""}`,
          {
            type: "button",
            role: "option",
            onmousedown: (event) => {
              event.preventDefault();
              choose(command);
            },
          },
          [
            el("strong", {}, `/${command.name}`),
            command.hint ? el("em", {}, command.hint) : null,
            el("span", {}, command.note),
          ],
        ),
      ),
      ...(matches.length > COMMAND_ROWS
        ? [
            el(
              "p.cv-cmd-more",
              {},
              `${matches.length}개 중 ${COMMAND_ROWS}개 표시 — 추가 입력으로 검색 범위 축소`,
            ),
          ]
        : []),
    );
  }

  function slash() {
    setText("/");
    input.focus();
    paintMenu();
  }

  /** 명령 목록이 열려 있을 때의 키. 처리했으면 true */
  function menuKey(event) {
    if (menu.hidden) return false;
    const step = { ArrowDown: 1, ArrowUp: -1 }[event.key];
    if (step) {
      active = (active + step + matches.length) % matches.length;
      paintMenu();
    } else if (event.key === "Enter" || event.key === "Tab") {
      choose(matches[active]);
    } else if (event.key === "Escape") {
      menu.hidden = true;
    } else {
      return false;
    }
    return true;
  }

  input.addEventListener("input", () => {
    remember();
    keepDraft(open);
    active = 0;
    paintMenu();
  });
  input.addEventListener("blur", () => {
    rememberPlace();
    menu.hidden = true;
  });
  input.addEventListener("keydown", (event) => {
    // 한글을 조합하는 중의 Enter·화살표는 글자를 마무리하는 키다
    if (event.isComposing || event.keyCode === 229) return;
    if (menuKey(event)) {
      event.preventDefault();
      event.stopPropagation();
      return;
    }
    if (event.key === "Enter" && !event.shiftKey) {
      event.preventDefault();
      submit();
    }
    // 쓰던 글이 있을 때 Esc로 에이전트 화면이 통째로 닫히지 않게 한다
    if (event.key === "Escape" && input.value) event.stopPropagation();
  });

  /* 높이: 손으로 정한 값이 있으면 그것을, 없으면 글 길이에 맞춘다 */

  const applyHeight = () => {
    const height = settings.composerHeight;
    input.style.height = height ? `${height}px` : "";
    input.classList.toggle("sized", Boolean(height));
  };
  const limit = () => Math.max(MIN_HEIGHT, (node.parentElement?.clientHeight || 800) * MAX_SHARE);
  const setHeight = (height) => {
    const next = Math.round(Math.min(limit(), Math.max(MIN_HEIGHT, height)));
    input.style.height = `${next}px`;
    input.classList.add("sized");
    return next;
  };

  grip.addEventListener("pointerdown", (event) => {
    event.preventDefault();
    const start = event.clientY;
    const from = input.offsetHeight;
    let height = 0;
    grip.setPointerCapture(event.pointerId);
    const move = ({ clientY }) => {
      if (Math.abs(clientY - start) > 2 || height) height = setHeight(from + start - clientY);
    };
    const end = () => {
      grip.removeEventListener("pointermove", move);
      grip.removeEventListener("lostpointercapture", end);
      if (height) setSetting("composerHeight", height);
    };
    grip.addEventListener("pointermove", move);
    grip.addEventListener("lostpointercapture", end);
  });
  grip.addEventListener("dblclick", () => {
    setSetting("composerHeight", 0);
    applyHeight();
  });
  grip.addEventListener("keydown", (event) => {
    const step = { ArrowUp: 24, ArrowDown: -24 }[event.key];
    if (!step) return;
    event.preventDefault();
    setSetting("composerHeight", setHeight(input.offsetHeight + step));
  });

  /* 갱신 */

  let queueKey = "";

  function paintQueue() {
    const next = `${open.key}|${open.queueHeld}|${open.queue.map(({ id }) => id).join()}`;
    if (next === queueKey) return;
    queueKey = next;
    queueBox.hidden = !open.queue.length;
    queueHead.textContent = open.queueHeld
      ? `대기 메시지 ${open.queue.length} · 앞 응답이 끝나지 않아 전송 중지됨`
      : `대기 메시지 ${open.queue.length} · 응답이 끝나면 순서대로 전송`;
    queue.replaceChildren(...open.queue.map((item, index) => queueRow(open, item, index, edit)));
  }

  function paintMode() {
    const pending = isKnownMode(open.mode) && open.modeNow && open.mode !== open.modeNow;
    const label = modeLabel(open.mode || open.modeNow);
    const text = pending ? `${label} · 다음 메시지부터` : label;
    if (mode.dataset.text !== text) {
      mode.dataset.text = text;
      mode.dataset.mode = open.mode;
      mode.replaceChildren(icon("shield"), el("span", {}, text), icon("chevronDown"));
      mode.title = open.mode
        ? "권한 모드 — 이 세션에 적용된 값"
        : "권한 모드 — 이 세션에 저장된 값 사용 · 대화를 이어 가면 실제 값 표시";
    }
    if (problem.textContent !== open.modeNote) problem.textContent = open.modeNote;
    problem.hidden = !open.modeNote;
  }

  function load() {
    const draft = draftOf(open);
    input.value = draft.text;
    input.setSelectionRange(draft.start, draft.end);
    input.scrollTop = draft.scroll;
    menu.hidden = true;
    applyHeight();
    paintFiles();
    if (draft.files.length) dropMissing(draft).then(paintFiles);
  }

  function update(next) {
    if (next !== open) {
      rememberPlace();
      open = next;
      load();
    } else if (input !== document.activeElement && input.value !== draftOf(open).text) {
      load();
    }
    const busy = open.status === "working" || open.status === "starting";
    const hint = busy
      ? "응답 중 — 지금 보내면 대기 메시지로 추가됩니다"
      : "메시지 입력 (Enter 보내기 · Shift+Enter 줄바꿈 · / 명령)";
    if (input.placeholder !== hint) input.placeholder = hint;
    stop.hidden = !busy;
    stop.disabled = Boolean(open.stopping);
    const label = busy ? "이어서 보내기" : "보내기";
    if (sendLabel.textContent !== label) sendLabel.textContent = label;
    const options = optionsFor(open);
    model.paint(options.models, options.model);
    effort.node.hidden = !options.efforts.length;
    effort.paint(
      [
        { value: "", label: "effort 기본" },
        ...options.efforts.map((value) => ({ value, label: `effort ${value}` })),
      ],
      options.effort,
    );
    paintMode();
    paintQueue();
    if (files.childElementCount !== draftOf(open).files.length) paintFiles();
  }

  return {
    node,
    input,
    update,
    insert,
    paintFiles,
    focus: () => input.focus(),
  };
}
