# PDF 편집 엔진 연결 안내

`src/pdfedit/`는 PDF를 열어 고치고 저장할 바이트를 만드는 모듈이다. PC·덱스·휴대폰이 같은 코드를 쓴다. 화면은 `openPdf`가 돌려주는 문서 객체만 부른다. 파일 쓰기, 원본 보관, 저장 창, 인쇄는 화면 쪽에서 맡는다.

상태 표시: 표시가 없는 항목은 구현된 것이고, 아직인 것은 **구현 전**으로 적는다.

## 열기

```js
import { openPdf } from "./pdfedit/index.js";

const pdf = await openPdf(bytes, { password: "", findFont });
```

- `bytes`는 `Uint8Array`다. 복사해서 넘기므로 부른 쪽에서 그대로 쓸 수 있다.
- 엔진은 웹 워커에서 돈다. 문서 하나에 워커 하나이고, 다 쓴 뒤 `pdf.close()`로 닫는다.
- 모든 함수는 Promise를 돌려준다. 명령은 부른 차례대로 하나씩 처리한다.
- 암호가 필요하면 `password` 오류가 난다. 암호를 받아 다시 연다.
- `findFont`는 PC에 설치된 글꼴을 주는 함수다. 없으면 `src/fonts/`의 글꼴만 쓴다(휴대폰).

```js
/** 요청에 맞는 글꼴이 없으면 null. index는 .ttc 안의 순번이다 */
async function findFont({ name, family, bold, italic, serif, text }) {
  return { name: "맑은 고딕", bytes, index: 0 };
}
```

처음에는 `name`·`family`·굵기로 원래 글꼴을 찾고, 앱에 든 글꼴에도 없는 글자가 남으면 `text`만 담아 한 번 더 부른다. 이때는 `text`의 글자가 들어 있는 아무 글꼴이나 주면 된다.

## 좌표와 이름

- 좌표는 모두 **화면에 보이는 쪽(회전 적용)의 왼쪽 위가 0**이고 아래로 늘어나는 pt 단위다. 화면 배율이 `scale`이면 화소 위치를 `scale`로 나눠 넘긴다.
- 쪽은 0부터 센 순번으로 부른다.
- 색은 `[빨강, 초록, 파랑, 불투명도]`, 각각 0~255다.
- `id`는 문자열이다. 글(문단·줄)은 `"12@0"`, 개체는 `"12"`·`"n7"`, 원래 있던 주석은 `"o3"`, 새 주석은 `"a5"` 꼴이다. 모양을 해석하지 말고 그대로 돌려준다.
- **명령을 실행하면 그 쪽의 글 `id`가 바뀔 수 있다.** 명령이 돌려준 `id`를 쓰거나 `blocks`를 다시 부른다.

## 문서 정보와 이벤트

```js
const info = await pdf.info();
const stop = pdf.on("change", (info) => redraw(info));
```

`change`는 편집·실행 취소·다시 실행·저장 표시가 끝날 때마다 온다. 넘기는 값은 `info()`와 같다.

| `info()` 속성 | 내용 |
| --- | --- |
| `pages` | 쪽마다 `{ id, stamp, width, height }`. 쪽 내용이 바뀌면 `stamp`가 바뀐다. 화면은 `id`와 `stamp`가 그대로인 쪽을 다시 그리지 않는다 |
| `canUndo`, `canRedo` | 실행 취소·다시 실행 가능 여부 |
| `changed` | 마지막 저장 뒤 바뀐 내용이 있는지 |
| `encrypted` | 암호가 걸린 문서인지. 저장본에도 같은 암호와 권한이 걸린다 |
| `signatures` | 전자서명 수. 1 이상이면 편집할 때 서명이 무효가 된다고 알리고 사본으로 저장한다 |
| `allows` | `{ content, annotate, assemble }`. `false`인 종류의 명령은 `restricted` 오류가 난다 |

## 그리기

```js
const { width, height, rgba } = await pdf.render(page, { scale: 2, region, annotations: true });
context.putImageData(new ImageData(rgba, width, height), 0, 0);
```

