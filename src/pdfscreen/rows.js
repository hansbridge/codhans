// 코단스 — PDF 표의 행: 행 왼쪽 손잡이와 행 추가·복제·삭제. 구조가 분명한 표에서만 보인다 (2026-12-24)
import { dialog, el, icon, menu, toast } from "../ui.js";
import { inside } from "./caret.js";

const CHOICES = {
  shrink: { label: "행 높이 줄이기", value: "shrink" },
  newPage: { label: "새 쪽으로 나누기", value: "newPage" },
};

/** onAdded(쪽, 표, 행)은 새 행이 들어간 뒤 부른다 */
export function createRows({ pdf, sheet, attempt, onAdded }) {
  const grip = el("button.pe-grip", { type: "button", title: "행 추가·복제·삭제" }, [icon("grip")]);
  const band = el("div.pe-row");
  let spot = null;

  function hide() {
    spot = null;
    grip.remove();
    band.remove();
  }

  /** 쪽 자리가 든 표와 행. 표마다 { table, row, data } */
  async function rowAt({ page, x, y }) {
    const tables = await sheet.load(page, "tables");
    for (const table of tables) {
      const near = { ...table, x: table.x - 26, width: table.width + 26 };
      if (!table.auto || !inside(near, { x, y })) continue;
      const row = table.rows.find((item) => y >= item.y && y <= item.y + item.height);
      if (row) return { page, table: table.table, row: row.row, data: row };
    }
    return null;
  }

  async function hover(point) {
    const found = point && (await rowAt(point).catch(() => null));
    if (!found) return hide();
    if (spot && spot.page === found.page && spot.table === found.table && spot.row === found.row)
      return;
    spot = found;
    const { data } = found;
    const over = sheet.over(found.page);
    over.append(grip);
    sheet.place(grip, { x: data.x, y: data.y + data.height / 2 });
    band.remove();
  }

  async function run(page, work) {
    hide();
    const made = await attempt(() => work(undefined), { quiet: "overflow" });
    if (made?.code !== "overflow") return made && onAdded(made.page ?? page, made.table, made.row);
    const choices = made.detail?.choices || Object.keys(CHOICES);
    const overflow = await dialog({
      title: "이 쪽에 들어가지 않는 행",
      body: "행을 추가하면 아래 내용이 쪽을 벗어납니다.",
      buttons: [
        ...choices.map((key, index) => ({ ...CHOICES[key], primary: index === 0 })),
        { label: "취소", value: null },
      ],
    });
    if (!overflow) return;
    const again = await attempt(() => work(overflow));
    if (again) onAdded(again.page ?? page, again.table, again.row);
  }

  function items(found) {
    spot = found;
    const { page, table, row, data } = found;
    const add = (position) => () =>
      run(page, (overflow) => pdf.insertRow(page, { table, row, position, overflow }));
    return [
      {
        label: "위에 행 추가",
        icon: "rowAbove",
        disabled: !data.above.canAdd,
        action: add("above"),
      },
      {
        label: "아래에 행 추가",
        icon: "rowBelow",
        disabled: !data.below.canAdd,
        action: add("below"),
      },
      {
        label: "행 복제",
        icon: "copy",
        disabled: !data.copy.canAdd,
        action: () => run(page, (overflow) => pdf.duplicateRow(page, { table, row, overflow })),
      },
      {
        label: "행 삭제",
        icon: "trash",
        danger: true,
        action: async () => {
          hide();
          await attempt(() => pdf.deleteRow(page, { table, row }));
        },
      },
    ];
  }

  function open(found, x, y, flipY) {
    const { data, page } = found;
    sheet.over(page).append(sheet.place(band, data));
    const ways = [data.below, data.above, data.copy];
    const reason = ways.every(({ canAdd }) => !canAdd) && data.below.reason;
    if (reason) toast(`행을 추가할 수 없음 — ${reason}`);
    menu(items(found), x, y, flipY);
  }

  grip.addEventListener("pointerdown", (event) => event.stopPropagation());
  grip.addEventListener("click", () => {
    const box = grip.getBoundingClientRect();
    if (spot) open(spot, box.left, box.bottom + 4, box.top - 4);
  });

  return {
    hover,
    hide,
    rowAt,
    /** 휴대폰처럼 손잡이를 띄울 수 없는 곳에서, 속성 막대의 「행」 단추가 부른다 */
    openAt: (anchor, found) => {
      const box = anchor.getBoundingClientRect();
      open(found, box.left, box.bottom + 4, box.top - 4);
    },
  };
}
