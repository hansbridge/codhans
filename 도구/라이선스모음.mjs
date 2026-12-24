// 코단스 — 앱에 들어 있는 글꼴과 오픈소스의 저작권·라이선스 고지를 public/licenses.txt로 모은다.
// 쓰는 법: node 도구/라이선스모음.mjs (부품이나 글꼴을 더하거나 바꾼 뒤) (2026-12-25)
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const read = (...parts) => readFileSync(join(root, ...parts), "utf8").replace(/\r\n?/g, "\n");
const line = "=".repeat(78);
const heading = (text) => `${line}\n${text}\n${line}\n`;

/* ── 글꼴 ── */

const FONTS = [
  ["Noto Sans KR, Noto Serif KR", "© 2014-2021, 2017-2024 Adobe (http://www.adobe.com/)", "OFL"],
  ["Pretendard", "Copyright (c) 2023 Kil Hyung-jin", "OFL"],
  [
    "나눔고딕, 나눔명조, 나눔스퀘어",
    "Copyright (c) 2010, 2011, 2016 NAVER Corporation (NHN Corporation)",
    "OFL",
  ],
  [
    "KoPub 바탕, KoPub 돋움",
    "Copyright (c) 2017 한국출판인회의(Korea Publishers Society)",
    "저작권자가 무료로 배포한 글꼴. 글꼴 파일의 유료 판매와 수정 금지",
  ],
  [
    "에스코어 드림",
    "Copyright (c) 2018 by S-Core Co., Ltd.",
    "저작권자가 무료로 배포한 글꼴. 글꼴 파일의 유료 판매와 수정 금지",
  ],
];

const OFL = `SIL OPEN FONT LICENSE Version 1.1 - 26 February 2007

PREAMBLE
The goals of the Open Font License (OFL) are to stimulate worldwide development of collaborative
font projects, to support the font creation efforts of academic and linguistic communities, and to
provide a free and open framework in which fonts may be shared and improved in partnership with
others.

The OFL allows the licensed fonts to be used, studied, modified and redistributed freely as long as
they are not sold by themselves. The fonts, including any derivative works, can be bundled,
embedded, redistributed and/or sold with any software provided that any reserved names are not used
by derivative works. The fonts and derivatives, however, cannot be released under any other type of
license. The requirement for fonts to remain under this license does not apply to any document
created using the fonts or their derivatives.

DEFINITIONS
"Font Software" refers to the set of files released by the Copyright Holder(s) under this license
and clearly marked as such. This may include source files, build scripts and documentation.

"Reserved Font Name" refers to any names specified as such after the copyright statement(s).

"Original Version" refers to the collection of Font Software components as distributed by the
Copyright Holder(s).

"Modified Version" refers to any derivative made by adding to, deleting, or substituting -- in part
or in whole -- any of the components of the Original Version, by changing formats or by porting the
Font Software to a new environment.

"Author" refers to any designer, engineer, programmer, technical writer or other person who
contributed to the Font Software.

PERMISSION & CONDITIONS
Permission is hereby granted, free of charge, to any person obtaining a copy of the Font Software,
to use, study, copy, merge, embed, modify, redistribute, and sell modified and unmodified copies of
the Font Software, subject to the following conditions:

1) Neither the Font Software nor any of its individual components, in Original or Modified Versions,
may be sold by itself.

2) Original or Modified Versions of the Font Software may be bundled, redistributed and/or sold with
any software, provided that each copy contains the above copyright notice and this license. These
can be included either as stand-alone text files, human-readable headers or in the appropriate
machine-readable metadata fields within text or binary files as long as those fields can be easily
viewed by the user.

3) No Modified Version of the Font Software may use the Reserved Font Name(s) unless explicit written
permission is granted by the corresponding Copyright Holder. This restriction only applies to the
primary font name as presented to the users.

4) The name(s) of the Copyright Holder(s) or the Author(s) of the Font Software shall not be used to
promote, endorse or advertise any Modified Version, except to acknowledge the contribution(s) of the
Copyright Holder(s) and the Author(s) or with their explicit written permission.

5) The Font Software, modified or unmodified, in part or in whole, must be distributed entirely
under this license, and must not be distributed under any other license. The requirement for fonts to
remain under this license does not apply to any document created using the Font Software.

TERMINATION
This license becomes null and void if any of the above conditions are not met.

DISCLAIMER
THE FONT SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR IMPLIED, INCLUDING
BUT NOT LIMITED TO ANY WARRANTIES OF MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND
NONINFRINGEMENT OF COPYRIGHT, PATENT, TRADEMARK, OR OTHER RIGHT. IN NO EVENT SHALL THE COPYRIGHT
HOLDER BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER LIABILITY, INCLUDING ANY GENERAL, SPECIAL, INDIRECT,
INCIDENTAL, OR CONSEQUENTIAL DAMAGES, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING
FROM, OUT OF THE USE OR INABILITY TO USE THE FONT SOFTWARE OR FROM OTHER DEALINGS IN THE FONT
SOFTWARE.
`;

/* ── 화면 부품 ── */

/** 앱에 들어가는 부품만. 만들 때만 쓰는 부품(dev)과 다른 운영체제용은 뺀다 */
function packages() {
  const { packages: all } = JSON.parse(read("package-lock.json"));
  return Object.entries(all).filter(
    ([path, about]) => path && !about.dev && !about.optional && existsSync(join(root, path)),
  );
}

function noticeOf([path, { version }]) {
  const { license, licenses } = JSON.parse(read(path, "package.json"));
  const kind = license?.type || license || licenses?.[0]?.type || "";
  const files = readdirSync(join(root, path), { withFileTypes: true })
    .filter((item) => item.isFile() && /^(licen[cs]e|notice)/i.test(item.name))
    .map((item) => item.name);
  const texts = files.map((name) => read(path, name).trim());
  const name = path.replace(/^.*node_modules\//, "");
  return `${heading(`${name} ${version} — ${kind}`)}\n${texts.join("\n\n") || kind}\n`;
}

const fontList = FONTS.map((item) => item.join("\n  ")).join("\n\n");
const parts = [
  "코단스(CodHans)에 들어 있는 글꼴과 오픈소스의 저작권·라이선스 고지\n",
  `${heading("글꼴")}\n${fontList}\n`,
  OFL,
  `${heading("스캔 글자 인식(안드로이드) — Google ML Kit")}\nhttps://developers.google.com/ml-kit/terms\n`,
  ...packages().map(noticeOf),
  `${heading("@rhwp/core에 들어 있는 것")}\n${read("node_modules/@rhwp/core/notices/THIRD_PARTY_LICENSES.md")}`,
];
mkdirSync(join(root, "public"), { recursive: true });
writeFileSync(join(root, "public/licenses.txt"), parts.join("\n"));
console.log(`public/licenses.txt · 부품 ${packages().length}개`);
