// 편집 세션의 바탕: 열린 문서와 쪽, 편집 상태와 되돌리기, 글꼴·이미지 준비, 쪽 그리기
import { EMPTY_EDIT, nextId } from "./edits.js";
import { PdfEditError } from "./engine.js";
import { FaceShelf } from "./faces.js";
import { FormView } from "./formview.js";
import { LivePage } from "./live.js";
import { multiply } from "./matrix.js";
import { PictureStore, cropPicture, readBitmap } from "./pictures.js";
import { SourceDocument } from "./source.js";
import { toUnicodeMap } from "./splice.js";

const LIVE_LIMIT = 6;
// PDF 권한 비트: 내용 수정, 주석, 쪽 구성
const PERMISSIONS = { content: 8, annotate: 32, assemble: 1024 };
const RENDER_ANNOTATIONS = 1;
const RENDER_RGBA = 16;
const BGRX = 3;

export const newPage = (src, index) => ({
  uid: nextId("page"),
  src,
  index,
  rotate: 0,
  edit: EMPTY_EDIT,
});

/** 배열의 at번째에서 count개를 items로 바꾼 새 배열 */
export function replaceAt(list, at, items, count = 1) {
  return [...list.slice(0, at), ...items, ...list.slice(at + count)];
}

export class SessionCore {
  /**
   * loadFont(파일 이름)은 src/fonts의 바이트를, findFont(조건)는 이 PC에 설치된 글꼴을 준다.
   * findFont가 없으면 앱에 든 글꼴만 쓴다
   */
  static open({ engine, bytes, password = "", loadFont, findFont }) {
    const doc = engine.open(bytes, password);
    const { api } = engine;
    const encrypted = !!api.EPDF_IsEncrypted(doc.handle);
    const permissions = api.FPDF_GetDocUserPermissions(doc.handle);
    const owner = !encrypted || !!api.EPDF_IsOwnerUnlocked(doc.handle);
    const signatures = Math.max(0, api.FPDF_GetSignatureCount(doc.handle));
    const session = new this(engine, { loadFont, findFont });
    session.permissions = owner ? -1 : permissions;
    session.security = encrypted ? { password, permissions } : null;
    session.signatures = signatures;
    const normalized = engine.save(doc.handle);
    doc.close();
    session.addSource(normalized);
    const count = session.sources[0].doc.pageCount;
    session.state = { pages: Array.from({ length: count }, (_, i) => newPage(0, i)) };
    session.savedState = session.state;
    return session;
  }

  constructor(engine, { loadFont, findFont }) {
    this.engine = engine;
    this.shelf = new FaceShelf({ loadFont, findFont });
    this.pictures = new PictureStore(engine);
    this.sources = [];
    this.past = [];
    this.future = [];
    this.live = new Map();
    /** 원본 순번 → 입력 칸을 그리는 문서. 양식이 없으면 null */
    this.formViews = new Map();
    this.faces = new Map();
    this.drawn = new Map();
    this.depth = 0;
    this.lastMerge = null;
    /** 이어 치는 글이 시작한 자리. 겹침을 견줄 때 쓴다 */
    this.typing = null;
    this.stamps = new WeakMap();
    this.stampSerial = 0;
    /** save가 바이트로 만든 상태들. 파일에 다 쓴 버전만 저장된 것으로 표시하는 데 쓴다 */
    this.versions = new Map();
    this.queue = Promise.resolve();
  }

  addSource(bytes) {
    this.sources.push(new SourceDocument(this.engine.open(bytes)));
    return this.sources.length - 1;
  }

  close() {
    for (const page of this.live.values()) page.close();
    this.live.clear();
    for (const view of this.formViews.values()) view?.close();
    this.formViews.clear();
    for (const source of this.sources) source.close();
    this.sources = [];
  }

  /* ── 열린 쪽 ── */

  pageState(index) {
    const page = this.state.pages[index];
    if (!page) throw new PdfEditError("page", "없는 쪽입니다", { page: index });
    return page;
  }

  page(index) {
    return this.open(this.pageState(index));
  }

  open(state) {
    let live = this.live.get(state.uid);
    if (live && live.state === state) {
      this.live.delete(state.uid);
      this.live.set(state.uid, live);
      return live;
    }
    this.live.delete(state.uid);
    if (!live || !this.updated(live, state)) {
      live?.close();
      live = new LivePage(this, state);
    }
    this.live.set(state.uid, live);
    if (this.live.size > LIVE_LIMIT) {
      const [oldest, page] = this.live.entries().next().value;
      page.close();
      this.live.delete(oldest);
    }
    return live;
  }

  updated(live, state) {
    try {
      return live.update(state);
    } catch (error) {
      live.close();
      throw error;
    }
  }

