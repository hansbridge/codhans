// 코단스 — 앱 안 보관함(IndexedDB) 하나를 여러 기능이 칸(store)별로 나눠 쓴다 (2026-12-06)
// 칸을 새로 더하면 VERSION을 올린다. 올리면 빠진 칸만 새로 만들고 있던 칸은 그대로 둔다

const DB_NAME = "hanseditor";
const VERSION = 3;
const STORES = ["drafts", "keys", "pdfs"];

let opening = null;

function database() {
  opening ||= new Promise((resolve, reject) => {
    const request = indexedDB.open(DB_NAME, VERSION);
    request.onupgradeneeded = () => {
      for (const store of STORES) {
        if (!request.result.objectStoreNames.contains(store)) request.result.createObjectStore(store);
      }
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
  return opening;
}

/** work(칸)이 돌려준 요청의 결과를 거래가 끝난 뒤 돌려준다 */
export async function inStore(store, mode, work) {
  const db = await database();
  return new Promise((resolve, reject) => {
    const transaction = db.transaction(store, mode);
    const request = work(transaction.objectStore(store));
    transaction.oncomplete = () => resolve(request.result);
    transaction.onerror = () => reject(transaction.error);
  });
}
