// 코단스 — 즐겨찾기: 자주 여는 폴더와 파일. 크롬 북마크처럼 묶음 안에 묶음을 둘 수 있다 (2026-12-05, 묶음 2026-12-15)
// 탐색기·탭·파일 열기 검색창이 함께 쓴다
import { settings, setSetting } from "./store.js";

/*
  나무 한 칸은 둘 중 하나다
  - 항목 { path, alias? } — alias는 즐겨찾기에서만 보이는 이름
  - 묶음 { id, name, open, items: [...] }
*/

const same = (a, b) => a.toLowerCase() === b.toLowerCase();
export const isGroup = (node) => Array.isArray(node.items);

/** 구글 드라이브에서 고른 폴더가 저절로 들어가는 묶음 */
export const DRIVE_GROUP = "drive";

/** 한 줄 목록만 있던 판의 즐겨찾기를 묶음 밖 맨 위로 옮겨 온다 */
function tree() {
  if (!settings.favoriteTree) {
    setSetting("favoriteTree", (settings.favorites || []).map((path) => ({ path })));
    setSetting("favorites", []);
  }
  return settings.favoriteTree;
}

export const favoriteTree = () => tree();

function save(next) {
  setSetting("favoriteTree", next);
  document.dispatchEvent(new CustomEvent("favorites-changed"));
}

/** 나무를 그대로 두고 고친 사본을 만든다 */
const copy = (nodes) => structuredClone(nodes);

function walk(nodes, visit, parent = null) {
  for (const node of [...nodes]) {
    visit(node, nodes, parent);
    if (isGroup(node)) walk(node.items, visit, node);
  }
}

/** 묶음 순서대로 펼친 경로 목록 */
export function favoritePaths() {
  const paths = [];
  walk(tree(), (node) => !isGroup(node) && paths.push(node.path));
  return paths;
}

/** 묶음 안(그 안의 묶음까지)에 든 항목 수 */
export function favoriteCount(group) {
  let count = 0;
  walk(group.items, (node) => !isGroup(node) && count++);
  return count;
}

export const isFavorite = (path) => favoritePaths().some((item) => same(item, path));

function findGroup(nodes, id) {
  let found = null;
  walk(nodes, (node) => {
    if (isGroup(node) && node.id === id) found = node;
  });
  return found;
}

/** 찾아서 떼어 낸 칸을 돌려준다(없으면 null) */
function detach(nodes, match) {
  for (let index = 0; index < nodes.length; index++) {
    if (match(nodes[index])) return nodes.splice(index, 1)[0];
    if (isGroup(nodes[index])) {
      const taken = detach(nodes[index].items, match);
      if (taken) return taken;
    }
  }
  return null;
}

const itemOf = (path) => (node) => !isGroup(node) && same(node.path, path);
const groupOf = (id) => (node) => isGroup(node) && node.id === id;

export function toggleFavorite(path) {
  const next = copy(tree());
  if (!detach(next, itemOf(path))) next.push({ path });
  save(next);
}

/** 묶음이 없으면 맨 위에 만들고, 이미 즐겨찾기 어딘가에 있는 경로는 그대로 둔다 */
export function addToGroup(path, id, name) {
  if (isFavorite(path)) return;
  const next = copy(tree());
  let group = findGroup(next, id);
  if (!group) {
    group = { id, name, open: true, items: [] };
    next.push(group);
  }
  group.items.push({ path });
  save(next);
}

export function createGroup(name, parentId = null) {
  const next = copy(tree());
  const id = `g${Date.now().toString(36)}${Math.random().toString(36).slice(2, 7)}`;
  const group = { id, name, open: true, items: [] };
  (parentId ? findGroup(next, parentId).items : next).push(group);
  save(next);
}

export function renameGroup(id, name) {
  const next = copy(tree());
  findGroup(next, id).name = name;
  save(next);
}

/** 묶음만 지우고, 안에 있던 항목과 묶음은 그 자리로 꺼낸다 */
export function removeGroup(id) {
  const next = copy(tree());
  walk(next, (node, siblings) => {
    if (groupOf(id)(node)) siblings.splice(siblings.indexOf(node), 1, ...node.items);
  });
  save(next);
}

export function toggleGroup(id) {
  const next = copy(tree());
  const group = findGroup(next, id);
  group.open = !group.open;
  save(next);
}

/** 빈 이름이면 별명을 지워 원래 이름으로 돌아간다 */
export function setAlias(path, alias) {
  const next = copy(tree());
  walk(next, (node) => {
    if (!itemOf(path)(node)) return;
    if (alias) node.alias = alias;
    else delete node.alias;
  });
  save(next);
}

/** 묶음과 그 안의 묶음 id. 묶음을 제 안으로 옮기지 못하게 막는 데 쓴다 */
function selfAndInside(id) {
  const ids = new Set();
  const group = findGroup(tree(), id);
  if (group) walk([group], (node) => isGroup(node) && ids.add(node.id));
  return ids;
}

/** 옮겨 넣을 수 있는 묶음 목록(깊이 포함). 묶음을 옮길 때는 자기와 그 안은 뺀다 */
export function groupChoices(movingId = null) {
  const blocked = movingId ? selfAndInside(movingId) : new Set();
  const choices = [];
  const visit = (nodes, depth) => {
    for (const node of nodes) {
      if (!isGroup(node) || blocked.has(node.id)) continue;
      choices.push({ id: node.id, name: node.name, depth });
      visit(node.items, depth + 1);
    }
  };
  visit(tree(), 0);
  return choices;
}

/**
 * 항목({ path }) 또는 묶음({ id })을 옮긴다.
 * into: 넣을 묶음 id(null이면 맨 위). before: 그 앞에 놓을 항목·묶음(주면 into보다 앞선다)
 */
export function moveFavorite(what, { into = null, before = null } = {}) {
  if (what.id) {
    const inside = selfAndInside(what.id);
    if (inside.has(into) || inside.has(before?.id)) return;
  }
  const next = copy(tree());
  const node = detach(next, what.id ? groupOf(what.id) : itemOf(what.path));
  if (!node) return;
  let siblings = (into && findGroup(next, into)?.items) || next;
  let index = -1;
  if (before) {
    const match = before.id ? groupOf(before.id) : itemOf(before.path);
    walk(next, (candidate, list) => {
      if (!match(candidate)) return;
      siblings = list;
      index = list.indexOf(candidate);
    });
  }
  // 묶음을 제 안의 항목 앞에 놓으면 갈 자리가 없다
  if (before && index < 0) return;
  siblings.splice(index < 0 ? siblings.length : index, 0, node);
  save(next);
}

/** 이름이 바뀐 폴더·파일을 따라간다 */
export function renameFavorite(from, to) {
  if (!isFavorite(from)) return;
  const next = copy(tree());
  walk(next, (node) => {
    if (itemOf(from)(node)) node.path = to;
  });
  save(next);
}
