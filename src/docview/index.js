import "./view.css";
import { touchSelection } from "./touch.js";
import { dragPan } from "../dragpan.js";
import { el, iconButton } from "../ui.js";
import { makeZoomButton, openZoomPanel, stepZoom, tellZoom, wheelZoom } from "../zoom.js";
import { IS_ANDROID } from "../platform.js";
import { prepareFonts, registerFonts } from "./fonts.js";
import { checkBytes, inspectOffice } from "./safe.js";
import { pageView } from "./pages.js";

const apps = { docx: "워드", xlsx: "엑셀", pptx: "파워포인트", hwp: "한글", hwpx: "한글" };
const viewers = new WeakMap();
const button = (label, onclick) => el("button", { type: "button", onclick, title: label }, label);
const data = (value) => (value instanceof Uint8Array ? value : new Uint8Array(value));

// 파일 갱신과 표/인쇄 모양 전환을 거쳐도 탭의 조작 객체와 닫기 함수는 유지한다.
export async function openDocView(host, options) {
  viewers.get(host)?.close();
  let current;
  const controls = {};
  // 문서를 다시 읽어도 바깥(상태 표시줄)은 같은 묶음을 계속 쓴다
  const zoomer = {
    get min() {
      return current.zoomer.min;
    },
    get max() {
      return current.zoomer.max;
    },
    get value() {
      return current.zoomer.value;
    },
    get fits() {
      return current.zoomer.fits;
    },
    set: (value, at) => current.zoomer.set(value, at),
  };
  const session = {
    controls,
    zoomer: null,
    close() {
      if (viewers.get(host) !== session) return;
      viewers.delete(host);
      current?.close();
    },
    reload: (next) => current?.reload(next),
  };
  viewers.set(host, session);
  async function render(input) {
    if (viewers.get(host) !== session) return;
    current?.close();
    const handle = await mount(host, input, (value) => (current = value), render);
    if (current === handle) {
      Object.assign(controls, handle.controls);
      session.error = handle.error;
      session.zoomer = handle.zoomer ? zoomer : null;
    }
    return session;
  }
  await render(options);
  return session;
}

