// 코단스 — 빠른 명령: 자주 쓰는 윈도우 명령을 골라 터미널에 넣거나 바로 실행 (2026-12-04)
import { settings, setSetting } from "./store.js";
import { el, icon, popover, closeLayer, dialog, confirmDialog, promptDialog, toast } from "./ui.js";

// shell: any(어느 셸이든) | powershell | cmd | bash
// run: 누르면 바로 실행(Enter까지), 아니면 입력만 / confirm: 실행 전 한 번 더 묻기
const DEFAULT_SNIPPETS = [
  {
    name: "1시간 뒤 PC 종료",
    command: "shutdown /s /t 3600",
    shell: "any",
    run: true,
    confirm: true,
  },
  {
    name: "PC 종료 예약",
    command: "shutdown /s /t ({?종료까지 남은 시간(분)} * 60)",
    shell: "powershell",
    run: true,
    confirm: true,
  },
  { name: "PC 종료 예약 취소", command: "shutdown /a", shell: "any", run: true, confirm: false },
  { name: "지금 다시 시작", command: "shutdown /r /t 0", shell: "any", run: true, confirm: true },
  {
    name: "이 폴더를 파일 탐색기로 열기",
    command: "explorer .",
    shell: "any",
    run: true,
    confirm: false,
  },
  {
    name: "포트를 사용하는 프로세스 찾기",
    command: "netstat -ano | findstr :{?포트 번호}",
    shell: "any",
    run: true,
    confirm: false,
  },
  {
    name: "프로세스 강제 종료(PID)",
    command: "taskkill /PID {?종료할 PID 번호} /F",
    shell: "any",
    run: true,
    confirm: true,
  },
  {
    name: "내 IP 주소 보기",
    command: "ipconfig | findstr IPv4",
    shell: "any",
    run: true,
    confirm: false,
  },
  {
    name: "DNS 캐시 비우기",
    command: "ipconfig /flushdns",
    shell: "any",
    run: true,
    confirm: false,
  },
  {
    name: "스크립트 실행 허용(이 창만)",
    command: "Set-ExecutionPolicy -Scope Process Bypass -Force",
    shell: "powershell",
    run: true,
    confirm: false,
  },
  { name: "Git 상태", command: "git status", shell: "any", run: true, confirm: false },
  {
    name: "Git 최근 기록 10개",
    command: "git log --oneline -10",
    shell: "any",
    run: true,
    confirm: false,
  },
  { name: "개발 서버 실행", command: "npm run dev", shell: "any", run: true, confirm: false },
  { name: "선택한 폴더로 이동", command: 'cd "{폴더}"', shell: "any", run: true, confirm: false },
  { name: "열린 파일 경로 붙여넣기", command: '"{파일}"', shell: "any", run: false, confirm: false },
];

const SHELL_LABELS = {
  any: "모든 셸",
  powershell: "PowerShell",
  cmd: "명령 프롬프트",
  bash: "Git Bash",
};

export function snippetList() {
  return settings.snippets || DEFAULT_SNIPPETS;
}

function fitsShell(item, shell) {
  if (item.shell === "any" || !shell) return true;
  return item.shell === shell || (item.shell === "powershell" && shell === "pwsh");
}

/** {폴더}, {파일}, {?질문} 자리를 채운다. 질문을 취소하면 null. */
async function expand(command, context) {
  let text = command
    .replaceAll("{폴더}", context.folder() || ".")
    .replaceAll("{파일}", context.file() || "");
  for (const match of [...text.matchAll(/\{\?([^}]+)\}/g)]) {
    const answer = await promptDialog(match[1]);
    if (answer === null) return null;
    text = text.replace(match[0], answer);
  }
  return text;
}

async function execute(item, context, enter) {
  if (!fitsShell(item, context.shell())) {
    toast(`${SHELL_LABELS[item.shell]} 전용 명령 · 터미널 종류 변경 필요`, {
      tone: "danger",
    });
    return;
  }
  const text = await expand(item.command, context);
  if (text === null) return;
  if (
    enter &&
    item.confirm &&
    !(await confirmDialog(
      "명령 실행",
      el("pre.dialog-code", {}, text),
      "실행",
      { danger: true, subject: item.name },
    ))
  )
    return;
  context.send(text, enter);
}