- `region`은 `{ x, y, width, height }`(pt). 확대했을 때 보이는 부분만 그린다. 없으면 쪽 전체다.
- `scale`은 1pt당 화소 수다. 화면 배율에 `devicePixelRatio`를 곱해 넘긴다.
- 아직 시작하지 않은 그리기는 `signal`(`AbortSignal`)로 취소할 수 있다. 취소하면 `aborted` 오류가 난다.

## 찾기

| 함수 | 돌려주는 값 |
| --- | --- |
| `hit(page, x, y, tolerance = 2)` | `{ annotation, block, object, cell }`. 없는 것은 `null`. `block.line`은 누른 줄의 순번, `cell`에는 `table`·`row`·`col`이 있다 |
| `blocks(page)` | 문단과 줄의 목록 |
| `objects(page)` | 이미지·도형 등 `{ id, kind, x, y, width, height }`. `kind`는 `image`·`path`·`shading`·`form`. 도형에는 `fill`·`stroke`·`strokeWidth`, 이미지에는 `full`·`crop`·`angle`·`mirrored`가 더 있다 |
| `tables(page)` | 표의 목록 |
| `annotations(page)` | 주석의 목록 |

이미지의 `x`·`y`·`width`·`height`는 **보이는 부분**의 상자다. 자르기, 이동, 크기, 회전 뒤에도 같다. `full`은 자르기 전 전체의 자리 `{ x, y, width, height }`이고, `crop`은 지금 남긴 비율 `{ x0, y0, x1, y1 }`(자르지 않았으면 `null`)로 `cropImage`에 넣는 값과 같은 기준이다. `angle`은 화면에서 이미지가 돌아 보이는 각도(0~359도, 시계 방향, 쪽 회전 포함)이고, `mirrored`면 위아래로 뒤집은 뒤 그만큼 돌린 모습이다. `crop`은 이 앱에서 자른 것만 해당하고, 원래 PDF에서 잘려 있던 이미지는 `crop`이 `null`이다. 돌린 이미지의 `full`은 전체를 감싼 상자이고, `crop`의 방향은 돌리기 전 이미지의 방향이다.

겹친 것 가운데 무엇을 고를지는 화면이 정한다. 보통 주석, 글, 개체의 차례다.

### 글

| 속성 | 내용 |
| --- | --- |
| `id`, `text` | 문단의 줄은 이어져 있다. 사용자가 넣은 줄바꿈만 `\n`이다 |
| `kind`, `auto`, `reason` | `paragraph` 또는 `line`. 문단으로 묶지 않은 줄에는 `reason`이 있다 |
| `x`, `y`, `width`, `height`, `angle` | 글을 감싼 상자와 글줄의 방향(도, 시계 방향). 새로 쓴 글의 줄 높이는 글꼴 파일의 값이 아니라 글자 크기로 정한다(기준선 위 0.9배, 아래 0.24배). `lines`와 `overlap`도 같은 상자를 쓴다 |
| `lines` | 줄마다 `{ text, start, x, y, width, height, edges }`. `start`는 `text`에서 그 줄이 시작하는 순번, `edges`는 글자 경계의 위치(줄 시작에서 잰 거리)로, 커서와 선택 영역을 그릴 때 쓴다 |
| `wrap` | 줄을 나누는 폭. 문단 너비 손잡이의 값이다 |
| `size`, `color`, `bold`, `italic`, `font`, `align` | 첫 글자의 모양과 정렬(`left`·`center`·`right`) |
| `invisible` | 스캔 문서의 보이지 않는 글자층인지 |

글자 순번은 모두 유니코드 문자 단위(`Array.from(text)`)다.

### 주석 목록

`{ id, type, x, y, width, height, contents, text, author, modified, color, fill, strokeWidth, own }`

- `width`는 상자의 너비이고 선 굵기는 `strokeWidth`다. 넣을 때(`addAnnotation`·`updateAnnotation`)의 선 굵기 이름은 `width`다.
- `own`은 이번에 새로 단 주석인지다.
- `text`는 글상자의 글이고, 다른 종류에서는 `contents`와 같다.
- 글상자(`freetext`)에는 `size`, `font`, `bold`, `align`, `border`(`{ color, width }` 또는 `null`)가 더 있다. `color`는 글자의 색, `fill`은 바탕색이다.

