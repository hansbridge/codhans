// 코단스 — 만든 사람 카드: 제목 표시줄 로고를 누르면 열린다 (2026-12-04)
import { getVersion } from "@tauri-apps/api/app";
import { openLink } from "./platform.js";
import { el } from "./ui.js";
import { APP_NAME, versionLabel } from "./app.js";

const SVG = "http://www.w3.org/2000/svg";

/** 한스브릿지 기호: 위아래 두 판과 그 사이 오렌지 조각. */
export function brandSymbol(className = "brand-sym") {
  const svg = document.createElementNS(SVG, "svg");
  svg.setAttribute("viewBox", "25 20 570 575");
  svg.setAttribute("aria-hidden", "true");
  svg.classList.add(className);
  svg.innerHTML =
    '<path class="lo" d="M35 355 420 228V458L35 585Z"/>' +
    '<path class="or" d="M215 382 420 314V420Z"/>' +
    '<path class="up" d="M215 152 585 30V260L215 382Z"/>';
  return svg;
}

function wordmark() {
  const mark = el("span.wordmark", { "aria-label": "HANSBRIDGE" });
  mark.innerHTML =
    'H<svg class="wa" viewBox="0 0 732 700"><path d="M0 700 316 0h100l316 700H618L366 142 114 700Z"/></svg>' +
    '<svg class="wn" viewBox="0 0 812 700"><path d="M105 0h100v700H105zM606 0h100v700H606zM105 0h114l160.7 231h-114z"/>' +
    '<path class="or" d="M265.7 231h114L706 700H592z"/></svg>SBRIDGE';
  return mark;
}

const link = (label, url) =>
  el("button.about-link", { type: "button", onclick: () => openLink(url) }, label);

export async function showAbout() {
  if (document.querySelector(".about")) return;
  const version = await getVersion().catch(() => "");

  const close = () => {
    backdrop.remove();
    document.removeEventListener("keydown", onKey, true);
  };
  const onKey = (event) => {
    if (event.key === "Escape") {
      event.stopPropagation();
      close();
    }
  };

  const card = el("section.about", { role: "dialog", "aria-label": "정보" }, [
    el("div.about-top", {}, [
      brandSymbol("about-sym"),
      el("div", {}, [
        el("h2", {}, APP_NAME),
        el("p.about-desc", {}, "마크다운·코드를 가볍게 열어 보고 고치는 편집기"),
        el("p.about-version", {}, version ? `버전 ${versionLabel(version)}` : ""),
      ]),
    ]),
    el("div.about-maker", {}, [
      el("span.about-label", {}, "개발자"),
      el("p.about-name", {}, ["최창용", el("span", {}, "한스브릿지 대표")]),
      wordmark(),
    ]),
    el("dl.about-facts", {}, [
      el("dt", {}, "사용 매뉴얼"),
      el(
        "dd",
        {},
        el(
          "button.about-link",
          {
            type: "button",
            onclick: () => {
              close();
              // 작업실 창도 이 파일(로고)을 쓰므로 편집기 전용 매뉴얼 코드는 누를 때만 싣는다
              import("./manual.js").then((manual) => manual.openManual());
            },
          },
          "새 탭으로 열기",
        ),
      ),
      el("dt", {}, "홈페이지"),
      el("dd", {}, link("hansbridge.co.kr", "https://hansbridge.co.kr")),
      el("dt", {}, "소스 코드"),
      el("dd", {}, link("github.com/hansbridge/codhans", "https://github.com/hansbridge/codhans")),
      el("dt", {}, "버그·제안"),
      el("dd", {}, link("깃허브 이슈", "https://github.com/hansbridge/codhans/issues")),
      el("dt", {}, "개인정보"),
      el("dd", {}, link("개인정보처리방침", "https://hansbridge.co.kr/privacy/codhans")),
      el("dt", {}, "라이선스"),
      el(
        "dd",
        {},
        link(
          "글꼴·오픈소스 고지",
          "https://github.com/hansbridge/codhans/blob/main/public/licenses.txt",
        ),
      ),
    ]),
    el("p.about-copy", {}, "ⓒ 2026 HANSBRIDGE · MIT 라이선스 · 무료"),
  ]);

  const backdrop = el("div.backdrop.about-backdrop", {}, [card]);
  backdrop.addEventListener("mousedown", (event) => {
    if (event.target === backdrop) close();
  });
  document.body.append(backdrop);
  document.addEventListener("keydown", onKey, true);
}