async function mount(host, options, register, render) {
  const {
    name,
    place = 1,
    onPlace,
    openOutside,
    print,
    slideShow,
    fullscreen,
    officePdf,
    mobile = IS_ANDROID,
  } = options;
  const type = name.split(".").at(-1).toLowerCase();
  const slide = type === "pptx";
  const legacy = ["doc", "xls", "ppt"].includes(type);
  const controller = new AbortController();
  const { signal } = controller;
  const shell = el("div.dv-view", { tabIndex: 0 });
  const status = el("div.dv-status", { role: "status" }, "문서를 여는 중…");
  const toast = el("div.dv-toast", { role: "status", hidden: true });
  const book = el("div.dv-book");
  const stage = el("div.dv-stage", { tabIndex: 0 }, [book]);
  const side = el("nav.dv-list", { hidden: true });
  const main = el("div.dv-main", {}, [side, stage]);
  const file = el("span.dv-name", { title: name }, name);
  const bar = el("div.dv-toolbar", {}, [file, el("span.dv-read", {}, "읽기 전용")]);
  shell.append(bar, main, status, toast);
  host.replaceChildren(shell);
  let view,
    scale = 1,
    page = place,
    timer,
    sheet = false,
    unsafe = false;
  const instance = {
    close,
    controls: {
      view: null,
      find: toggleFind,
      jump,
      selectAll: () => view?.selectAll(),
      copy: copySelection,
    },
    reload: (next) =>
      signal.aborted ? null : render({ ...options, pdfBytes: null, place: page, ...next }),
  };
  register(instance);
  function close() {
    controller.abort();
    clearTimeout(timer);
    shell.remove();
  }
  options.signal?.addEventListener("abort", close, { once: true, signal });
  if (options.signal?.aborted) {
    close();
    return instance;
  }
  function notice(message) {
    toast.textContent = message;
    toast.hidden = false;
    clearTimeout(timer);
    timer = setTimeout(() => (toast.hidden = true), 3500);
  }
  function action(fn) {
    return async () => {
      try {
        await fn();
      } catch {
        notice("실행 실패 · 연결된 프로그램과 파일 위치 확인 필요");
      }
    };
  }
  const outside =
    openOutside &&
    button(
      legacy || mobile || options.remote
        ? "다른 앱으로 열기"
        : (apps[type] || "다른 앱") + "에서 편집",
      action(openOutside),
    );
  function fail(error) {
    const locked = /password|암호|비밀번호|encrypted/i.test(String(error));
    const message = legacy
      ? "구형 문서 형식 · 이 PC의 오피스로 변환 실패. 다른 앱에서 열거나 " +
        type +
        "x 형식으로 저장 후 다시 열기"
      : locked
        ? "암호 문서 · 원본 프로그램에서 암호 해제 후 다시 열기"
        : "문서 열기 실패 · 파일 형식과 다운로드 상태 확인 후 다시 열기";
    const buttons = [];
    if (outside) buttons.push(outside);
    if (!legacy)
      buttons.push(
        button(
          "다시 열기",
          action(async () => instance.reload(await options.retry?.())),
        ),
      );
    status.replaceChildren(el("p", {}, message), ...buttons);
    status.hidden = false;
    main.hidden = true;
    instance.error = error;
    shell.dataset.state = legacy ? "legacy" : locked ? "password" : "error";
  }
  async function copy(text) {
    if (!text) return notice("선택한 내용 없음");
    try {
      await (options.writeText ? options.writeText(text) : navigator.clipboard.writeText(text));
      notice("복사 완료");
    } catch {
      notice("복사 실패 · 클립보드 권한 확인 필요");
    }
  }
  function copySelection() {
    if (sheet) return view.copy();
    return copy(view?.selected());
  }
  async function copyImage() {
    try {
      const png = view
        .image()
        .then(
          (canvas) =>
            new Promise((resolve, reject) =>
              canvas.toBlob((blob) => (blob ? resolve(blob) : reject()), "image/png"),
            ),
        );
      if (options.writeImage) await options.writeImage(await png);
      else await navigator.clipboard.write([new ClipboardItem({ "image/png": png })]);
      notice("슬라이드 이미지 복사 완료");
    } catch {
      notice("이미지 복사 실패 · 클립보드 권한 확인 필요");
    }
  }
  const position = el("input.dv-number", {
    type: "text",
    inputMode: "numeric",
    title: "쪽 이동",
    "aria-label": "쪽 이동",
    onfocus: () => position.select(),
    onblur: () => (position.value = page),
  });
  const total = el("span");
  const prev = iconButton("chevronLeft", "이전 쪽", () => jump(page - 1));
  const next = iconButton("chevronRight", "다음 쪽", () => jump(page + 1));
  const mode = button("연속 보기", () => view.mode());
  function show(n, count, single) {
    position.value = page = n;
    total.textContent = "/ " + count;
    prev.disabled = n === 1;
    next.disabled = n === count;
    mode.textContent = mode.title = single ? "연속 보기" : "한 쪽씩 보기";
  }
  function jump(n) {
    if (sheet) return stage.querySelector(".dv-address")?.focus();
    if (n == null) position.focus();
    else view?.jump(n);
  }
  position.onkeydown = (e) => {
    if (e.key === "Enter") {
      jump(position.value);
      stage.focus();
    }
    if (e.key === "Escape") position.blur();
  };
  const zoomer = {
    min: 0.1,
    get max() {
      return sheet ? 4 : 8;
    },
    get value() {
      return scale;
    },
    set(value, at) {
      const box = stage.getBoundingClientRect();
      if (at) zoom(value, at.clientX - box.left, at.clientY - box.top);
      else zoom(value);
    },
    get fits() {
      return sheet ? [] : [{ label: "화면에 맞춤", run: () => zoom() }];
    },
  };
  const percent = makeZoomButton(() => zoomer);
  let pan = null;
  function updateZoom(value) {
    scale = value;
    percent.update();
    if (pan) requestAnimationFrame(pan.update);
    tellZoom();
  }
  function zoom(value, x, y) {
    if (sheet) {
      updateZoom(Math.max(zoomer.min, Math.min(zoomer.max, value || 1)));
      view.zoom(scale, x, y);
    } else view.zoom(value, x, y);
  }
  const query = el("input", {
    type: "search",
    placeholder: "찾을 내용",
    "aria-label": "문서 안 찾기",
    oninput: () => search(),
  });
  const count = el("span", { role: "status" });
  let searchId = 0;
  const findBar = el("div.dv-search", { hidden: true }, [
    query,
    count,
    iconButton("chevronUp", "이전 결과", () => search(-1)),
    iconButton("chevronDown", "다음 결과", () => search(1)),
    iconButton("close", "찾기 닫기", toggleFind),
  ]);
  async function search(step = 0) {
    const id = ++searchId;
    const term = findBar.hidden ? "" : query.value;
    let hit;
    try {
      hit = sheet ? await view.findAll(term, step) : view?.find(term, step);
    } catch {
      if (!signal.aborted) notice("찾기 실패 · 시트 읽기 오류");
      return;
    }
    if (id !== searchId || signal.aborted) return;
    count.textContent =
      query.value && hit ? (hit.total ? hit.index + " / " + hit.total : "결과 없음") : "";
  }
  function toggleFind() {
    findBar.hidden = !findBar.hidden;
    if (!findBar.hidden) {
      query.focus();
      query.select();
    } else stage.focus();
    search();
  }
  query.onkeydown = (e) => {
    if (e.key === "Enter" && !e.isComposing) search(e.shiftKey ? -1 : 1);
    if (e.key === "Escape") toggleFind();
  };
  const more = el("div.dv-menu", { hidden: true });
  function menu(label, fn) {
    more.append(
      button(label, () => {
        more.hidden = true;
        fn();
      }),
    );
  }
  function toolbar() {
    if (view.hasList) {
      const outline = iconButton("outline", slide ? "슬라이드 목록" : "목차", () => {
        side.hidden = !side.hidden;
        outline.classList.toggle("on", !side.hidden);
        document.dispatchEvent(new CustomEvent("outline-changed"));
      });
      outline.dataset.outline = "";
      outline.classList.toggle("on", !side.hidden);
      bar.append(outline);
      document.dispatchEvent(new CustomEvent("outline-changed"));
    }
    if (!sheet) bar.append(prev, position, total, next);
    // 표는 끌어서 칸을 고르므로 가운데 단추와 스페이스로만 옮긴다
    pan = dragPan(sheet ? stage.querySelector(".dv-grid") : stage, {
      leftButton: !sheet,
    });
    signal.addEventListener("abort", pan.close, { once: true });
    const tools = el("div.dv-wide", {}, [percent.button, sheet ? null : pan.makeButton()]);
    bar.append(tools, iconButton("search", "문서 안 찾기", toggleFind));
    if (slide) {
      tools.append(mode);
      menu("보기 방식 전환", () => view.mode());
      menu("이미지로 복사", copyImage);
    }
    if (outside && !mobile) tools.append(outside);
    if (openOutside) menu("다른 앱으로 열기", action(openOutside));
    if (slide && slideShow && !mobile) {
      tools.append(button("슬라이드 쇼", action(slideShow)));
      menu("슬라이드 쇼", action(slideShow));
    }
    menu("모두 선택", () => view.selectAll());
    menu("복사", copySelection);
    const moreButton = iconButton("more", "더 보기", () => (more.hidden = !more.hidden));
    menu("배율", () => openZoomPanel(moreButton, zoomer));
    bar.append(moreButton);
    if (print) bar.append(iconButton("printer", "인쇄", action(print)));
    if (fullscreen !== false)
      bar.append(
        iconButton(
          "fullscreen",
          "전체보기",
          action(
            fullscreen ||
              (() =>
                document.fullscreenElement ? document.exitFullscreen() : shell.requestFullscreen()),
          ),
        ),
      );
    shell.insertBefore(findBar, main);
    shell.append(more);
    shell.addEventListener("pointerdown", (e) => {
      if (!more.contains(e.target) && !e.target.closest('[title="더 보기"]')) more.hidden = true;
    });
  }
  function keys(e) {
    if (!view || e.target.closest("input,textarea,select") || e.isComposing) return;
    const key = e.key.toLowerCase();
    const ctrl = e.ctrlKey || e.metaKey;
    if (ctrl && key === "f" && !e.shiftKey) toggleFind();
    else if (ctrl && key === "a") view.selectAll();
    else if (ctrl && key === "c") copySelection();
    else if (ctrl && ["+", "=", "-", "0"].includes(key))
      key === "0" ? zoom(1) : stepZoom(zoomer, key === "-" ? -1 : 1);
    else if (key === "escape" && !more.hidden) more.hidden = true;
    else if (key === "escape" && !findBar.hidden) toggleFind();
    else if (!sheet && (key === "pagedown" || (slide && ["arrowdown", "arrowright"].includes(key))))
      jump(page + 1);
    else if (!sheet && (key === "pageup" || (slide && ["arrowup", "arrowleft"].includes(key))))
      jump(page - 1);
    else return;
    e.preventDefault();
    e.stopPropagation();
  }
  function gestures() {
    if (!sheet) touchSelection(stage, view.pages, copySelection, signal);
    shell.addEventListener("keydown", keys);
    document.addEventListener(
      "copy",
      (e) => {
        if (sheet || !e.clipboardData || document.activeElement?.matches("input,textarea")) return;
        const text = view.selected();
        if (text) {
          e.clipboardData.setData("text/plain", text);
          e.preventDefault();
        }
      },
      { signal },
    );
    let pinch;
    const distance = ([a, b]) => Math.hypot(b.clientX - a.clientX, b.clientY - a.clientY);
    stage.addEventListener(
      "touchstart",
      (e) => {
        if (e.touches.length === 2) pinch = scale / distance(e.touches);
      },
      { passive: true },
    );
    stage.addEventListener(
      "touchmove",
      (e) => {
        if (!pinch || e.touches.length !== 2) return;
        e.preventDefault();
        const [a, b] = e.touches;
        const r = stage.getBoundingClientRect();
        zoom(
          distance(e.touches) * pinch,
          (a.clientX + b.clientX) / 2 - r.left,
          (a.clientY + b.clientY) / 2 - r.top,
        );
      },
      { passive: false },
    );
    stage.addEventListener("touchend", () => (pinch = null));
    stage.addEventListener(
      "wheel",
      (e) => {
        if (!e.ctrlKey) return;
        e.preventDefault();
        wheelZoom(zoomer, e.deltaY, e);
      },
      { passive: false },
    );
  }
  async function load() {
    // 구형 문서(doc·xls·ppt)는 이 PC의 오피스로 바꿔야만 볼 수 있다
    const byOffice = legacy && !mobile && officePdf;
    if (!byOffice && !Object.hasOwn(apps, type)) throw Error("형식 미지원");
    registerFonts();
    const input = typeof options.bytes === "function" ? await options.bytes(signal) : options.bytes;
    signal.throwIfAborted();
    let bytes = data(input),
      vertical;
    if (!legacy) checkBytes(bytes, type);
    if (type.endsWith("x") && type !== "hwpx") {
      const checked = inspectOffice(bytes, type, options.printLayout);
      vertical = checked.vertical;
      if (checked.nanum)
        await prepareFonts("나눔고딕").catch(() => notice("나눔고딕 굵게 대체 표시"));
      unsafe = checked.unsafe;
      bytes = checked.bytes;
    }
    if (unsafe) notice("외부 연결 차단 · 문서 직접 보기");
    const opts = { bytes, vertical, signal, notice, password: options.password };
    let result;
    const layout = type === "xlsx" && options.printLayout;
    const convert =
      !mobile && !unsafe && (layout || slide || type === "docx" || byOffice) && officePdf;
    if (options.pdfBytes || convert) {
      status.textContent = "인쇄 모양으로 변환 중…";
      try {
        const pdfBytes = data(options.pdfBytes || (await convert({ name, bytes, signal })));
        signal.throwIfAborted();
        const { pdf } = await import("./pdf.js");
        signal.throwIfAborted();
        result = await pdf(book, { ...opts, bytes: pdfBytes });
        shell.dataset.renderer = "pdf";
      } catch (error) {
        signal.throwIfAborted();
        if (legacy || /password/i.test(String(error))) throw error;
        book.replaceChildren();
        // 오피스가 없는 PC에서는 늘 이렇게 보므로 알릴 일이 아니다
        if (error !== "missing") notice("변환 실패 · 문서 직접 보기");
      }
    }
    if (!result) {
      shell.dataset.renderer = type;
      if (type === "xlsx") {
        sheet = true;
        stage.classList.add("dv-table");
        const printLayout =
          !mobile && !unsafe && officePdf ? () => instance.reload({ printLayout: true }) : null;
        const { openSheet } = await import("./sheet.js");
        signal.throwIfAborted();
        view = await openSheet(stage, {
          ...opts,
          copy,
          printLayout,
          writeImage: options.writeImage,
          place: options.place,
          onPlace: (n) => {
            page = n;
            onPlace?.(n);
          },
        });
        return;
      }
      if (type === "docx") {
        book.attachShadow({ mode: "open" });
        result = await (await import("./word.js")).word(book, opts);
      } else if (slide) result = await (await import("./slides.js")).slides(book, opts);
      else result = await (await import("./hangul.js")).hangul(book, opts);
    }
    signal.throwIfAborted();
    view = pageView(
      {
        book,
        stage,
        side,
        signal,
        onPlace,
        place,
        slide,
        mobile: mobile && host.clientWidth < 840,
        show,
        updateZoom,
      },
      result,
    );
    if (type === "xlsx")
      bar.append(button("표 보기", () => instance.reload({ printLayout: false })));
  }
  try {
    await load();
    signal.throwIfAborted();
    toolbar();
    gestures();
    options.watch?.((next) => instance.reload(next), signal);
    status.hidden = true;
    shell.dataset.state = "ready";
    instance.controls.view = view;
    instance.zoomer = zoomer;
  } catch (error) {
    if (!signal.aborted) fail(error);
  }
  return instance;
}
