// 코단스 — 아래쪽 터미널: 셸 탭, 경로 따라가기, 경로 보내기·파일 실행, 빠른 명령 (2026-12-04)
import { Terminal } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import { Unicode11Addon } from "@xterm/addon-unicode11";
import "@xterm/xterm/css/xterm.css";
import { api, listen, basename, dirname, extname, errorText } from "./api.js";
import { settings, setSetting } from "./store.js";
import { el, icon, iconButton, menuAt, pathText, toast } from "./ui.js";
import { openQuickCommands } from "./snippets.js";
import { RUNNABLE_EXT, needsPowerShellBom } from "./platform.js";

const main = document.getElementById("main");
const panel = document.getElementById("terminal-panel");
const resizer = document.querySelector('[data-resize="terminal"]');
const head = el("div.term-head");
const body = el("div.term-body");
panel.append(head, body);

const PALETTES = {
  dark: {
    black: "#1b1f24",
    red: "#f2777a",
    green: "#99cc99",
    yellow: "#ffcc66",
    blue: "#6fa8ff",
    magenta: "#cc99cc",
    cyan: "#66cccc",
    white: "#d8dce2",
    brightBlack: "#5a616b",
    brightRed: "#ff8f8f",
    brightGreen: "#b5e8b5",
    brightYellow: "#ffe08a",
    brightBlue: "#9cc3ff",
    brightMagenta: "#e2b8e2",
    brightCyan: "#8fe3e3",
    brightWhite: "#ffffff",
  },
  light: {
    black: "#1c1f23",
    red: "#c4302b",
    green: "#2f7d32",
    yellow: "#9a6700",
    blue: "#1f5fbf",
    magenta: "#8a3ea8",
    cyan: "#0f7b85",
    white: "#d0d3d7",
    brightBlack: "#6b7178",
    brightRed: "#d9443f",
    brightGreen: "#3c9a40",
    brightYellow: "#b07a00",
    brightBlue: "#2f73db",
    brightMagenta: "#a050c0",
    brightCyan: "#16919c",
    brightWhite: "#ffffff",
  },
};

// 터미널 안에서도 앱이 받는 단축키(Ctrl+키). 나머지 Ctrl 조합은 셸이 쓴다.
export const TERMINAL_PASS_KEYS = ["v", "`", "q", "p", "tab"];

const sessions = [];
let current = null;
let shells = [];
let bridge = { folder: () => null, file: () => null, goToFolder: () => {} };

export function setTerminalContext(next) {
  bridge = { ...bridge, ...next };
}

export function isTerminalOpen() {
  return !panel.hidden;
}

export function terminalCwd() {
  return current?.cwd || null;
}

/** 창을 닫을 때 이 창이 띄운 셸을 모두 끈다 */
export function closeTerminals() {
  for (const { id, exited } of sessions) if (id && !exited) api.ptyKill(id);
}

/* ── 모양 ── */

function themeColors() {
  const css = getComputedStyle(document.documentElement);
  const value = (name) => css.getPropertyValue(name).trim();
  return {
    ...PALETTES[settings.theme],
    background: value("--bg"),
    foreground: value("--text"),
    cursor: value("--accent"),
    cursorAccent: value("--bg"),
    selectionBackground: value("--selection"),
  };
}

export function refreshTerminalLook() {
  for (const session of sessions) {
    session.term.options.theme = themeColors();
    session.term.options.fontSize = settings.fontSize - 1;
  }
  fitCurrent();
}

/* ── 셸 명령 만들기 ── */

const quotePs = (text) => `'${text.replace(/'/g, "''")}'`;

function cdCommand(shell, path) {
  if (shell === "cmd") return `cd /d "${path}"`;
  if (shell === "bash") return `cd "$(cygpath -u ${quotePs(path).replace(/''/g, "'\\''")})"`;
  return `Set-Location -LiteralPath ${quotePs(path)}`;
}

/**
 * admin이면 실행 부분만 sudo(셸 시작 때 넣어 둔 관리자 실행 함수)로 감싼다 — PowerShell 전용.
 * utf8이면 배치 파일을 코드 페이지 65001로 돌린다(UTF-8로 저장된 한글이 깨지지 않게)
 */
