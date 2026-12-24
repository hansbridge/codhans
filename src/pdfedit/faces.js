// 문서 글꼴에 없는 글자를 대신 쓸 글꼴 고르기. 설치된 글꼴이 먼저이고 앱에 든 글꼴이 다음이다
import { PdfEditError } from "./errors.js";
import { FontFile } from "./fontfile.js";

/** 앱에 든 글꼴. 목록에 있어도 파일이 없으면 다음 후보를 쓴다 */
export const FACES = [
  face("NotoSansKR", "Noto Sans KR", "NotoSansKR-Regular.otf", "NotoSansKR-Bold.otf"),
  face("NotoSerifKR", "Noto Serif KR", "NotoSerifKR-Regular.otf", "NotoSerifKR-Bold.otf", true),
  face("KoPubDotum", "KoPub돋움체", "KoPubDotumMedium.ttf", "KoPubDotumBold.ttf"),
  face("KoPubBatang", "KoPub바탕체", "KoPubBatangMedium.ttf", "KoPubBatangBold.ttf", true),
  face("NanumGothic", "나눔고딕", "NanumGothic-Regular.ttf", "NanumGothicBold.ttf"),
  face("NanumMyeongjo", "나눔명조", "NanumMyeongjo-Regular.ttf", "NanumMyeongjo-Bold.ttf", true),
  face("NanumSquare", "나눔스퀘어", "NanumSquareR.ttf", "NanumSquareB.ttf"),
  face("Pretendard", "Pretendard", "Pretendard-Regular.otf", "Pretendard-Bold.otf"),
  face("SCDream", "에스코어 드림", "SCDream4.otf", "SCDream6.otf"),
];

function face(id, label, regular, bold, serif = false) {
  return { id, label, regular, bold, serif };
}

/** 문서 글꼴 이름 → 모양이 가까운 앱 글꼴 */
const SIMILAR = [
  [/nanum\s*square|나눔\s*스퀘어/i, "NanumSquare"],
  [/nanum\s*(myeongjo|brush)|나눔\s*명조/i, "NanumMyeongjo"],
  [/nanum|나눔/i, "NanumGothic"],
  [/pretendard|프리텐다드|inter\b|apple\s*sd|spoqa/i, "Pretendard"],
  [/s-?core|에스코어|scdream/i, "SCDream"],
  [/kopub.*(batang|바탕)/i, "KoPubBatang"],
  [/kopub|gulim|dotum|굴림|돋움|견고딕|중고딕/i, "KoPubDotum"],
  [/noto\s*serif|source\s*han\s*serif|본명조/i, "NotoSerifKR"],
  [/batang|gungsuh|바탕|궁서|신명조|견명조|명조|myungjo|myeongjo/i, "KoPubBatang"],
  [/times|serif(?!\w*less)|georgia|garamond|cambria|roman/i, "NotoSerifKR"],
];

const cleanName = (name) => name.replace(/^[A-Z]{6}\+/, "");
const BOLD = /bold|black|heavy|semibold|demi|굵은|볼드|[-_ ]B$/i;
const ITALIC = /italic|oblique|기울/i;

/** 글꼴 이름에서 계열과 굵기를 읽는다 */
export function describeFont(name, flags = 0) {
  const clean = cleanName(name);
  return {
    name: clean,
    family: clean.replace(/[,-].*$/, "").replace(/(MT|PS)$/, ""),
    bold: BOLD.test(clean) || (flags & 0x40000) !== 0,
    italic: ITALIC.test(clean) || (flags & 0x40) !== 0,
    serif: (flags & 2) !== 0,
  };
}

export function rejectLost(chars) {
  if (!chars.length) return;
  throw new PdfEditError("glyph", `쓸 수 있는 글꼴이 없는 글자: ${chars.join(" ")}`, { chars });
}

