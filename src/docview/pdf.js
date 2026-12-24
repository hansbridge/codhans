import { openPdfTask, pdfjs } from "../pdfengine.js";

// 원본 PDF의 주석과 링크는 실행하지 않고 쪽 이미지와 선택용 본문만 그린다.
export async function pdf(host, { bytes, signal, notice }) {
  const task = openPdfTask({ data: new Uint8Array(bytes).slice(), isEvalSupported: false });
  const pages = [];
  const visible = new Map();
  const observer = new IntersectionObserver(
    (entries) => {
      for (const entry of entries) {
        const page = visible.get(entry.target);
        if (entry.isIntersecting) page.draw();
        else page.drop();
      }
    },
    { rootMargin: "700px" },
  );
  function close() {
    observer.disconnect();
    for (const page of pages) page.drop();
    task.destroy();
  }
  signal.addEventListener("abort", close, { once: true });
  try {
    const doc = await task.promise;
    for (let i = 1; i <= doc.numPages; i++) {
      signal.throwIfAborted();
      const source = await doc.getPage(i);
      const viewport = source.getViewport({ scale: 4 / 3 });
      const { width, height } = viewport;
      const el = document.createElement("div");
      const root = document.createElement("div");
      root.className = "textLayer";
      root.style.setProperty("--total-scale-factor", viewport.scale);
      el.className = "dv-pdf";
      el.append(root);
      host.append(el);
      const content = await source.getTextContent();
      const text = content.items.map((item) => item.str + (item.hasEOL ? "\n" : "")).join("");
      const layer = new pdfjs.TextLayer({ container: root, viewport, textContentSource: content });
      await layer.render();
      let job, canvas;
      async function raster(scale) {
        const view = source.getViewport({ scale });
        const bitmap = document.createElement("canvas");
        bitmap.width = Math.ceil(view.width);
        bitmap.height = Math.ceil(view.height);
        const render = source.render({
          canvas: bitmap,
          viewport: view,
          annotationMode: pdfjs.AnnotationMode.DISABLE,
        });
        if (scale === 2) job = render;
        await render.promise;
        return bitmap;
      }
      const page = {
        el,
        width,
        height,
        root,
        text,
        image: () => raster(4 / 3),
        thumbnail: () => raster(((164 / width) * 4) / 3),
        async draw() {
          if (job || signal.aborted) return;
          try {
            const result = await raster(2);
            if (!job || signal.aborted) return;
            canvas = result;
            el.prepend(canvas);
          } catch (error) {
            if (!signal.aborted && error.name !== "RenderingCancelledException")
              notice("쪽 표시 실패 · 다시 열기 필요");
          }
        },
        drop() {
          job?.cancel();
          job = null;
          canvas?.remove();
          if (canvas) canvas.width = 0;
          canvas = null;
        },
      };
      pages.push(page);
      visible.set(el, page);
      observer.observe(el);
    }
    const outline = [];
    async function add(items) {
      for (const node of items || []) {
        try {
          const dest =
            typeof node.dest === "string" ? await doc.getDestination(node.dest) : node.dest;
          if (dest)
            outline.push({
              title: node.title,
              page: typeof dest[0] === "number" ? dest[0] : await doc.getPageIndex(dest[0]),
            });
        } catch {}
        await add(node.items);
      }
    }
    await add(await doc.getOutline());
    return { pages, outline };
  } catch (error) {
    signal.removeEventListener("abort", close);
    close();
    throw error;
  }
}