function runCommand(shell, path, { admin = false, utf8 = false } = {}) {
  const name = basename(path);
  const ext = extname(path);
  const ps = shell === "powershell" || shell === "pwsh";
  const target = ps ? `.\\${name}` : `"${name}"`;

  const byExt = {
    ps1: ps ? `& ${quotePs(target)}` : `powershell -ExecutionPolicy Bypass -File ${target}`,
    py: `python ${ps ? quotePs(name) : target}`,
    js: `node ${ps ? quotePs(name) : target}`,
    mjs: `node ${ps ? quotePs(name) : target}`,
    sh: `bash ${ps ? quotePs(name) : target}`,
  };
  byExt.bat = byExt.cmd = batchCommand(shell, name, utf8);
  const joiner = shell === "cmd" ? " && " : "; ";
  return cdCommand(shell, dirname(path)) + joiner + (admin ? "sudo " : "") + byExt[ext];
}

/**
 * 배치 파일은 늘 .\를 붙인다 — 현재 폴더를 찾지 않게 해 둔 PC(NoDefaultCurrentDirectoryInExePath)에서도 돌게.
 * PowerShell은 cmd에 넘기는 따옴표를 \"로 바꿔 망가뜨리므로 --%(뒤를 그대로 넘김)로 보내고,
 * Git Bash는 이 창의 코드 페이지를 잠시 65001로 바꿨다 되돌린다
 */
function batchCommand(shell, name, utf8) {
  const file = `".\\${name}"`;
  const chcp = utf8 ? "chcp 65001 >nul & " : "";
  if (shell === "powershell" || shell === "pwsh") {
    return utf8 ? `cmd /c --% ${chcp}call ${file}` : `& ${quotePs(`.\\${name}`)}`;
  }
  if (shell === "cmd") return `${chcp}call ${file}`;
  if (!utf8) return `cmd //c ${file}`;
  return `cp=$(chcp.com | tr -dc 0-9); chcp.com 65001 >/dev/null; cmd //c ${file}; chcp.com $cp >/dev/null`;
}

/* ── 세션 ── */

function keyHandler(session) {
  return (event) => {
    if (event.type !== "keydown") return true;
    const key = event.key.toLowerCase();

    if (event.ctrlKey && key === "c" && (event.shiftKey || session.term.hasSelection())) {
      navigator.clipboard.writeText(session.term.getSelection());
      session.term.clearSelection();
      return false;
    }
    // Ctrl+V는 브라우저 붙여넣기에 맡기고, 앱 단축키는 터미널이 가로채지 않게 넘긴다
    if (event.ctrlKey && TERMINAL_PASS_KEYS.includes(key)) return false;
    return true;
  };
}

async function startPty(session, cwd) {
  const { term } = session;
  session.id = await api.ptySpawn(session.shell, cwd, term.cols, term.rows);
  session.exited = false;
  session.cwd = cwd;
}

async function createSession(shell = settings.defaultShell, cwd = bridge.folder() || "") {
  const term = new Terminal({
    fontFamily: getComputedStyle(document.documentElement).getPropertyValue("--font-code").trim(),
    fontSize: settings.fontSize - 1,
    theme: themeColors(),
    allowProposedApi: true,
    scrollback: 5000,
    cursorBlink: true,
    windowsPty: { backend: "conpty" },
  });
  const fit = new FitAddon();
  term.loadAddon(fit);
  term.loadAddon(new Unicode11Addon());
  term.unicode.activeVersion = "11";

  const host = el("div.term-host");
  body.append(host);
  const session = { id: null, shell, term, fit, host, cwd, exited: false };
  sessions.push(session);
  select(session);
  term.open(host);
  fit.fit();

  term.onData((data) => {
    if (session.exited) {
      if (data === "\r") restart(session);
      return;
    }
    api.ptyWrite(session.id, data);
  });
  // 셸이 프롬프트마다 보내는 현재 폴더 신호(OSC 9;9)
  term.parser.registerOscHandler(9, (data) => {
    const match = data.match(/^9;"?(.*?)"?$/);
    if (match) {
      session.cwd = match[1];
      if (session === current) renderHead();
    }
    return true;
  });
  term.attachCustomKeyEventHandler(keyHandler(session));
  host.addEventListener("contextmenu", async (event) => {
    event.preventDefault();
    if (term.hasSelection()) {
      navigator.clipboard.writeText(term.getSelection());
      term.clearSelection();
      return;
    }
    try {
      term.paste(await navigator.clipboard.readText());
    } catch {
      toast("클립보드 읽기 실패 · Ctrl+V로 붙여넣기 가능");
    }
  });

  try {
    await startPty(session, cwd);
  } catch (error) {
    term.write(`\x1b[31m터미널 시작 실패 — ${errorText(error)}\x1b[0m\r\n`);
  }
  renderHead();
  term.focus();
  return session;
}

async function restart(session) {
  session.term.write("\r\n");
  await startPty(session, session.cwd);
  fitCurrent();
}

