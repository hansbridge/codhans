// 코단스 — 공용 화면 부품: 아이콘, 요소 만들기, 알림, 펼침 메뉴, 대화상자 (2026-12-04)
import { IS_ANDROID } from "./platform.js";
import {
  createElement,
  ArrowUp,
  Bold,
  Bookmark,
  BookOpen,
  Brush,
  Check,
  ChevronDown,
  ChevronRight,
  ChevronLeft,
  ChevronsDownUp,
  Cloud,
  Code,
  Copy,
  CornerDownLeft,
  Crosshair,
  Ellipsis,
  Eraser,
  ExternalLink,
  File,
  FileCheck,
  FileCode,
  FileDown,
  FileImage,
  FilePlus,
  FileText,
  Folder,
  FolderInput,
  FolderOpen,
  FolderPlus,
  FoldVertical,
  HardDrive,
  Heading1,
  Heading2,
  Heading3,
  Highlighter,
  History,
  Image,
  Info,
  Italic,
  Keyboard,
  Link,
  List,
  ListChecks,
  ListTree,
  ListIndentDecrease,
  ListIndentIncrease,
  ListOrdered,
  Maximize2,
  MessageSquare,
  Minimize2,
  Minus,
  Monitor,
  Moon,
  Palette,
  PanelLeft,
  Pencil,
  Pilcrow,
  Pin,
  Plug,
  Pipette,
  Library,
  Play,
  Plus,
  Quote,
  Redo2,
  Replace,
  RotateCcw,
  RotateCw,
  RotateCwSquare,
  Save,
  Search,
  Settings,
  ShieldCheck,
  SlidersHorizontal,
  Smartphone,
  SquareCode,
  SquareTerminal,
  Star,
  Strikethrough,
  Sun,
  Superscript,
  Table,
  Tablet,
  TextSelect,
  Trash2,
  TriangleAlert,
  Underline,
  Undo2,
  UnfoldVertical,
  WandSparkles,
  Workflow,
  WrapText,
  X,
  Zap,
  SendHorizontal,
  Square,
  Paperclip,
  GitBranch,
  EyeOff,
  ChevronUp,
} from "lucide";

const ICONS = {
  bold: Bold,
  italic: Italic,
  strike: Strikethrough,
  underline: Underline,
  code: Code,
  h1: Heading1,
  h2: Heading2,
  h3: Heading3,
  list: List,
  listOrdered: ListOrdered,
  listChecks: ListChecks,
  quote: Quote,
  codeBlock: SquareCode,
  link: Link,
  image: Image,
  table: Table,
  minus: Minus,
  br: CornerDownLeft,
  footnote: Superscript,
  details: ChevronsDownUp,
  comment: MessageSquare,
  diagram: Workflow,
  kbd: Keyboard,
  mark: Highlighter,
  newFile: FilePlus,
  open: FolderOpen,
  save: Save,
  saveAs: FileDown,
  history: History,
  undo: Undo2,
  redo: Redo2,
  search: Search,
  replace: Replace,
  sliders: SlidersHorizontal,
  book: BookOpen,
  indent: ListIndentIncrease,
  outdent: ListIndentDecrease,
  whitespace: Pilcrow,
  wrap: WrapText,
  eraser: Eraser,
  wand: WandSparkles,
  sidebar: PanelLeft,
  terminal: SquareTerminal,
  sun: Sun,
  moon: Moon,
  up: ArrowUp,
  refresh: RotateCw,
  turn: RotateCwSquare,
  drive: HardDrive,
  crosshair: Crosshair,
  star: Star,
  folder: Folder,
  folderPlus: FolderPlus,
  file: File,
  fileText: FileText,
  fileCode: FileCode,
  fileImage: FileImage,
  chevronRight: ChevronRight,
  chevronLeft: ChevronLeft,
  chevronDown: ChevronDown,
  close: X,
  plus: Plus,
  zap: Zap,
  folderInput: FolderInput,
  shield: ShieldCheck,
  maximize: Maximize2,
  minimize: Minimize2,
  play: Play,
  copy: Copy,
  external: ExternalLink,
  trash: Trash2,
  pencil: Pencil,
  phone: Smartphone,
  tablet: Tablet,
  monitor: Monitor,
  alert: TriangleAlert,
  check: Check,
  more: Ellipsis,
  brush: Brush,
  palette: Palette,
  pipette: Pipette,
  library: Library,
  reset: RotateCcw,
  multiEdit: TextSelect,
  cloud: Cloud,
  settings: Settings,
  fileCheck: FileCheck,
  keyboard: Keyboard,
  info: Info,
  outline: ListTree,
  bookmark: Bookmark,
  foldAll: FoldVertical,
  pin: Pin,
  plug: Plug,
  unfoldAll: UnfoldVertical,
  send: SendHorizontal,
  stop: Square,
  attach: Paperclip,
  branch: GitBranch,
  hide: EyeOff,
  chevronUp: ChevronUp,
};

