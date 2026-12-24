// 코단스 — 인쇄 쪽 계산: 쪽 범위 읽기, 용지 앞뒤 나누기, 용지 위 자리 (2026-12-24)

/** 길이 단위는 1/100mm. 여백은 위·오른쪽·아래·왼쪽 */
export const A4 = { width: 21000, height: 29700, margins: [0, 0, 0, 0] };

/** 이보다 많은 용지는 보내기 전에 한 번 더 확인한다 */
export const MANY_SHEETS = 50;

/** 「1-3, 5」 → [0, 1, 2, 4]. 읽을 수 없거나 문서에 없는 쪽이 있으면 null */
export function parseRange(text, count) {
  const parts = text.split(/[,\s]+/).filter(Boolean);
  const pages = new Set();
  for (const part of parts) {
    const match = part.match(/^(\d+)(?:[-~–](\d+)?)?$/);
    if (!match) return null;
    const from = Number(match[1]);
    const open = /[-~–]$/.test(part);
    const to = open ? count : Number(match[2] || from);
    if (from < 1 || to < from || to > count) return null;
    for (let page = from; page <= to; page++) pages.add(page - 1);
  }
  return pages.size ? [...pages].sort((a, b) => a - b) : null;
}

/** [0, 1, 2, 4] → [[1, 3], [5, 5]]. 프린터에 보낼 쪽 범위 */
export function toRanges(pages) {
  const ranges = [];
  for (const page of pages) {
    const last = ranges.at(-1);
    if (last?.[1] === page) last[1] = page + 1;
    else ranges.push([page + 1, page + 1]);
  }
  return ranges;
}

/** 용지마다 담기는 쪽. 양면이면 두 쪽씩 */
export function toSheets(pages, duplex) {
  if (!duplex) return pages.map((page) => [page]);
  const sheets = [];
  for (let index = 0; index < pages.length; index += 2) sheets.push(pages.slice(index, index + 2));
  return sheets;
}

export const isWide = ({ width, height }) => width > height;

/** 양면 넘김 방향. 가로 쪽은 책처럼 넘어가게 용지의 짧은 쪽을 묶는다 */
export const sidesOf = (firstPage, duplex) =>
  !duplex ? "one" : isWide(firstPage) ? "short" : "long";

export const IPP_SIDES = {
  one: "one-sided",
  long: "two-sided-long-edge",
  short: "two-sided-short-edge",
};

/**
 * 쪽 하나를 용지의 인쇄 영역에 맞춘 자리(1/100mm). 용지와 방향이 다른 쪽은 오른쪽으로 90도 돌린다.
 * scale은 쪽 크기 단위당 1/100mm
 */
export function placePage(page, sheet) {
  const turned = isWide(page) !== isWide(sheet);
  const [width, height] = turned ? [page.height, page.width] : [page.width, page.height];
  const [top, right, bottom, left] = sheet.margins;
  const room = [sheet.width - left - right, sheet.height - top - bottom];
  const scale = Math.min(room[0] / width, room[1] / height);
  return {
    turned,
    scale,
    x: left + (room[0] - width * scale) / 2,
    y: top + (room[1] - height * scale) / 2,
  };
}

/** 미리보기는 글이 바로 서게 보인다. 돌려 넣는 쪽은 용지를 왼쪽으로 90도 돌려서 본다 */
export function uprightSheet(page, sheet) {
  if (isWide(page) === isWide(sheet)) return sheet;
  const [top, right, bottom, left] = sheet.margins;
  return { width: sheet.height, height: sheet.width, margins: [right, bottom, left, top] };
}

/** 뒷면을 거꾸로 받는 프린터(urf-supported의 DM 값)인가 */
export function backTurned(urf, sides) {
  return (urf.includes("DM3") && sides === "long") || (urf.includes("DM4") && sides === "short");
}

/**
 * 부 수를 프린터가 맡지 못할 때 쪽을 직접 되풀이한 순서. 양면이고 홀수 쪽이면 부 사이에 빈 뒷면(null)을 둔다
 */
export function repeatPages(pages, copies, duplex) {
  const set = duplex && pages.length % 2 ? [...pages, null] : pages;
  const all = Array.from({ length: copies }, () => set).flat();
  while (all.at(-1) === null) all.pop();
  return all;
}
