// 코단스 — PC에 설치된 글꼴 찾기: 문서 글꼴에 없는 글자를 같은 글꼴로 채우고, 글꼴 고르기 목록에 보인다. 휴대폰에는 앱에 든 글꼴만 쓴다 (2026-12-24)
import { invoke } from "@tauri-apps/api/core";
import { readBytes } from "../filebytes.js";
import { FontFile } from "../pdfedit/fontfile.js";
import { IS_ANDROID } from "../platform.js";

/** 어느 글꼴에도 없는 글자를 찾아볼 차례(기호·한자·일본어·이모지) */
const LAST_RESORT = [
  "Malgun Gothic",
  "Segoe UI",
  "Segoe UI Symbol",
  "Batang",
  "Gulim",
  "Microsoft YaHei",
  "Yu Gothic",
  "Cambria Math",
  "Segoe UI Historic",
];

const plain = (name) => name.toLowerCase().replace(/[\s\-_,]/g, "");
let listing = null;
const opened = new Map();

/** [{ path, index, names: [계열·전체·포스트스크립트 이름(한글·영문)], family, bold, italic }] */
const installed = () => (listing ||= invoke("installed_fonts").catch(() => []));

export async function installedFamilies() {
  if (IS_ANDROID) return [];
  const families = new Set((await installed()).map(({ family }) => family));
  return [...families].sort((a, b) => a.localeCompare(b, "ko"));
}

async function load(font) {
  const { path, index } = font;
  if (!opened.has(path)) opened.set(path, readBytes(path));
  return { name: font.family, bytes: await opened.get(path), index };
}

function nearest(fonts, { bold, italic }) {
  const off = (font) => (font.bold !== Boolean(bold)) * 2 + (font.italic !== Boolean(italic));
  return fonts.sort((a, b) => off(a) - off(b))[0];
}

/** 엔진이 부르는 함수. 요청에 맞는 글꼴이 없으면 null */
export async function findFont(request) {
  const fonts = await installed();
  if (request.text) {
    for (const name of LAST_RESORT) {
      const font = nearest(
        fonts.filter(({ names }) => names.includes(plain(name))),
        request,
      );
      if (!font) continue;
      const found = await load(font);
      const file = new FontFile(found.bytes, found.index);
      if ([...request.text].some((char) => file.draws(char))) return found;
    }
    return null;
  }
  for (const wanted of [request.name, request.family]) {
    if (!wanted) continue;
    const same = fonts.filter(({ names }) => names.includes(plain(wanted)));
    if (same.length) return load(nearest(same, request));
  }
  return null;
}
