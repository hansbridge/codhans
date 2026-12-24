import { convertPptxToSvg } from "pptx-glimpse";
import { safeSvg } from "./safe.js";

export async function slides(host, { bytes, signal, vertical }) {
  const result = await convertPptxToSvg(bytes, { textOutput: "text" });
  signal.throwIfAborted();
  const pages = result.slides.map((slide) => {
    const el = document.createElement("div");
    const root = el.attachShadow({ mode: "open" });
    const svg = safeSvg(slide.svg);
    // 동아시아 세로쓰기는 글자 자체를 옆으로 눕히지 않는다.
    for (const label of svg.querySelectorAll("text")) {
      const group = label.parentElement;
      const transform = group.getAttribute("transform") || "";
      if (!vertical?.has(label.textContent.trim()) || !transform.endsWith("rotate(90)")) continue;
      const x = parseFloat(label.getAttribute("y"));
      const offset = label.firstElementChild?.getAttribute("x") || 0;
      group.setAttribute("transform", transform.replace("rotate(90)", ""));
      label.setAttribute("writing-mode", "vertical-rl");
      label.style.textOrientation = "upright";
      label.setAttribute("x", -x);
      label.setAttribute("y", offset);
      for (const span of label.children) span.removeAttribute("x");
    }
    // 변환기가 글머리표에 크기와 색을 적지 않으면 뒤따르는 글의 것을 쓴다
    for (const mark of svg.querySelectorAll("tspan:not([font-size])")) {
      const next = mark.nextElementSibling;
      if (!next?.hasAttribute("font-size")) continue;
      mark.setAttribute("font-size", next.getAttribute("font-size"));
      const fill = !mark.hasAttribute("fill") && next.getAttribute("fill");
      if (fill) mark.setAttribute("fill", fill);
    }
    const width = svg.viewBox.baseVal.width || parseFloat(svg.getAttribute("width"));
    const height = svg.viewBox.baseVal.height || parseFloat(svg.getAttribute("height"));
    if (!width || !height) throw Error("슬라이드 크기 오류");
    svg.setAttribute("width", width);
    svg.setAttribute("height", height);
    svg.style.cssText =
      'display:block;user-select:text;cursor:text;font-family:"Noto Sans KR",sans-serif';
    root.append(svg);
    host.append(el);
    const text = [...svg.querySelectorAll("text")]
      .map((n) => n.textContent.replace(/(?!^)•/gu, "\n•"))
      .join("\n");
    return {
      el,
      width,
      height,
      root: svg,
      text,
      thumbnail: () => svg.cloneNode(true),
      image: async () => {
        const url = URL.createObjectURL(
          new Blob([new XMLSerializer().serializeToString(svg)], { type: "image/svg+xml" }),
        );
        try {
          const img = new Image();
          img.src = url;
          await img.decode();
          const canvas = document.createElement("canvas");
          canvas.width = width;
          canvas.height = height;
          const ctx = canvas.getContext("2d");
          ctx.fillStyle = "#fff";
          ctx.fillRect(0, 0, width, height);
          ctx.drawImage(img, 0, 0, width, height);
          return canvas;
        } finally {
          URL.revokeObjectURL(url);
        }
      },
    };
  });
  return { pages };
}
