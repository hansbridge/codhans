import DOMPurify from "dompurify";
import { unzipSync, zipSync, strToU8 } from "fflate";

// SVG의 내부 도형 참조와 내장 비트맵만 유지한다.
export function safeSvg(source) {
  const xml = new DOMParser().parseFromString(source, "image/svg+xml");
  if (xml.documentElement.localName !== "svg") throw Error("SVG 문서 오류");
  for (const a of xml.querySelectorAll("a")) a.replaceWith(...a.childNodes);
  const fragment = DOMPurify.sanitize(xml.documentElement, {
    USE_PROFILES: { svg: true, svgFilters: true },
    RETURN_DOM_FRAGMENT: true,
    FORBID_TAGS: [
      "style",
      "script",
      "foreignObject",
      "animate",
      "animateMotion",
      "animateTransform",
      "set",
      "discard",
      "a",
      "cursor",
    ],
    FORBID_ATTR: ["xml:base", "src", "srcset", "target"],
  });
  const svg = fragment.querySelector("svg");
  if (!svg) throw new Error("SVG 읽기 실패");
  for (const el of [svg, ...svg.querySelectorAll("*")]) {
    for (const a of [...el.attributes]) {
      const v = a.value.trim();
      if (a.localName === "href") {
        if (
          !/^#[\w.:-]+$/.test(v) &&
          !(
            el.localName === "image" &&
            /^data:image\/(png|gif|jpe?g|webp|bmp);base64,[\s\w+/=]+$/i.test(v)
          )
        )
          el.removeAttributeNode(a);
      } else if (
        /url\s*\(|\\|\/\*|@import|image-set|https?:|javascript:/i.test(
          v.replace(/url\(\s*['"]?#[\w.:-]+['"]?\s*\)/gi, ""),
        ) &&
        !a.name.startsWith("xmlns")
      ) {
        el.removeAttributeNode(a);
      }
    }
  }
  return svg;
}

export function checkBytes(bytes, type) {
  if (!bytes.length) throw Error("빈 파일");
  if (type === "hwp") return;
  if (bytes[0] === 0xd0 && bytes[1] === 0xcf) {
    const stream = new TextDecoder("utf-16le").decode(bytes);
    if (/EncryptedPackage|EncryptionInfo/.test(stream)) throw Error("password");
  }
  if (bytes[0] === 80 && bytes[1] === 75 && bytes[6] & 1) throw Error("password");
}

// 원본 경로를 다시 여는 오피스 변환도 외부 연결이 있는 파일에는 요청하지 않는다.
export function inspectOffice(bytes, type, printLayout = false) {
  const vertical = new Set();
  const sheet = type === "xlsx";
  const parts = unzipSync(bytes, {
    filter: ({ name }) =>
      !sheet ||
      printLayout ||
      /\.rels$|vbaProject|externalLinks|connections\.xml|activeX/i.test(name),
  });
  let unsafe = false,
    nanum = false;
  for (const [name, part] of Object.entries(parts)) {
    if (/(vbaProject|activeX|externalLinks|connections\.xml|oleObject|\.html?$)/i.test(name)) {
      delete parts[name];
      unsafe = true;
      continue;
    }
    if (!/\.(xml|rels)$/i.test(name)) continue;
    const xml = new TextDecoder(part[0] === 255 ? "utf-16le" : "utf-8").decode(part);
    if (/나눔고딕|Nanum\s*Gothic/i.test(xml)) nanum = true;
    if (/<!DOCTYPE|<!ENTITY/i.test(xml)) throw Error("문서 선언 오류");
    if (!name.endsWith(".rels")) {
      if (type === "pptx" && /\bvert\s*=\s*['"]eaVert/.test(xml)) {
        const doc = new DOMParser().parseFromString(xml, "application/xml");
        for (const body of doc.querySelectorAll('[vert="eaVert"]')) {
          for (const p of body.parentElement.querySelectorAll("p"))
            vertical.add(p.textContent.trim());
        }
      }
      if (
        /WEBSERVICE\s*\(|\bIMAGE\s*\(|DDE\s*\(|INCLUDEPICTURE|INCLUDETEXT|DDEAUTO|<\w+:altChunk\b|(?:[a-z]+:)?(?:src|href)=["'](?:https?:|file:|\\\\|\/\/)/i.test(
          xml,
        )
      )
        unsafe = true;
      continue;
    }
    const doc = new DOMParser().parseFromString(xml, "application/xml");
    if (doc.querySelector("parsererror")) throw Error("문서 관계 오류");
    let changed = false;
    for (const node of [...doc.documentElement.children]) {
      const target = node.getAttribute("Target")?.trim() || "";
      if (
        /^external$/i.test(node.getAttribute("TargetMode")) ||
        /[:\\]|^\/\//.test(target) ||
        /vbaProject|activeX|oleObject|aFChunk/i.test(node.getAttribute("Type"))
      ) {
        node.remove();
        changed = unsafe = true;
      }
    }
    if (changed) parts[name] = strToU8(new XMLSerializer().serializeToString(doc));
  }
  return {
    unsafe,
    vertical,
    nanum,
    bytes: unsafe && !sheet ? zipSync(parts, { level: 0 }) : bytes,
  };
}