### 표

`{ table, auto, reason, x, y, width, height, rows, cells }`

- `auto`가 `false`면 행을 다룰 수 없고 `reason`에 이유가 있다.
- 표의 번호(`table`)는 위에 있는 표부터 센 순번이다. 명령 뒤에는 번호가 바뀔 수 있으므로 돌려받은 `table`을 쓴다.
- `rows`는 `{ row, x, y, width, height, below, above, copy, canAdd, reason, overflow, columns }`.
- `below`(아래에 추가), `above`(위에 추가), `copy`(행 복제)에는 각각 `{ canAdd, reason, overflow, columns }`가 있다. 세 가지는 벌리는 자리가 달라 되는 것과 안 되는 것이 갈릴 수 있으므로 **메뉴마다 자기 것을 본다.** `overflow`면 넣을 때 쪽을 넘치고, `columns`는 새 행에서 글을 넣을 수 있는 열의 번호다. 합친 칸이 새 행까지 이어지면 그 열은 빠진다.
- 행에 바로 붙은 `canAdd`·`reason`·`overflow`·`columns`는 `below`와 같은 값이다.
- `cells`는 `{ row, col, rowSpan, colSpan, x, y, width, height }`.

## 편집 명령

명령 하나가 실행 취소 한 번이다. 실패하면 명령 전 상태로 돌아가고 오류를 던진다. 마지막 인자에 같은 `merge` 문자열을 주어 이어 부르면 여러 번이 실행 취소 한 번으로 묶인다(글자 입력, 끌기, 색 고르기). `merge`는 `editText`, `addText`, `setCell`, `styleShape`, `updateAnnotation`, `move`·`resize`·`rotate`·`transform`에서 쓴다.

### 글

| 명령 | 돌려주는 값 |
| --- | --- |
| `editText(page, id, change)` | `{ block, substitutes, overlap, outside }` |
| `deleteText(page, id)` | 위와 같음 |
| `addText(page, { x, y, text, width, size, color, font, bold, align, merge })` | `{ block, outside }` |
| `mergeText(page, ids)` | `{ block }`. 고른 여러 줄을 한 문단으로 묶는다 |
| `splitText(page, id)` | 없음. 문단을 줄로 나눈다 |

`change`의 속성은 모두 선택이다.

| 속성 | 내용 |
| --- | --- |
| `text` | 새 글 전체. 바뀌지 않은 글자는 원래 글꼴·모양을 지킨다 |
| `style` | `{ size, color, bold, italic, font }`. `font`는 `FACES`의 `id` 또는 설치된 글꼴 이름 |
| `range` | `style`을 적용할 `[시작, 끝]`. 없으면 전체 |
| `align`, `width` | 정렬, 줄을 나누는 폭 |
| `fit` | 늘어난 글이 다른 내용과 겹칠 때. 없으면 겹침만 알리고, `"push"`는 아래 내용을 밀고(벌릴 수 없는 행이면 글만 고치고 `overlap`을 돌려준다), `"shrink"`는 글자를 줄인다 |

돌려주는 값은 다음과 같다.

- `block`: 고친 글의 새 `id`. 다 지웠으면 `null`.
- `substitutes`: 원래 글꼴에 없는 글자를 대신 쓴 글꼴 이름의 목록. 사용자가 고른 글꼴과 `findFont`가 찾아 준 원래 글꼴은 넣지 않는다. 비어 있지 않으면 사용자에게 알린다. `missing`은 그 글자들을 이은 글이다.
- `overlap`: 겹치지 않으면 `null`, 겹치면 `{ by, outOfPage, outOfCell, objects }`. 고치기 전부터 겹쳐 있던 것은 빼고 이번에 늘어난 자리만 본다. 같은 `merge`로 이어 치는 동안에는 치기 시작할 때의 자리와 견주므로 겹침이 풀릴 때까지 계속 알린다. `by`도 시작할 때부터 늘어난 거리다. 겹친 자리를 표시하고 「아래 내용 이동」과 「글자 축소」를 고르게 한 뒤, 실행 취소하고 `fit`을 넣어 다시 부른다.
- `outside`: 이번 편집들로 쪽 밖에 나가 잘리거나 보이지 않는 글자. 없으면 `null`, 있으면 `{ count, text, x, y, width, height }`이다. 상자는 쪽 밖까지 이어진다. 원래부터 쪽 밖에 있던 글자는 세지 않는다. 글자를 다시 안으로 들이면 `null`로 돌아온다.