function select(session) {
  current = session;
  for (const item of sessions) item.host.hidden = item !== session;
  renderHead();
  requestAnimationFrame(() => {
    fitCurrent();
    session.term.focus();
  });
}

function closeSession(session) {
  if (!session.exited && session.id) api.ptyKill(session.id);
  session.term.dispose();
  session.host.remove();
  sessions.splice(sessions.indexOf(session), 1);
  if (current === session) {
    if (sessions.length) select(sessions[sessions.length - 1]);
    else {
      current = null;
      setOpen(false);
    }
  }
  renderHead();
}

let fitTimer = 0;
function fitCurrent() {
  if (!current || panel.hidden) return;
  current.fit.fit();
  clearTimeout(fitTimer);
  fitTimer = setTimeout(() => {
    if (current?.id && !current.exited)
      api.ptyResize(current.id, current.term.cols, current.term.rows);
  }, 60);
}

new ResizeObserver(fitCurrent).observe(body);

listen("pty-data", ({ payload }) => {
  sessions.find((session) => session.id === payload.id)?.term.write(payload.data);
});

listen("pty-exit", ({ payload }) => {
  const session = sessions.find((item) => item.id === payload);
  if (!session) return;
  session.exited = true;
  session.term.write("\r\n\x1b[90m[셸 종료됨 — Enter를 누르면 다시 시작]\x1b[0m\r\n");
});

/* ── 바깥에서 쓰는 동작 ── */

async function ensureSession() {
  setOpen(true);
  return current || (await createSession());
}

function clearLine(shell) {
  return shell === "bash" ? "\x15" : "\x1b";
}

/** text를 터미널에 보낸다. enter면 입력 줄을 비우고 실행까지 한다. */
export async function sendToTerminal(text, enter) {
  const session = await ensureSession();
  if (session.exited) await restart(session);
  const lines = text.replace(/\r\n?/g, "\n").split("\n");
  const payload = enter ? clearLine(session.shell) + lines.join("\r") + "\r" : lines.join("\r");
  await api.ptyWrite(session.id, payload);
  session.term.focus();
}

export function cdTerminal(path) {
  ensureSession().then((session) => sendToTerminal(cdCommand(session.shell, path), true));
}

export async function openTerminalAt(path) {
  setOpen(true);
  await createSession(settings.defaultShell, path);
}

/**
 * 돌리기 전 한글 점검. UTF-8 한글 배치 파일은 cmd가 949로 읽어 깨지므로 65001로 돌리라고 알려 주고,
 * BOM 없는 한글 .ps1은 BOM을 붙여 다시 저장한다(탐색기에서 열지 않고 바로 돌린 경우)
 */
async function prepareScript(path) {
  const ext = extname(path);
  if (!["bat", "cmd", "ps1"].includes(ext)) return false;
  try {
    const file = await api.readText(path);
    if (needsPowerShellBom(path, file.encoding, file.text)) {
      await api.writeText(path, file.text, "UTF-8 BOM");
    }
    return ext !== "ps1" && file.encoding.startsWith("UTF-8") && /[^\x00-\x7f]/.test(file.text);
  } catch {
    return false;
  }
}

export async function runFileInTerminal(path) {
  const utf8 = await prepareScript(path);
  const session = await ensureSession();
  await sendToTerminal(runCommand(session.shell, path, { utf8 }), true);
}

const isPowerShell = (shell) => shell === "powershell" || shell === "pwsh";

/** 관리자 권한으로 실행: 지금 탭이 PowerShell이 아니면 PowerShell 탭을 새로 연다. 확인 창은 윈도우가 띄운다 */
export async function runFileAsAdmin(path) {
  setOpen(true);
  const utf8 = await prepareScript(path);
  if (!current || !isPowerShell(current.shell)) await createSession("powershell", dirname(path));
  await sendToTerminal(runCommand(current.shell, path, { admin: true, utf8 }), true);
}

export function typeIntoTerminal(text) {
  sendToTerminal(text, false);
}

export function openQuick() {
  ensureSession().then(() => {
    openQuickCommands(head.querySelector(".qc-anchor"), {
      shell: () => current?.shell,
      folder: () => bridge.folder() || current?.cwd,
      file: () => bridge.file(),
      send: (text, enter) => sendToTerminal(text, enter),
    });
  });
}

/* ── 패널 열고 닫기 ── */

function setOpen(open) {
  panel.hidden = !open;
  resizer.hidden = !open;
  main.classList.toggle("terminal-max", open && main.classList.contains("terminal-max"));
  main.style.setProperty("--terminal-height", `${settings.terminalHeight}px`);
  document.dispatchEvent(new CustomEvent("terminal-toggled"));
  if (open) requestAnimationFrame(fitCurrent);
}

