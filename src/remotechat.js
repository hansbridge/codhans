// 코단스 — 휴대폰·다른 PC의 원격 화면에 보낼 대화 내용 추리기: 한 번에 보낼 수 있는 양에 맞추고, 진행 안내와 최종 답변을 표시한다 (2026-12-30)
import { entriesOf } from "./chatlog.js";
import { splitQuotes } from "./chatquote.js";

const ITEMS = 80;
const ITEM_TEXT = 20_000;
/** 한 번에 실을 글자 수. 넘으면 중계 서버가 받지 않아 대화가 통째로 비어 보인다 */
const TOTAL_TEXT = 90_000;

const ids = new WeakMap();
let lastId = 0;

/** 기기가 같은 메시지를 알아보고, 잘린 글의 전체를 다시 청할 때 쓰는 번호 */
function idOf(item) {
  if (!ids.has(item)) ids.set(item, ++lastId);
  return ids.get(item);
}

const cut = (text, limit) =>
  text.length > limit ? { text: `${text.slice(0, limit)}…`, cut: true } : { text };

export function itemsForRemote(open) {
  const marks = new Map(
    entriesOf(open)
      .filter(({ kind }) => kind === "agent")
      .map(({ item, comment, last }) => [item, { comment, last }]),
  );
  let room = TOTAL_TEXT;
  const items = [];
  for (const item of open.items.slice(-ITEMS).reverse()) {
    const { role, by, time, old, streaming, failed, files, images } = item;
    const { text, quotes } = splitQuotes(item.text || "");
    const part = cut(text, Math.min(ITEM_TEXT, room));
    room -= part.text.length;
    items.push({
      id: idOf(item),
      role,
      ...part,
      ...marks.get(item),
      ...{ by, time, old, streaming, failed },
      files: files?.length ? files.map(() => "") : undefined,
      pictures: images?.length || undefined,
      quotes: quotes.length || undefined,
    });
    if (room <= 0) break;
  }
  return items.reverse();
}

export const queueForRemote = (open) =>
  open.queue.map(({ id, text, by }) => ({ id, ...cut(splitQuotes(text).text, 2_000), by }));

/** 잘라 보낸 메시지의 전체 글. 한 번에 보낼 수 없는 길이면 null */
export function fullTextFor(open, id) {
  const item = open.items.find((entry) => ids.get(entry) === id);
  const { text } = splitQuotes(item?.text || "");
  return item && text.length <= TOTAL_TEXT ? text : null;
}