### 개체

`move`·`resize`·`rotate`·`transform`은 `{ outside }`를 돌려준다. 뜻은 글 명령과 같다. 끌기를 놓은 뒤 `outside`가 있으면 바로 알린다.

| 명령 | 내용 |
| --- | --- |
| `move(page, ids, dx, dy, options)` | 글·개체·주석을 함께 옮긴다 |
| `resize(page, ids, from, to, options)` | 상자 `from`을 `to`에 맞춘다. `{ x, y, width, height }` |
| `rotate(page, ids, degrees, { x, y }, options)` | 그 점을 중심으로 시계 방향으로 돌린다 |
| `transform(page, ids, matrix, options)` | 화면 좌표의 `[a, b, c, d, e, f]` |
| `remove(page, ids)` | 글·개체·주석을 지운다 |
| `addShape(page, { shape, points, fill, stroke, strokeWidth })` | `{ id }`. `shape`은 `line`·`rect`·`ellipse`, `points`는 `[x0, y0, x1, y1]` |
| `styleShape(page, id, { fill, stroke, strokeWidth, merge })` | `null`이면 그 부분을 그리지 않는다 |
| `addImage(page, { image, x, y, width, height })` | `{ id }`. 높이를 빼면 비율대로 정한다 |
| `replaceImage(page, id, image, { fit })` | `{ id }`. `contain`(기본)은 비율 유지, `stretch`는 꽉 채움 |
| `cropImage(page, id, area)` | 남길 부분을 자르기 전 이미지 전체에 대한 비율 `{ x0, y0, x1, y1 }`로. 이미 자른 이미지도 전체가 기준이다. `null`이면 되살린다 |
| `exportImage(page, id)` | `{ width, height, rgba, jpeg }`. 원본이 JPEG이면 `jpeg`에 원래 바이트가 있다 |

`image`에는 이미지 파일의 바이트(브라우저가 읽는 형식이면 모두), `Blob`, `{ width, height, rgba }`를 넣을 수 있다. 사진의 회전 정보는 반영한다.

### 표

| 명령 | 돌려주는 값 |
| --- | --- |
| `insertRow(page, { table, row, position, height, cells, overflow })` | `{ page, table, row }`. 새 행의 자리 |
| `duplicateRow(page, { table, row, overflow })` | 위와 같음. 여러 행을 합친 칸의 내용은 복제하지 않는다 |
| `deleteRow(page, { table, row })` | 없음 |
| `setCell(page, { table, row, col, text, merge })` | `{ block, table, outside }`. 빈 칸에는 같은 열의 글과 같은 모양·정렬로 쓴다 |

- `position`은 `below`(기본)·`above`, `cells`는 **새로 생기는 칸**(`columns`)에 왼쪽부터 넣을 글의 배열이다. 넣지 않을 칸은 `""`로 둔다. 글이 들어갈 칸보다 많으면 행을 넣지 않고 `cells` 오류를 낸다. `detail`은 `{ columns, count }`다.
- 쪽을 넘치면 `overflow` 오류가 난다. `detail.choices`에 있는 방법을 고르게 하고 `overflow: "shrink"`(행 높이 줄이기) 또는 `"newPage"`(새 쪽으로 나누기)를 넣어 다시 부른다. `rows[].overflow`로 미리 알릴 수 있다.

### 주석

```js
await pdf.addAnnotation(page, { type: "highlight", block: id, range: [3, 12] });
await pdf.addAnnotation(page, { type: "ink", strokes: [[[10, 10], [20, 14]]], width: 2 });
```