export async function toggleTerminal() {
  if (panel.hidden) {
    setOpen(true);
    if (!sessions.length) await createSession();
    else current?.term.focus();
  } else {
    setOpen(false);
  }
}

export function setTerminalHeight(height) {
  const max = main.clientHeight - 120;
  setSetting("terminalHeight", Math.max(120, Math.min(max, height)));
  main.style.setProperty("--terminal-height", `${settings.terminalHeight}px`);
  fitCurrent();
}

/* ── 머리줄 ── */

function adminMenu(anchor) {
  const file = bridge.file();
  const runnable = file && RUNNABLE_EXT.has(extname(file));
  menuAt(
    anchor,
    [
      runnable
        ? {
            label: `${basename(file)} 관리자 권한으로 실행`,
            icon: "play",
            action: () => runFileAsAdmin(file),
          }
        : null,
      current && isPowerShell(current.shell)
        ? {
            // 입력 줄 비우기(Esc) → 방금 명령 불러오기(↑) → 맨 앞(Home)에 sudo → 실행
            label: "방금 명령 관리자 권한으로 다시 실행",
            icon: "terminal",
            action: () => {
              api.ptyWrite(current.id, "\x1b\x1b[A\x1b[Hsudo \r");
              current.term.focus();
            },
          }
        : null,
      "-",
      {
        label: "관리자 PowerShell 별도 창 열기",
        icon: "shield",
        action: () => api.openAdminShell(current?.cwd || bridge.folder() || "C:\\"),
      },
    ].filter(Boolean),
  );
}

function shellName(id) {
  return shells.find((shell) => shell.id === id)?.name || id;
}

function renderHead() {
  const tabs = sessions.map((session) =>
    el(
      `div.term-tab${session === current ? ".active" : ""}`,
      { onclick: () => select(session), title: session.cwd },
      [
        el("span", {}, `${shellName(session.shell)} · ${basename(session.cwd || "") || "~"}`),
        el(
          "button.tab-close",
          {
            type: "button",
            title: "터미널 종료",
            onclick: (event) => {
              event.stopPropagation();
              closeSession(session);
            },
          },
          [icon("close")],
        ),
      ],
    ),
  );

  const maximized = main.classList.contains("terminal-max");
  head.replaceChildren(
    el("div.term-tabs", {}, tabs),
    iconButton("plus", `새 터미널 (${shellName(settings.defaultShell)})`, () => createSession()),
    iconButton("chevronDown", "터미널 종류 선택", (event) =>
      menuAt(event.currentTarget, [
        ...shells.map((shell) => ({
          label: `${shell.name} 열기`,
          icon: "terminal",
          action: () => createSession(shell.id),
        })),
        "-",
        ...shells.map((shell) => ({
          label: `기본: ${shell.name}`,
          checked: settings.defaultShell === shell.id,
          action: () => {
            setSetting("defaultShell", shell.id);
            renderHead();
          },
        })),
      ]),
    ),
    el(
      "button.term-path",
      {
        type: "button",
        title: "탐색기에서 이 폴더 보기",
        onclick: () => current?.cwd && bridge.goToFolder(current.cwd),
      },
      pathText(current?.cwd || ""),
    ),
    el(
      "button.tool.labeled.qc-anchor",
      { type: "button", title: "빠른 명령 (Ctrl+Q)", onclick: openQuick },
      [icon("zap"), el("span", {}, "빠른 명령")],
    ),
    iconButton("folderInput", "탐색기에서 선택한 폴더로 이동", () => {
      const folder = bridge.folder();
      if (folder) cdTerminal(folder);
    }),
    iconButton("brush", "터미널 지우기", () => current?.term.clear()),
    iconButton("shield", "관리자 권한", (event) => adminMenu(event.currentTarget)),
    iconButton(maximized ? "minimize" : "maximize", maximized ? "복원" : "최대화", () => {
      main.classList.toggle("terminal-max");
      renderHead();
      requestAnimationFrame(fitCurrent);
    }),
    iconButton("close", "터미널 숨기기 (Ctrl+`) — 셸은 계속 실행", () => setOpen(false)),
  );
}

export async function initTerminal() {
  shells = await api.listShells();
  if (!shells.some((shell) => shell.id === settings.defaultShell))
    setSetting("defaultShell", "powershell");
  main.style.setProperty("--terminal-height", `${settings.terminalHeight}px`);
  renderHead();
}
