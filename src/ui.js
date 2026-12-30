// 코단스 — 공용 화면 부품: 아이콘, 요소 만들기, 알림, 펼침 메뉴, 대화상자 (2026-12-04)
import { IS_ANDROID } from "./platform.js";
import {
  createElement,
  AppWindow,
  Eye,
  ArrowLeft,
  ArrowDown,
  ArrowUp,
  ArrowDown10,
  Bold,
  Bookmark,
  BookOpen,
  Brush,
  Check,
  CircleQuestionMark,
  ChevronDown,
  ChevronRight,
  ChevronLeft,
  ChevronsDownUp,
  Cloud,
  Columns2,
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
  FileSearch,
  FileText,
  Folder,
  FolderInput,
  FolderOpen,
  FolderPlus,
  FoldVertical,
  Hand,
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
  LocateFixed,
  ListOrdered,
  Maximize,
  Maximize2,
  MessageSquare,
  Minimize,
  Minimize2,
  Minus,
  Monitor,
  Moon,
  Palette,
  PanelLeft,
  PencilRuler,
  Pencil,
  Pilcrow,
  Pin,
  Plug,
  Pipette,
  Play,
  Plus,
  Printer,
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
  Users,
  UnfoldVertical,
  WandSparkles,
  Workflow,
  WrapText,
  Usb,
  Wifi,
  X,
  Zap,
  Power,
  SendHorizontal,
  Square,
  Paperclip,
  GitBranch,
  EyeOff,
  ChevronUp,
  MousePointer2,
  Type,
  Shapes,
  Signature,
  Files,
  Crop,
  Download,
  TextAlignStart,
  TextAlignCenter,
  TextAlignEnd,
  MessageSquareText,
  TextCursorInput,
  ArrowUpToLine,
  ArrowDownToLine,
  GripVertical,
  FileInput,
  FileOutput,
  ArrowLeftRight,
  MoveHorizontal,
  ScanText,
  ZoomIn,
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
  question: CircleQuestionMark,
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
  cursorMark: LocateFixed,
  wrap: WrapText,
  eraser: Eraser,
  wand: WandSparkles,
  sidebar: PanelLeft,
  terminal: SquareTerminal,
  sun: Sun,
  moon: Moon,
  up: ArrowUp,
  arrowDown: ArrowDown,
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
  power: Power,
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
  back: ArrowLeft,
  users: Users,
  fullscreen: Maximize,
  exitFullscreen: Minimize,
  split: Columns2,
  window: AppWindow,
  eye: Eye,
  hand: Hand,
  tools: PencilRuler,
  findInFile: FileSearch,
  jumpPage: ArrowDown10,
  printer: Printer,
  zoom: ZoomIn,
  wifi: Wifi,
  usb: Usb,
  pointer: MousePointer2,
  text: Type,
  shapes: Shapes,
  signature: Signature,
  pages: Files,
  crop: Crop,
  download: Download,
  alignLeft: TextAlignStart,
  alignCenter: TextAlignCenter,
  alignRight: TextAlignEnd,
  memo: MessageSquareText,
  textbox: TextCursorInput,
  rowAbove: ArrowUpToLine,
  rowBelow: ArrowDownToLine,
  grip: GripVertical,
  filePlus: FileInput,
  exportFile: FileOutput,
  swap: ArrowLeftRight,
  fitWidth: MoveHorizontal,
  scanText: ScanText,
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

/** 자식을 nodes와 같게 맞춘다. 그대로인 것은 떼었다 붙이지 않아 초점·선택·스크롤이 남는다 */
export function syncChildren(parent, nodes) {
  const wanted = new Set(nodes);
  for (const child of [...parent.childNodes]) if (!wanted.has(child)) child.remove();
  let at = parent.firstChild;
  for (const node of nodes) {
    if (node === at) at = at.nextSibling;
    else parent.insertBefore(node, at);
  }
}

/**
 * 좁으면 앞쪽을 줄이고 끝을 보이는 경로 글자. 칸은 오른쪽부터 채우고(direction: rtl) 글자는 왼쪽부터 읽게 해,
 * 끝의 「\\」가 앞으로 튀어 나가 「D:\\」가 「\\:D」로 보이는 일을 막는다
 */
export const pathText = (text) => el("bdi", { dir: "ltr" }, text);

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
  // 같은 알림이 잇달아 오면 쌓지 않고 다시 띄운다
  for (const old of toastHost.children) {
    if (old.firstChild.textContent === String(message)) old.remove();
  }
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
const BARS = ".pe-bar, .preview-bar, .dv-toolbar, #statusbar";
const LAYER_GAP = 6;

export function closeLayer() {
  openLayer?.remove();
  openLayer = null;
}

/** 아래로 넘치면 위로 편다. flipY: 위로 펼 때 아랫변이 닿을 자리(단추 윗변) */
/** 화면 가장자리 여백(휴대폰 상태 표시줄·탐색 버튼). PC는 0 */
function inset(side) {
  return (
    parseFloat(getComputedStyle(document.documentElement).getPropertyValue(`--inset-${side}`)) || 0
  );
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
  // 막대 안의 버튼이면 막대를 덮지 않게 막대의 가장자리에서 편다
  const edge = anchor.closest(BARS)?.getBoundingClientRect() || rect;
  placeLayer(layer, rect.left, edge.bottom + LAYER_GAP, edge.top - LAYER_GAP);
  const width = layer.offsetWidth;
  const farthest = window.innerWidth - inset("right") - 8 - width;
  const wanted = { right: rect.right - width, center: (rect.left + rect.right - width) / 2 }[align];
  if (wanted !== undefined) {
    layer.style.left = `${Math.max(inset("left") + 8, Math.min(farthest, wanted))}px`;
  }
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
        item.hint ? el("span.menu-hint", {}, pathText(item.hint)) : null,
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

/* ── 확인 창 ── */

/** 아무것도 하지 않고 닫는 버튼. 어느 창에서나 맨 끝에 둔다 */
const isDismiss = ({ value, keep }) =>
  !keep && (value === null || value === false || value === "cancel");

/** 어느 기기, 어느 창에서나 실행 → 다른 선택 → 취소 */
const buttonRank = (button) => (isDismiss(button) ? 2 : button.primary ? 0 : 1);

/**
 * 물어보는 창. 누른 버튼의 value를 돌려준다(함수면 부른 값). Esc는 null.
 * - title은 상황, subject·place는 그 아래 줄(파일 이름 · 위치)
 * - buttons: [{ label, value, primary, danger, key, keep }]. 적은 차례와 관계없이 실행 → 다른 선택 → 취소로 놓는다.
 *   key: "S"면 S 자판으로도 누른다(한글 입력 상태에서도). keep을 켜면 눌러도 닫히지 않는다
 * - safe: 되돌릴 수 없는 일. Enter가 취소를 누르게 한다
 * - bind(close)를 주면 바깥에서 닫을 수 있다(깃허브 로그인처럼 기다리다 저절로 닫히는 창)
 */
export function dialog({
  title,
  subject,
  place,
  body,
  buttons,
  wide = false,
  safe = false,
  bind = null,
}) {
  return new Promise((resolve) => {
    const cameFrom = document.activeElement;
    const finish = (value) => {
      backdrop.remove();
      document.removeEventListener("keydown", onKey, true);
      // 휴대폰에서 글 칸으로 돌려보내면 키보드가 다시 올라온다
      if (!IS_ANDROID) cameFrom?.focus?.();
      resolve(value);
    };

    const shown = [...buttons].sort((a, b) => buttonRank(a) - buttonRank(b));
    const form = hasField(body);
    const enterAt = safe ? shown.findIndex(isDismiss) : 0;
    const keyHint = (button, index) => {
      if (button.key) return button.key;
      if (isDismiss(button)) return "Esc";
      return index === enterAt && !form ? "Enter" : "";
    };
    const nodes = shown.map((button, index) => {
      const hint = keyHint(button, index);
      return el(
        `button.btn${button.primary ? ".main" : ""}${button.primary && !isDismiss(button) ? ".primary" : ""}${button.danger ? ".danger" : ""}`,
        {
          type: "button",
          onclick: () => {
            const value = typeof button.value === "function" ? button.value() : button.value;
            if (!button.keep) finish(value);
          },
        },
        [button.label, hint ? el("kbd", {}, hint) : null],
      );
    });

    const box = el(`div.dialog${wide ? ".wide" : ""}`, { role: "dialog", "aria-label": title }, [
      el("h2", {}, title),
      subject
        ? el("div.dialog-subject", {}, [
            el("b", {}, subject),
            place ? el("span", {}, " · ") : null,
            place ? el("span.dialog-place", {}, pathText(place)) : null,
          ])
        : null,
      typeof body === "string" ? el("p", {}, body) : body,
      el("div.dialog-actions", {}, nodes),
    ]);
    const backdrop = el("div.backdrop", {}, [box]);
    const enterNode = nodes[enterAt];

    const onKey = (event) => {
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        return finish(null);
      }
      if (event.isComposing || event.ctrlKey || event.altKey || event.metaKey) return;
      if (event.target.closest?.("input, textarea")) return;
      const chosen = shown.findIndex((button) => button.key && event.code === `Key${button.key}`);
      const outside = event.key === "Enter" && !box.contains(document.activeElement);
      if (chosen < 0 && !outside) return;
      event.preventDefault();
      event.stopPropagation();
      (nodes[chosen] || enterNode).click();
    };

    document.body.append(backdrop);
    document.addEventListener("keydown", onKey, true);
    bind?.(finish);
    (box.querySelector("input, textarea") || enterNode)?.focus();
  });
}

const hasField = (body) =>
  body instanceof Element && Boolean(body.querySelector("input, textarea"));

/** options: { danger, safe, subject, place } */
export function confirmDialog(title, body, okLabel = "확인", { danger = false, ...rest } = {}) {
  return dialog({
    title,
    body,
    ...rest,
    buttons: [
      { label: okLabel, value: true, primary: true, danger },
      { label: "취소", value: false },
    ],
  });
}

/** stemOnly: 파일 이름이면 확장자를 뺀 부분만 골라 둔다 */
export function promptDialog(
  title,
  initial = "",
  placeholder = "",
  okLabel = "확인",
  { stemOnly = false, inputMode = "text" } = {},
) {
  const input = el("input.field", { value: initial, placeholder, inputMode, spellcheck: false });
  input.addEventListener("keydown", (event) => {
    if (event.key === "Enter" && !event.isComposing)
      input.closest(".dialog").querySelector(".main").click();
  });
  const dot = stemOnly ? String(initial).lastIndexOf(".") : -1;
  setTimeout(() => (dot > 0 ? input.setSelectionRange(0, dot) : input.select()), 0);

  return dialog({
    title,
    body: input,
    buttons: [
      { label: okLabel, value: () => input.value, primary: true },
      { label: "취소", value: null },
    ],
  });
}
