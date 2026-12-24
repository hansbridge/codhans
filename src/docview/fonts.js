const files = import.meta.glob("../fonts/*.{ttf,otf}", {
  query: "?url",
  import: "default",
  eager: true,
});
const families = [
  [
    "Noto Sans KR|NotoSansKR|본고딕|함초롬돋움|돋움|굴림|Dotum|Gulim",
    "NotoSansKR-Regular.otf",
    "NotoSansKR-Bold.otf",
  ],
  ["맑은 고딕|Malgun Gothic", "NotoSansKR-Regular.otf", "NotoSansKR-Bold.otf"],
  [
    "Noto Serif KR|NotoSerifKR|본명조|함초롬바탕|바탕|Batang|바탕체|신명조|한양신명조|궁서",
    "NotoSerifKR-Regular.otf",
    "NotoSerifKR-Bold.otf",
  ],
  ["나눔고딕|NanumGothic|Nanum Gothic", "NanumGothic-Regular.ttf", "NanumGothicBold.ttf"],
  [
    "나눔명조|NanumMyeongjo|Nanum Myeongjo",
    "NanumMyeongjo-Regular.ttf",
    "NanumMyeongjo-Bold.ttf",
    "NanumMyeongjo-ExtraBold.ttf",
  ],
  ["나눔스퀘어|NanumSquare|Nanum Square", "NanumSquareR.ttf", "NanumSquareB.ttf"],
  ["Pretendard|프리텐다드", "Pretendard-Regular.otf", "Pretendard-Bold.otf"],
  ["KoPub바탕체|KoPub Batang|KoPubBatang|코펍바탕", "KoPubBatangMedium.ttf", "KoPubBatangBold.ttf"],
  ["KoPub돋움체|KoPub Dotum|KoPubDotum|코펍돋움", "KoPubDotumMedium.ttf", "KoPubDotumBold.ttf"],
  ["에스코어 드림|에스코어드림|S-Core Dream|SCDream", "SCDream4.otf", "SCDream6.otf"],
];
const variants = [
  ["NanumGothicBold|나눔고딕 Bold", "NanumGothicBold.ttf"],
  ["NanumMyeongjoBold|나눔명조 Bold", "NanumMyeongjo-Bold.ttf"],
  ["NanumMyeongjoExtraBold|나눔명조 ExtraBold", "NanumMyeongjo-ExtraBold.ttf"],
  ["NanumSquareB|나눔스퀘어 Bold", "NanumSquareB.ttf"],
  ["KoPub바탕체 Medium|KoPub Batang Medium|KoPubBatangMedium", "KoPubBatangMedium.ttf"],
  ["KoPub바탕체 Bold|KoPub Batang Bold|KoPubBatangBold", "KoPubBatangBold.ttf"],
  ["KoPub돋움체 Medium|KoPub Dotum Medium|KoPubDotumMedium", "KoPubDotumMedium.ttf"],
  ["KoPub돋움체 Bold|KoPub Dotum Bold|KoPubDotumBold", "KoPubDotumBold.ttf"],
  ["에스코어 드림 4 Regular|S-Core Dream 4 Regular|SCDream4", "SCDream4.otf"],
  ["에스코어 드림 6 Bold|S-Core Dream 6 Bold|SCDream6", "SCDream6.otf"],
  ["Pretendard Bold|프리텐다드 Bold", "Pretendard-Bold.otf"],
];
/** 등록한 글꼴 → 파일 내용을 주는 함수. 인쇄용 문서에 같은 글꼴을 넣을 때 쓴다 */
const contents = new Map();
let registered = false;
let nanum;

// 나눔고딕 굵게의 빈 TSI3 편집용 항목은 Chromium에서 거부된다.
// 글꼴 본문과 오프셋은 유지하고 메모리 사본의 목차에서만 제외한다.
async function nanumBold() {
  const response = await fetch(files["../fonts/NanumGothicBold.ttf"]);
  const buffer = await response.arrayBuffer();
  const bytes = new Uint8Array(buffer);
  const view = new DataView(buffer);
  const count = view.getUint16(4);
  for (let i = 0; i < count; i++) {
    const pos = 12 + i * 16;
    if (view.getUint32(pos) !== 0x54534933 || view.getUint32(pos + 12)) continue;
    const end = 12 + count * 16;
    bytes.copyWithin(pos, pos + 16, end);
    bytes.fill(0, end - 16, end);
    view.setUint16(4, count - 1);
    view.setUint16(10, view.getUint16(10) - 16);
    break;
  }
  const url = URL.createObjectURL(new Blob([buffer], { type: "font/ttf" }));
  try {
    const names = ["나눔고딕", "NanumGothic", "Nanum Gothic", "NanumGothicBold", "나눔고딕 Bold"];
    await Promise.all(
      names.map(async (name, i) => {
        const face = new FontFace(name, 'url("' + url + '")', { weight: i < 3 ? "700" : "400" });
        document.fonts.add(await face.load());
        contents.set(face, { file: "NanumGothicBold.ttf", read: async () => buffer });
      }),
    );
  } finally {
    URL.revokeObjectURL(url);
  }
}

export function prepareFonts(names) {
  if (/나눔고딕|Nanum\s*Gothic/i.test(names)) return (nanum ??= nanumBold());
}

// URL 방식으로 등록하면 브라우저가 실제 표시하는 글꼴과 굵기만 읽는다.
export function registerFonts() {
  if (registered) return;
  registered = true;
  for (const [names, ...styles] of [...families, ...variants]) {
    for (const name of names.split("|")) {
      styles.forEach((file, i) => {
        if (file === "NanumGothicBold.ttf") return;
        const weight = ["400", "700", "800"][i];
        const malgun = names.startsWith("맑은");

        const url = files["../fonts/" + file];
        const src = 'url("' + url + '")';
        const face = new FontFace(name, src, {
          weight,
          display: "swap",
          sizeAdjust: malgun ? "108.7%" : "100%",
        });
        contents.set(face, { file, read: async () => (await fetch(url)).arrayBuffer() });
        if (malgun) {
          const local = new FontFace(
            name,
            'local("' + (i ? "Malgun Gothic Bold" : "Malgun Gothic") + '")',
            { weight },
          );
          document.fonts.add(local);
          local.load().catch(() => {
            document.fonts.delete(local);
            document.fonts.add(face);
          });
        } else document.fonts.add(face);
      });
    }
  }
}

/** 화면에 실제로 쓰인 앱 글꼴 가운데 text에 이름이 나오는 것. 같은 파일은 한 번만 준다 */
export async function usedFonts(text) {
  const files = new Map();
  for (const face of document.fonts) {
    const source = contents.get(face);
    const family = face.family.replace(/^"|"$/g, "");
    if (!source || face.status !== "loaded" || !text.includes(family)) continue;
    const { file, read } = source;
    if (!files.has(file)) files.set(file, { bytes: new Uint8Array(await read()), faces: [] });
    const { weight, sizeAdjust } = face;
    files.get(file).faces.push({ family, weight, sizeAdjust });
  }
  return [...files.values()];
}