| `type` | 필요한 값 |
| --- | --- |
| `highlight`, `underline`, `strikeout`, `squiggly` | `block`과 `range`, 또는 줄마다의 상자 목록 `boxes` |
| `text`(메모) | `x`, `y`, `contents` |
| `freetext`(글상자) | `box`, `text`. 선택: `size`, `font`, `bold`, `align`, `fill`, `border: { color, width }` |
| `ink`(그리기) | `strokes`. 획마다 점 `[x, y]`의 목록 |
| `stamp`(서명) | `strokes`, 또는 `image`와 `box` |
| `square`, `circle` | `box` |
| `line` | `line: [x0, y0, x1, y1]`, `arrow` |

공통 선택 값은 `color`, `width`(선 굵기), `fill`, `contents`, `author`다.

- `addAnnotation`은 `{ id }`를 돌려준다.
- `updateAnnotation(page, id, patch)`는 위 값 가운데 바꿀 것만 받고 `{ id }`를 돌려준다. 다른 프로그램이 만든 주석의 색·굵기를 바꾸면 새 주석으로 바뀌어 `id`가 달라진다.
- 옮기기와 지우기는 `move`·`resize`·`remove`를 쓴다.

### 쪽

| 명령 | 내용 |
| --- | --- |
| `insertBlankPage(at, { width, height })` | `at`번째 앞에 넣는다. 크기를 빼면 앞쪽과 같다 |
| `deletePages(pages)`, `duplicatePages(pages)` | 순번의 배열 |
| `movePages(pages, to)` | `to`번째 앞으로. `to`는 옮기기 전의 순번 |
| `rotatePages(pages, degrees = 90)` | 90의 배수, 시계 방향 |
| `importPages(bytes, { at, pages, password })` | `{ count }`. `pages`를 빼면 모두 가져온다 |
| `exportPages(pages, { check })` | 고른 쪽만 담은 PDF 바이트. `check: true`면 `save()`처럼 대조하고 `{ bytes, problems }`를 준다. 파일로 내보낼 때는 `check`를 켠다 |

쪽 구성이 바뀐 문서를 저장하거나 내보낼 때 쪽에 딸린 정보는 다음과 같이 처리한다.

- 빠진 쪽의 글, 입력 칸의 값, 메모, 목차 제목, 이동 위치, 구조 정보(대체 글)는 파일에서 뺀다. 목차의 하위 항목이 남으면 한 단계 올린다. 빠진 쪽으로 가던 링크는 모양만 남고 눌러도 이동하지 않는다.
- 양식 전체의 값이 따로 적힌 XFA 자료는 뺀다. 입력 칸은 일반 양식으로 남는다.
- 복제한 쪽의 메모와 입력 칸은 원래 쪽과 이어지지 않는다. 입력 칸의 이름이 겹치면 `이름_2`처럼 바꾸고 계산식에 적힌 이름도 함께 바꾼다.
- 가져온 쪽의 입력 칸과 목차는 이 문서의 양식 목록과 목차에 넣는다. 함께 가져온 쪽끼리 이동하는 링크는 살아 있다.
- 복제하거나 가져온 쪽의 전자서명 칸은 서명값 없이 남는다.

### 스캔 글자

`words`는 인식 결과 `[{ text, x, y, width, height }]`다. 인식할 그림은 `render`로 얻는다.

| 명령 | 내용 |
| --- | --- |
| `addTextLayer(page, words, { visible, color })` | 검색·복사가 되는 보이지 않는 글자로 넣는다. `visible: true`면 원래 자리를 바탕색으로 덮고 보이는 글자로 넣는다 |
| `showTextLayer(page, ids, { color })` | 이미 있는 보이지 않는 글을 보이는 글자로 바꾼다. `ids`는 `blocks`의 `invisible`인 글 |

## 실행 취소와 다시 실행

`undo()`, `redo()`는 바뀐 것이 있으면 `true`를 돌려준다. 저장한 뒤에도 이어진다.

## 저장과 인쇄

```js
const { bytes, problems, version } = await pdf.save();
if (!problems.length) {
  await writeFile(path, bytes);
  await pdf.markSaved(version);
  const { changed } = await pdf.info();
}
```

