// 코단스 — 즐겨찾기: 자주 여는 폴더와 파일. 탐색기·탭·파일 열기 검색창이 함께 쓴다 (2026-12-05)
import { settings, setSetting } from "./store.js";

const same = (a, b) => a.toLowerCase() === b.toLowerCase();

export const isFavorite = (path) => settings.favorites.some((item) => same(item, path));

function save(list) {
  setSetting("favorites", list);
  document.dispatchEvent(new CustomEvent("favorites-changed"));
}

export function toggleFavorite(path) {
  save(
    isFavorite(path)
      ? settings.favorites.filter((item) => !same(item, path))
      : [...settings.favorites, path],
  );
}

/** 끌어다 놓아 순서를 바꾼다. target 앞에 놓는다(없으면 맨 끝). */
export function moveFavorite(path, target) {
  const rest = settings.favorites.filter((item) => !same(item, path));
  const index = target ? rest.findIndex((item) => same(item, target)) : -1;
  rest.splice(index < 0 ? rest.length : index, 0, path);
  save(rest);
}

/** 이름이 바뀐 폴더·파일을 따라간다 */
export function renameFavorite(from, to) {
  if (isFavorite(from)) save(settings.favorites.map((item) => (same(item, from) ? to : item)));
}