export function icon(name) {
  const svg = createElement(ICONS[name]);
  svg.setAttribute("aria-hidden", "true");
  svg.classList.add("icon");
  return svg;
}

/** el("button.tool", { title, onclick }, [자식...]) 형식으로 요소를 만든다. */
export function el(spec, props = {}, children = []) {
  const [tag, ...classes] = spec.split(".");
  const node = document.createElement(tag || "div");
  if (classes.length) node.className = classes.join(" ");

  for (const [key, value] of Object.entries(props)) {
    if (value === undefined || value === null || value === false) continue;
    if (key.startsWith("on")) node.addEventListener(key.slice(2), value);
    else if (key === "dataset") Object.assign(node.dataset, value);
    else if (key in node && key !== "list") node[key] = value;
    else node.setAttribute(key, value === true ? "" : value);
  }

  for (const child of [].concat(children)) {
    if (child === null || child === undefined || child === false) continue;
    node.append(child instanceof Node ? child : document.createTextNode(String(child)));
  }
  return node;
}

/** 자식을 갈아 끼운다. null·false는 건너뛴다(replaceChildren은 "null" 글자로 넣어 버린다). */
export function setChildren(node, ...children) {
  node.replaceChildren(
    ...children.filter((child) => child !== null && child !== undefined && child !== false),
  );
}

/** 아이콘 버튼. 설명은 마우스를 올리면 뜬다. */
export function iconButton(iconName, title, onclick, extraClass = "") {
  return el(
    `button.tool${extraClass ? "." + extraClass : ""}`,
    { title, onclick, type: "button" },
    [icon(iconName)],
  );
}

/* ── 알림 ── */

let toastHost;

export function toast(message, { action, actionLabel, duration = 3200, tone } = {}) {
  toastHost ||= document.body.appendChild(el("div.toast-host"));
  const item = el(`div.toast${tone ? "." + tone : ""}`, {}, [el("span", {}, message)]);

  if (action) {
    item.append(
      el(
        "button.link",
        {
          type: "button",
          onclick: () => {
            action();
            item.remove();
          },
        },
        actionLabel,
      ),
    );
  }
  toastHost.append(item);
  setTimeout(() => item.remove(), duration);
  return item;
}

/* ── 펼침 메뉴 ── */

let openLayer = null;

export function closeLayer() {
  openLayer?.remove();
  openLayer = null;
}

/** 아래로 넘치면 위로 편다. flipY: 위로 펼 때 아랫변이 닿을 자리(단추 윗변) */
/** 화면 가장자리 여백(휴대폰 상태 표시줄·탐색 버튼). PC는 0 */
function inset(side) {
  return parseFloat(getComputedStyle(document.documentElement).getPropertyValue(`--inset-${side}`)) || 0;
}

/** 펼침 창을 화면 안에 둔다. 휴대폰 탐색 버튼이 있는 가장자리는 비운다 */
function placeLayer(layer, x, y, flipY = y) {
  document.body.append(layer);
  const rect = layer.getBoundingClientRect();
  const right = window.innerWidth - inset("right") - 8;
  const bottom = window.innerHeight - inset("bottom") - 8;
  const left = Math.min(x, right - rect.width);
  const top = y + rect.height > bottom ? Math.max(inset("top") + 8, flipY - rect.height) : y;
  layer.style.left = `${Math.max(inset("left") + 8, left)}px`;
  layer.style.top = `${top}px`;
}

/** 버튼 아래에 붙는 펼침 창. content는 요소. */
export function popover(anchor, content, { align = "left" } = {}) {
  closeLayer();
  const layer = el("div.layer.popover", {}, [content]);
  const rect = anchor.getBoundingClientRect();
  placeLayer(layer, align === "right" ? rect.right : rect.left, rect.bottom + 4);
  if (align === "right") layer.style.left = `${Math.max(8, rect.right - layer.offsetWidth)}px`;
  openLayer = layer;
  return layer;
}