- `version`은 바이트에 담긴 편집 상태의 이름이다. 파일을 쓰는 동안에도 편집할 수 있으므로 `markSaved(version)`에 그대로 넘긴다. 그 상태까지만 저장된 것이 되고, 그 뒤 고친 내용이 있으면 `changed`가 `true`로 남는다. **저장이 끝난 뒤 변경 표시를 끄거나 임시본을 지우는 일은 `info().changed`가 `false`일 때만 한다.**
- `markSaved()`처럼 인자를 빼면 부른 시점의 상태가 저장된 것이 된다. `save()`가 준 적 없는 `version`은 `version` 오류다.
- `save()`를 부르면 실행 취소 묶음이 끊긴다. 같은 `merge`로 이어 쳐도 실행 취소 한 번이면 저장한 내용으로 돌아오고, 그때 `changed`는 `false`다.
- `save()`는 바이트를 만들고 다시 열어 모든 쪽의 글자, 메모 등 주석의 내용과 자리, 입력 칸의 값을 화면의 내용과 대조한다. 고친 쪽은 모양까지 견준다. 파일에는 쓰지 않는다.
- `problems`는 `{ page, kind, count, text, x, y, width, height }`의 목록이다.

| `kind` | 뜻 | 화면의 처리 |
| --- | --- | --- |
| `missing`, `extra` | 빠지거나 더 생긴 글자 | 저장을 멈추고 쪽과 위치를 알림 |
| `look` | 고친 쪽의 모양이 다름 | 위와 같음 |
| `annotation` | 주석의 수·종류·내용·자리가 다름 | 위와 같음 |
| `field` | 입력 칸의 값이 다르거나 양식 목록에 없음 | 위와 같음 |
| `pages` | 쪽 수가 다름. 이때는 위치가 없다 | 위와 같음 |
| `outside` | 이번 편집으로 쪽 밖에 나가 잘리는 글자 | 저장본은 화면과 같다. 알린 뒤 사용자가 그대로 저장하겠다고 하면 같은 `bytes`를 쓴다 |

- `currentBytes()`는 저장 전의 현재 내용을 PDF 바이트로 준다. 대조를 하지 않아 빠르다. 인쇄에 쓴다.

## 오류

오류는 `PdfEditError`이며 `code`, `message`(사용자에게 보일 수 있는 한국어), `detail`이 있다.

| `code` | 뜻 | 화면의 처리 |
| --- | --- | --- |
| `password` | 암호가 필요하거나 틀림 | 암호 입력 |
| `format`, `file`, `security` | 열 수 없는 PDF | 알림 |
| `restricted` | 편집이 제한된 PDF | 열람만 허용, 소유자 암호로 다시 열기 안내 |
| `overflow` | 쪽을 넘침 | `detail.choices`로 고르게 하기 |
| `row`, `table` | 그 행·칸은 다룰 수 없음 | `message`의 이유 표시 |
| `cells` | 새 행의 칸보다 넣을 글이 많음 | `detail.columns`의 칸만 입력받기 |
| `version` | `markSaved`에 넘긴 저장 상태를 모름 | `save()`가 준 값을 넘기기 |
| `glyph` | 쓸 수 있는 글꼴이 없는 글자 | `detail.chars`의 글자 알림 |
| `merge` | 방향이 다른 글을 묶으려 함 | 알림 |
| `block`, `object`, `annotation`, `page` | 대상이 없거나 바꿀 수 없음 | `blocks` 등을 다시 읽기 |
| `image`, `font` | 읽을 수 없는 이미지·글꼴 | 알림 |
| `memory` | 메모리 부족 | 저장 뒤 다시 열기 안내 |
| `aborted` | 취소한 그리기 | 무시 |
| `engine` | 엔진이 멈춤 | 마지막으로 저장한 파일부터 다시 열기 |
| `closed` | 닫은 문서를 부름 | 무시 |

## 글꼴 목록

`import { FACES } from "./pdfedit/index.js"`는 앱에 든 글꼴의 `{ id, label, serif }` 목록이다. 글꼴 고르기에 쓴다.