  /** applyEdit가 글꼴과 이미지를 만들 때 쓰는 도구 */
  applyContext(handle, page) {
    const { engine, pictures } = this;
    return {
      engine,
      handle,
      liveFace: (face, item) => this.liveFace(handle, face, item),
      liveImage: (item, original) => {
        let picture = item.original
          ? pictures.pixelsOf(handle, page, original.object)
          : pictures.get(item.image);
        if (item.crop) picture = cropPicture(this.pixels(picture), item.crop);
        const object = pictures.create(handle, picture);
        engine.setMatrix(object, item.matrix);
        return object;
      },
      croppedImage: ({ object, outer }, crop) => {
        const picture = cropPicture(pictures.pixelsOf(handle, page, object), crop);
        const cropped = pictures.create(handle, picture);
        engine.setMatrix(cropped, multiply(engine.matrix(object), outer));
        return cropped;
      },
    };
  }

  pixels(picture) {
    if (picture.rgba) return picture;
    const doc = this.engine.blank();
    const object = this.pictures.create(doc.handle, picture);
    const pixels = this.pictures.pixelsOf(doc.handle, 0, object);
    this.engine.api.FPDFPageObj_Destroy(object);
    doc.close();
    return pixels;
  }

  /** 대체 글꼴을 열린 문서에 싣는다. 저장본에는 문서 전체에서 쓴 글자로 새로 만들어 넣는다 */
  liveFace(handle, key, item) {
    const { engine } = this;
    const name = `${handle} ${key}`;
    const loaded = this.faces.get(name) ?? [];
    const chars = item.glyphs.filter((g) => !g.blank).map((g) => g.char);
    let entry = loaded.find(({ glyphs }) => chars.every((c) => glyphs.has(c)));
    if (!entry) {
      const text = [...(loaded.at(-1)?.glyphs.keys() ?? []), ...chars].join("");
      const { bytes, glyphs, count } = this.shelf.get(key).font.subset(text);
      const map = new Uint8Array(count * 2);
      for (let i = 0; i < count; i++) map.set([i >> 8, i & 255], i * 2);
      const font = engine.withBytes(bytes, (data) =>
        engine.withBytes(map, (ids) => {
          const { api } = engine;
          const unicode = toUnicodeMap(glyphs);
          return api.FPDFText_LoadCidType2Font(
            handle,
            data,
            bytes.length,
            unicode,
            ids,
            map.length,
          );
        }),
      );
      if (!font) throw new PdfEditError("font", "글꼴을 읽지 못했습니다", { font: key });
      entry = { font, glyphs };
      loaded.push(entry);
      this.faces.set(name, loaded);
    }
    return { font: entry.font, codeOf: (glyph) => entry.glyphs.get(glyph.char) };
  }

  forgetFaces(handle) {
    for (const name of [...this.faces.keys()]) {
      if (name.startsWith(handle + " ")) this.faces.delete(name);
    }
    for (const name of [...this.drawn.keys()]) {
      if (name.startsWith(handle + " ")) this.drawn.delete(name);
    }
  }

  /** 글꼴 안에 그 코드의 모양이 실제로 있는지 그려서 확인한다. 엔진은 없어도 성공이라 답한다 */
  draws(live, style, { code }) {
    const { api } = this.engine;
    if (api.FPDFFont_GetIsEmbedded(style.fontKey) === 0) return true;
    const name = `${live.handle} ${style.fontKey} ${code}`;
    if (!this.drawn.has(name)) {
      const shape = this.glyphShape(live, style.fontKey, code);
      const blank = this.glyphShape(live, style.fontKey, 0);
      this.drawn.set(name, shape !== "" && (code === 0 || shape !== blank));
    }
    return this.drawn.get(name);
  }

  glyphShape(live, font, code) {
    const { engine } = this;
    const { api } = engine;
    const object = api.FPDFPageObj_CreateTextObj(live.handle, font, 24);
    const codes = new Uint8Array(Uint32Array.of(code).buffer);
    engine.withBytes(codes, (p) => api.FPDFText_SetCharcodes(object, p, 1));
    const bitmap = api.FPDFTextObj_GetRenderedBitmap(live.handle, live.page, object, 1);
    let shape = "";
    if (bitmap) {
      const { width, height, rgba } = readBitmap(engine, bitmap);
      const ink = rgba.filter((_, i) => i % 4 === 3);
      if (ink.some((v) => v > 40)) shape = `${width} ${height} ${ink.join()}`;
      api.FPDFBitmap_Destroy(bitmap);
    }
    api.FPDFPageObj_Destroy(object);
    return shape;
  }

  /* ── 명령과 되돌리기 ── */

  /**
   * 명령은 하나씩 차례로 처리하고, 도중에 실패하면 처음 상태로 돌아간다.
   * merge가 바로 앞 명령과 같으면 실행 취소 한 번으로 묶는다
   */
  command(kind, run, merge) {
    if (this.depth) return run();
    const task = this.queue.then(async () => {
      this.requirePermission(kind);
      const before = this.state;
      this.depth++;
      try {
        const result = await run();
        if (this.state !== before) {
          if (!merge || merge !== this.lastMerge) this.past.push(before);
          this.future = [];
          this.lastMerge = merge;
        }
        return result;
      } catch (error) {
        this.state = before;
        throw error;
      } finally {
        this.depth--;
      }
    });
    this.queue = task.catch(() => {});
    return task;
  }