export class FaceShelf {
  /**
   * loadFont(파일 이름)은 앱에 든 글꼴의 바이트를 준다.
   * findFont({ name, family, bold, italic, serif, text })는 이 PC에 설치된 글꼴을 찾아
   * { name, bytes, index }를 준다. 없으면 null이고, 휴대폰에서는 함수 자체를 주지 않는다
   */
  constructor({ loadFont, findFont }) {
    this.loadFont = loadFont;
    this.findFont = findFont;
    this.files = new Map();
    this.requests = new Map();
  }

  get(key) {
    return this.files.get(key);
  }

  async builtin(fileName) {
    if (!this.files.has(fileName)) {
      const bytes = await Promise.resolve(this.loadFont(fileName)).catch(() => null);
      const known = FACES.find((f) => f.regular === fileName || f.bold === fileName);
      const item = { key: fileName, label: known.label, installed: false };
      this.files.set(fileName, bytes && { ...item, font: new FontFile(bytes) });
    }
    return this.files.get(fileName);
  }

  async installed(request) {
    if (!this.findFont) return null;
    const id = JSON.stringify(request);
    if (!this.requests.has(id)) this.requests.set(id, await this.loadInstalled(request));
    return this.requests.get(id);
  }

  async loadInstalled(request) {
    const found = await this.findFont(request);
    if (!found) return null;
    const key = "installed:" + found.name;
    if (!this.files.has(key)) {
      const font = new FontFile(found.bytes, found.index ?? 0);
      this.files.set(key, { key, label: found.name, font, installed: true });
    }
    return this.files.get(key);
  }

  /** 원래 글꼴이나 사용자가 고른 글꼴 그대로인지. 아니면 대신 쓴 글꼴이다 */
  isAsked({ name, family, bold, italic, serif }, key) {
    const own = this.requests.get(JSON.stringify({ name, family, bold, italic, serif }));
    const chosen = FACES.find((f) => f.id === name || f.label === name);
    return own?.key === key || (!!chosen && [chosen.regular, chosen.bold].includes(key));
  }

  *candidates({ name, bold, serif }) {
    const chosen = FACES.find((f) => f.id === name || f.label === name);
    const similar = SIMILAR.find(([pattern]) => pattern.test(name))?.[1];
    const model = chosen ?? FACES.find((f) => f.id === similar);
    const base = (model?.serif ?? serif) ? "NotoSerifKR" : "NotoSansKR";
    const ids = [chosen?.id, similar, base, "NotoSansKR", "KoPubDotum"].filter(Boolean);
    for (const id of new Set(ids)) {
      const item = FACES.find((f) => f.id === id);
      yield bold ? item.bold : item.regular;
    }
  }

  /**
   * 글자마다 쓸 글꼴을 정한다. 가장 비슷한 글꼴에 없는 글자만 다음 글꼴로 채운다.
   * 어디에도 없는 글자는 lost에 담는다
   */
  async choose(request, text) {
    const wanted = [...new Set(text)].filter((c) => !/[\r\n]/.test(c));
    const list = [];
    const { name, family, bold, italic, serif } = request;
    const own = await this.installed({ name, family, bold, italic, serif });
    if (own) list.push(own);
    if (!own || own.font.missing(wanted.join("")).length) {
      for (const file of this.candidates(request)) {
        const item = await this.builtin(file);
        if (!item) continue;
        list.push(item);
        if (wanted.every((c) => list.some((f) => f.font.draws(c)))) break;
      }
    }
    const faces = new Map();
    const missing = [];
    for (const char of wanted) {
      const item = list.find((f) => f.font.draws(char));
      if (item) faces.set(char, item);
      else missing.push(char);
    }
    if (missing.length) {
      const extra = await this.installed({ text: missing.join(""), bold, italic, serif });
      for (const char of missing.filter((c) => extra?.font.draws(c))) faces.set(char, extra);
    }
    const lost = missing.filter((c) => !faces.has(c) && c.trim());
    return { faces, lost };
  }
}
