// 한스에디터 C — 화면 글자에 옛 이름이 다시 나오면 빌드를 멈추는 검사. 옛 이름 목록은 레포 루트 용어집.md 한 곳에서 읽는다 (2026-12-09)
// 검사 기준: 화면 파일(src/*.js·index.html·workroom.html·사용 매뉴얼·휴대폰 원격·열람 화면)의 사람에게 보이는 문자열(따옴표·템플릿 문자열·HTML 글자·매뉴얼 본문)에 용어집 「옛 이름」 칸의 백틱 낱말이 있으면 파일:줄과 함께 실패한다. 주석·코드 식별자·정규식은 보지 않는다.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const FIXED = [
  "index.html",
  "workroom.html",
  "src/manual/사용매뉴얼.md",
  "server/public/rc/rc.js",
  "server/public/rc/index.html",
  "server/public/phone.js",
  "server/public/index.html",
  "server/worker.js",
];
const WORDY = new Set(["return", "typeof", "case", "do", "else", "in", "of", "new", "delete", "void", "throw", "yield", "await"]);

/** 용어집 「바꾼 이름」 표에서 [옛 이름, 화면 이름] 목록을 읽는다 */
function oldNames() {
  const text = fs.readFileSync(path.join(ROOT, "용어집.md"), "utf8");
  const section = text.split(/^## /m).find((part) => part.startsWith("바꾼 이름"));
  if (!section) throw new Error("용어집.md에 「## 바꾼 이름」 표가 없어요");
  const names = [];
  for (const row of section.split(/\r?\n/).filter((line) => line.startsWith("|")).slice(2)) {
    const [now, old] = row.split("|").slice(1, 3);
    for (const [, word] of old.matchAll(/`([^`]+)`/g)) names.push([word, now.trim()]);
  }
  return names;
}

/** JS에서 문자열 조각(따옴표·템플릿 글자 부분)만 줄 번호와 함께 뽑는다 */
function jsStrings(src) {
  const out = [];
  let i = 0;
  let line = 1;
  let prev = "";

  const quoted = (quote) => {
    const start = line;
    let text = "";
    i++;
    while (i < src.length && src[i] !== quote && src[i] !== "\n") {
      if (src[i] === "\\") i++;
      text += src[i++];
    }
    i++;
    out.push({ text, line: start });
  };

  const template = () => {
    let start = line;
    let text = "";
    i++;
    while (i < src.length && src[i] !== "`") {
      if (src[i] === "\\") {
        text += src[i + 1];
        i += 2;
      } else if (src[i] === "$" && src[i + 1] === "{") {
        out.push({ text, line: start });
        i += 2;
        code(true);
        start = line;
        text = "";
      } else {
        if (src[i] === "\n") line++;
        text += src[i++];
      }
    }
    i++;
    out.push({ text, line: start });
  };

  const regex = () => {
    let inClass = false;
    i++;
    while (i < src.length && src[i] !== "\n") {
      const c = src[i];
      if (c === "\\") i++;
      else if (c === "[") inClass = true;
      else if (c === "]") inClass = false;
      else if (c === "/" && !inClass) break;
      i++;
    }
    i++;
    while (/[a-z]/.test(src[i] || "")) i++;
  };

  function code(nested) {
    let depth = 0;
    while (i < src.length) {
      const c = src[i];
      if (c === "\n") {
        line++;
        i++;
      } else if (/\s/.test(c)) {
        i++;
      } else if (c === "/" && src[i + 1] === "/") {
        while (i < src.length && src[i] !== "\n") i++;
      } else if (c === "/" && src[i + 1] === "*") {
        const end = src.indexOf("*/", i + 2);
        line += (src.slice(i, end).match(/\n/g) || []).length;
        i = end + 2;
      } else if (c === '"' || c === "'") {
        quoted(c);
        prev = "string";
      } else if (c === "`") {
        template();
        prev = "string";
      } else if (c === "/") {
        if (!prev || /^[(,=:[!&|?{};+\-*%<>~^}]$/.test(prev) || WORDY.has(prev)) regex();
        else i++;
        prev = "/";
      } else if (/[\w$\u0080-￿]/.test(c)) {
        let word = "";
        while (i < src.length && /[\w$\u0080-￿]/.test(src[i])) word += src[i++];
        prev = word;
      } else {
        if (nested && c === "{") depth++;
        if (nested && c === "}" && depth-- === 0) {
          i++;
          return;
        }
        prev = c;
        i++;
      }
    }
  }

  code(false);
  return out;
}

/** HTML은 주석만 빼고(줄 번호는 그대로) 나머지 글자와 속성 값을 본다 */
function htmlText(src) {
  return [{ text: src.replace(/<!--[\s\S]*?-->/g, (comment) => comment.replace(/[^\n]/g, " ")), line: 1 }];
}

function targets() {
  const src = fs
    .readdirSync(path.join(ROOT, "src"))
    .filter((name) => name.endsWith(".js"))
    .map((name) => `src/${name}`);
  return [...src, ...FIXED];
}

const names = oldNames();
const found = [];
for (const file of targets()) {
  const source = fs.readFileSync(path.join(ROOT, file), "utf8");
  const pieces = file.endsWith(".js") ? jsStrings(source) : file.endsWith(".html") ? htmlText(source) : [{ text: source, line: 1 }];
  for (const { text, line } of pieces) {
    for (const [old, now] of names) {
      for (let at = text.indexOf(old); at !== -1; at = text.indexOf(old, at + old.length)) {
        const row = line + (text.slice(0, at).match(/\n/g) || []).length;
        found.push(`${file}:${row} — 옛 이름 「${old}」 → 「${now}」`);
      }
    }
  }
}

if (found.length) {
  console.error(`옛 이름이 화면 글자에 ${found.length}곳 남아 있어요. 용어집.md의 화면 이름으로 바꿔 주세요.`);
  console.error(found.join("\n"));
  process.exit(1);
}
console.log(`옛 이름 검사 통과 — 옛 이름 ${names.length}개, 파일 ${targets().length}개`);