  requirePermission(kind) {
    if (this.permissions & PERMISSIONS[kind]) return;
    throw new PdfEditError(
      "restricted",
      "편집이 제한된 PDF입니다. 소유자 암호로 열면 편집할 수 있습니다",
    );
  }

  commit(index, draft) {
    const page = { ...this.pageState(index), edit: draft.done() };
    this.state = { ...this.state, pages: replaceAt(this.state.pages, index, [page]) };
  }

  setPages(pages) {
    if (!pages.length) throw new PdfEditError("page", "쪽이 하나는 남아 있어야 합니다");
    this.state = { ...this.state, pages };
  }

  undo() {
    return this.step(this.past, this.future);
  }

  redo() {
    return this.step(this.future, this.past);
  }

  step(from, to) {
    const task = this.queue.then(() => {
      if (!from.length) return false;
      this.lastMerge = null;
      to.push(this.state);
      this.state = from.pop();
      return true;
    });
    this.queue = task.catch(() => {});
    return task;
  }

  /** 상태마다 다른 숫자. 쪽을 다시 그려야 하는지, 바뀐 것이 있는지 알아보는 데 쓴다 */
  stamp(state = this.state) {
    return this.versionOf(state) + (state === this.savedState ? "s" : "");
  }

  versionOf(state) {
    if (!this.stamps.has(state)) this.stamps.set(state, ++this.stampSerial);
    return this.stamps.get(state);
  }

  /* ── 문서와 쪽 ── */

  info() {
    const allows = (kind) => (this.permissions & PERMISSIONS[kind]) !== 0;
    return {
      pages: this.state.pages.map((page) => this.pageSize(page)),
      canUndo: this.past.length > 0,
      canRedo: this.future.length > 0,
      changed: this.state !== this.savedState,
      encrypted: !!this.security,
      signatures: this.signatures,
      allows: {
        content: allows("content"),
        annotate: allows("annotate"),
        assemble: allows("assemble"),
      },
    };
  }

  pageSize(page) {
    const { src, index, rotate, uid } = page;
    const { engine } = this;
    const { handle } = this.sources[src].doc;
    const [width, height] = engine.struct(2, (p) =>
      engine.api.FPDF_GetPageSizeByIndexF(handle, index, p),
    );
    const turned = rotate % 180 !== 0;
    const stamp = this.stamp(page);
    return { id: uid, stamp, width: turned ? height : width, height: turned ? width : height };
  }

  /** region은 화면 좌표의 { x, y, width, height }. 없으면 쪽 전체를 그린다 */
  render(index, { scale = 1, region, annotations = true } = {}) {
    const state = this.pageState(index);
    const fields = annotations && this.formView(state.src) ? state : null;
    return this.draw(this.page(index).page, { scale, region, annotations, fields });
  }

  formView(src) {
    if (!this.formViews.has(src)) {
      this.formViews.set(src, FormView.of(this.engine, this.sources[src]));
    }
    return this.formViews.get(src);
  }

  /** fields는 입력 칸까지 그릴 쪽의 상태 */
  draw(page, { scale, region, annotations = true, fields = null }) {
    const { engine } = this;
    const { api } = engine;
    const pageWidth = api.FPDF_GetPageWidthF(page);
    const pageHeight = api.FPDF_GetPageHeightF(page);
    const area = region ?? { x: 0, y: 0, width: pageWidth, height: pageHeight };
    const width = Math.max(1, Math.round(area.width * scale));
    const height = Math.max(1, Math.round(area.height * scale));
    const bitmap = api.FPDFBitmap_CreateEx(width, height, BGRX, 0, 0);
    if (!bitmap) throw new PdfEditError("memory", "화면을 그릴 메모리가 부족합니다");
    api.FPDFBitmap_FillRect(bitmap, 0, 0, width, height, 0xffffffff);
    const flags = RENDER_RGBA | (annotations ? RENDER_ANNOTATIONS : 0);
    const place = [-area.x, -area.y, pageWidth, pageHeight].map((v) => Math.round(v * scale));
    api.FPDF_RenderPageBitmap(bitmap, page, ...place, 0, flags);
    if (fields) this.formView(fields.src).draw(bitmap, fields, place, flags);
    const stride = api.FPDFBitmap_GetStride(bitmap);
    const source = engine.bytes(api.FPDFBitmap_GetBuffer(bitmap), stride * height);
    const rgba = new Uint8ClampedArray(source);
    for (let i = 3; i < rgba.length; i += 4) rgba[i] = 255;
    api.FPDFBitmap_Destroy(bitmap);
    return { width, height, rgba };
  }
}