/** 항목: { label, icon, hint, action, danger, disabled, checked, desktop } 또는 "-". desktop은 PC에서만 */
export function menu(items, x, y, flipY = y) {
  closeLayer();
  const layer = el("div.layer.menu", { role: "menu" });
  const shown = items
    .filter((item) => item && !(IS_ANDROID && item.desktop))
    .filter((item, index, list) => item !== "-" || (index > 0 && list[index - 1] !== "-"));
  while (shown.at(-1) === "-") shown.pop();

  for (const item of shown) {
    if (item === "-") {
      layer.append(el("div.menu-sep"));
      continue;
    }
    const row = el(
      `button.menu-item${item.danger ? ".danger" : ""}`,
      {
        type: "button",
        disabled: item.disabled,
        onclick: () => {
          closeLayer();
          item.action?.();
        },
      },
      [
        item.checked === undefined
          ? item.icon
            ? icon(item.icon)
            : el("span.icon-gap")
          : el("span.check", {}, item.checked ? "✓" : ""),
        el("span.menu-label", {}, item.label),
        item.hint ? el("span.menu-hint", {}, item.hint) : null,
      ],
    );
    layer.append(row);
  }
  placeLayer(layer, x, y, flipY);
  openLayer = layer;
}

export function menuAt(anchor, items) {
  const rect = anchor.getBoundingClientRect();
  menu(items, rect.left, rect.bottom + 4, rect.top - 4);
}

document.addEventListener(
  "mousedown",
  (event) => {
    if (openLayer && !openLayer.contains(event.target)) closeLayer();
  },
  true,
);

document.addEventListener("keydown", (event) => {
  if (event.key === "Escape" && openLayer) closeLayer();
});

/* ── 대화상자 ── */

/**
 * buttons: [{ label, value, primary, danger }] — 누른 버튼의 value를 돌려준다. Esc는 null.
 * subject: 무엇에 대한 질문인지(파일 이름 등). 제목 위에 따로 보여 「을(를)」 같은 조사 맞추기를 없앤다.
 */
/**
 * 질문 상자. 버튼의 keep을 켜면 눌러도 닫히지 않는다.
 * bind(close)를 주면 바깥에서 닫을 수 있다(깃허브 로그인처럼 기다리다 저절로 닫히는 상자)
 */
export function dialog({ title, subject, body, buttons, wide = false, bind = null }) {
  return new Promise((resolve) => {
    const finish = (value) => {
      backdrop.remove();
      document.removeEventListener("keydown", onKey, true);
      resolve(value);
    };
    const onKey = (event) => {
      if (event.key === "Escape") {
        event.stopPropagation();
        finish(null);
      }
    };

    const actions = el(
      "div.dialog-actions",
      {},
      buttons.map((button) =>
        el(
          `button.btn${button.primary ? ".primary" : ""}${button.danger ? ".danger" : ""}`,
          {
            type: "button",
            onclick: () => {
              const value = typeof button.value === "function" ? button.value() : button.value;
              if (!button.keep) finish(value);
            },
          },
          button.label,
        ),
      ),
    );

    const box = el(`div.dialog${wide ? ".wide" : ""}`, { role: "dialog" }, [
      subject ? el("div.dialog-subject", {}, subject) : null,
      el("h2", {}, title),
      typeof body === "string" ? el("p", {}, body) : body,
      actions,
    ]);
    const backdrop = el("div.backdrop", {}, [box]);

    document.body.append(backdrop);
    document.addEventListener("keydown", onKey, true);
    bind?.(finish);
    (box.querySelector("input, textarea") || actions.querySelector(".primary"))?.focus();
  });
}

export function confirmDialog(title, body, okLabel = "확인", danger = false, subject = null) {
  return dialog({
    title,
    subject,
    body,
    buttons: [
      { label: "취소", value: false },
      { label: okLabel, value: true, primary: true, danger },
    ],
  });
}

export function promptDialog(title, initial = "", placeholder = "", okLabel = "확인") {
  const input = el("input.field", { value: initial, placeholder, spellcheck: false });
  input.addEventListener("keydown", (event) => {
    if (event.key === "Enter") input.closest(".dialog").querySelector(".primary").click();
  });
  setTimeout(() => input.select(), 0);

  return dialog({
    title,
    body: input,
    buttons: [
      { label: "취소", value: null },
      { label: okLabel, value: () => input.value, primary: true },
    ],
  });
}