/** 빠른 명령 창. Enter는 각 항목의 기본 동작, Shift+Enter는 입력만. */
export function openQuickCommands(anchor, context) {
  const search = el("input.field.search", {
    placeholder: "빠른 명령 검색 — Enter 실행, Shift+Enter 붙여넣기만",
    spellcheck: false,
  });
  const list = el("div.qc-list");
  let visible = [];
  let cursor = 0;

  const pick = (item, enter) => {
    closeLayer();
    execute(item, context, enter);
  };

  const draw = () => {
    const query = search.value.trim().toLowerCase();
    visible = snippetList().filter(
      (item) =>
        !query ||
        item.name.toLowerCase().includes(query) ||
        item.command.toLowerCase().includes(query),
    );
    cursor = Math.min(cursor, Math.max(0, visible.length - 1));

    list.replaceChildren(
      ...visible.map((item, index) => {
        const usable = fitsShell(item, context.shell());
        return el(
          `div.qc-row${index === cursor ? ".current" : ""}${usable ? "" : ".dim"}`,
          {
            onclick: () => pick(item, item.run),
            onmouseenter: () => {
              cursor = index;
              list
                .querySelectorAll(".qc-row")
                .forEach((row, rowIndex) => row.classList.toggle("current", rowIndex === index));
            },
          },
          [
            el("div.qc-text", {}, [
              el("span.qc-name", {}, [
                item.name,
                item.confirm ? el("span.qc-flag", {}, "실행 전 확인") : null,
              ]),
              el("code.qc-command", {}, item.command),
            ]),
            item.shell !== "any" ? el("span.qc-shell", {}, SHELL_LABELS[item.shell]) : null,
            el(
              "button.tool",
              {
                type: "button",
                title: "붙여넣기만 (실행 안 함)",
                onclick: (event) => {
                  event.stopPropagation();
                  pick(item, false);
                },
              },
              [icon("terminal")],
            ),
            el(
              "button.tool",
              {
                type: "button",
                title: "실행",
                onclick: (event) => {
                  event.stopPropagation();
                  pick(item, true);
                },
              },
              [icon("play")],
            ),
          ],
        );
      }),
    );
    if (!visible.length) list.append(el("p.ex-note", {}, "일치하는 명령 없음"));
  };

  search.addEventListener("input", () => {
    cursor = 0;
    draw();
  });
  search.addEventListener("keydown", (event) => {
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      cursor =
        (cursor + (event.key === "ArrowDown" ? 1 : -1) + visible.length) %
        Math.max(1, visible.length);
      draw();
      list.querySelector(".current")?.scrollIntoView({ block: "nearest" });
    }
    if (event.key === "Enter" && visible[cursor])
      pick(visible[cursor], event.shiftKey ? false : visible[cursor].run);
  });

  const panel = el("div.quick-commands", {}, [
    search,
    list,
    el("div.qc-foot", {}, [
      el("span.muted", {}, "{폴더}·{파일}은 자동 입력, {?질문}은 실행할 때 입력"),
      el(
        "button.link",
        {
          type: "button",
          onclick: () => {
            closeLayer();
            manageSnippets();
          },
        },
        "명령 관리",
      ),
    ]),
  ]);
  draw();
  popover(anchor, panel, { align: "right" });
  search.focus();
}

/* ── 관리 창 ── */

export async function manageSnippets() {
  let items = snippetList().map((item) => ({ ...item }));
  const table = el("div.snippet-editor");

  const draw = () => {
    table.replaceChildren(
      el("div.se-head", {}, [
        el("span", {}, "이름"),
        el("span", {}, "명령"),
        el("span", {}, "셸"),
        el("span", {}, "즉시 실행"),
        el("span", {}, "실행 전 확인"),
        el("span"),
      ]),
      ...items.map((item, index) => {
        const bind =
          (key, read = (node) => node.value) =>
          (event) =>
            (item[key] = read(event.target));
        return el("div.se-row", {}, [
          el("input.field", { value: item.name, oninput: bind("name") }),
          el("textarea.field.mono", {
            value: item.command,
            rows: Math.min(4, item.command.split("\n").length),
            oninput: bind("command"),
            spellcheck: false,
          }),
          el(
            "select.field",
            { onchange: bind("shell") },
            Object.entries(SHELL_LABELS).map(([value, label]) =>
              el("option", { value, selected: item.shell === value }, label),
            ),
          ),
          el("input", {
            type: "checkbox",
            checked: item.run,
            onchange: bind("run", (node) => node.checked),
            title: "클릭하면 Enter까지 전송",
          }),
          el("input", {
            type: "checkbox",
            checked: item.confirm,
            onchange: bind("confirm", (node) => node.checked),
            title: "실행 전에 한 번 더 확인",
          }),
          el("div.se-actions", {}, [
            el(
              "button.tool",
              {
                type: "button",
                title: "위로",
                disabled: index === 0,
                onclick: () => move(index, -1),
              },
              [icon("up")],
            ),
            el("button.tool", { type: "button", title: "삭제", onclick: () => remove(index) }, [
              icon("trash"),
            ]),
          ]),
        ]);
      }),
      el("div.se-foot", {}, [
        el(
          "button.btn",
          {
            type: "button",
            onclick: () => {
              items.push({ name: "새 명령", command: "", shell: "any", run: true, confirm: false });
              draw();
              table.querySelector(".se-row:last-of-type input")?.focus();
            },
          },
          [icon("plus"), "명령 추가"],
        ),
        el(
          "button.link",
          {
            type: "button",
            onclick: () => {
              items = DEFAULT_SNIPPETS.map((item) => ({ ...item }));
              draw();
            },
          },
          "기본 명령으로 되돌리기",
        ),
      ]),
    );
  };
  const move = (index, step) => {
    [items[index], items[index + step]] = [items[index + step], items[index]];
    draw();
  };
  const remove = (index) => {
    items.splice(index, 1);
    draw();
  };
  draw();

  const saved = await dialog({
    title: "빠른 명령 관리",
    body: el("div", {}, [
      el(
        "p.muted",
        {},
        "{폴더}는 탐색기에서 선택한 폴더, {파일}은 열린 문서 경로, {?질문}은 실행할 때 입력하는 값입니다. 여러 줄이면 한 줄씩 실행됩니다.",
      ),
      table,
    ]),
    wide: true,
    buttons: [
      { label: "취소", value: false },
      { label: "저장", value: true, primary: true },
    ],
  });
  if (saved) {
    setSetting(
      "snippets",
      items.filter((item) => item.name.trim() && item.command.trim()),
    );
    toast("빠른 명령 저장 완료");
  }
}
