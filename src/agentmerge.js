// 코단스 — 여러 기기(회사 PC·집 PC)의 「에이전트」 자료 합치기와 질문 곁에 붙일 사장님 말 고르기.
// PC 앱과 휴대폰 화면이 같은 파일을 쓴다 (2026-12-05)

/** base: 이 기기 자료(휴대폰은 빈 자료). devices: 다른 기기에서 내려받아 푼 자료들. */
export function mergeDevices(base, devices) {
  const merged = {
    ...base,
    sessions: { ...base.sessions },
    turns: { ...base.turns },
    questions: [...base.questions],
    said: [...base.said],
    docs: [...base.docs],
  };

  for (const device of devices) {
    const name = device.device?.name || "다른 기기";
    for (const [id, session] of Object.entries(device.sessions || {})) {
      merged.sessions[id] ||= session;
    }
    for (const [key, turn] of Object.entries(device.turns || {})) {
      merged.turns[key] ||= turn;
    }
    for (const question of device.questions || []) {
      merged.questions.push({ ...question, device: name });
    }
    for (const said of device.said || []) merged.said.push(said);
    for (const doc of device.docs || []) {
      merged.docs.push({ ...doc, device: name, deviceId: device.device?.id });
    }
  }

  // 같은 질문이 두 기기에 있으면(같은 세션을 두 곳에서 읽은 경우) 답이 있는 쪽을 남긴다
  const questions = new Map();
  for (const question of merged.questions) {
    const id = `${question.session}@${question.time}`;
    const known = questions.get(id);
    if (!known || (!known.answered && question.answered)) questions.set(id, question);
  }
  merged.questions = [...questions.values()].sort((a, b) => b.time.localeCompare(a.time));

  const said = new Map();
  for (const item of merged.said) said.set(`${item.time}|${item.text}`, item);
  merged.said = [...said.values()].sort((a, b) => b.time.localeCompare(a.time));

  merged.docs.sort((a, b) => lastTime(b).localeCompare(lastTime(a)));
  return merged;
}

const lastTime = (doc) => doc.events[doc.events.length - 1]?.time || "";

export const emptyData = () => ({ sessions: {}, turns: {}, questions: [], said: [], docs: [] });

/** 작업 폴더 이름. 작업 사본(.claude\worktrees\이름)은 원래 저장소 이름으로. */
export function projectName(cwd = "") {
  const at = cwd.toLowerCase().indexOf("\\.claude\\worktrees\\");
  const base = at >= 0 ? cwd.slice(0, at) : cwd;
  return (
    base
      .replace(/[\\/]+$/, "")
      .split(/[\\/]/)
      .pop() || ""
  );
}

/** 질문 전에 같은 세션에서 사장님이 마지막으로 하신 말(said는 최근 것부터) */
export function lastSaidBefore(data, question) {
  return data.said.find((said) => said.session === question.session && said.time <= question.time);
}

/* ── 질문 곁에 붙일 사장님 말 ── */

// 질문 끝말(「~할까요?」)처럼 어느 문장에나 있는 조각은 같은 주제를 가리지 못한다
const COMMON_PAIRS = "할까 까요 니다 습니 합니 하시 드릴 으로 에서 하고 해서 어요 세요 는지 인지";
const COMMON = new Set(`${COMMON_PAIRS} 있는 했습 입니 에게 까지`.split(" "));
const pairCache = new WeakMap();

function pairsOf(text) {
  const pairs = new Set();
  for (const word of text.toLowerCase().match(/[가-힣a-z0-9]{2,}/g) || []) {
    for (let index = 0; index < word.length - 1; index++) {
      const pair = word.slice(index, index + 2);
      if (!COMMON.has(pair)) pairs.add(pair);
    }
  }
  return pairs;
}

/** 붙여 넣은 보고서 기호(주석·인용·표·굵게)를 걷어 사장님 말만 남긴다 */
export const cleanSaid = (text) =>
  text
    .replace(/<!--[\s\S]*?-->/g, " ")
    .replace(/\*\*|__|`|\|/g, " ")
    .replace(/^\s*>\s?/gm, "")
    .replace(/\s+/g, " ")
    .trim();

// 에이전트 보고를 통째로 붙여 넣은 말·도구 응답은 사장님 생각이 아니라서 고르지 않는다
const isPasted = (text) => /<!--\s*attach|^\s*(>|\*\*|#|<)/.test(text);

function cachedPairs(said) {
  // 긴 말은 조각이 많아 아무 질문과도 겹치므로 앞부분(사장님이 먼저 하신 말)만 본다
  if (!pairCache.has(said)) pairCache.set(said, pairsOf(cleanSaid(said.text).slice(0, 300)));
  return pairCache.get(said);
}

/**
 * 같은 프로젝트에서 질문·세션 제목과 주제가 겹치는 사장님 말 세 개.
 * 그 일을 처음 맡기실 때 하신 말이 주로 걸린다. 겹침은 질문 쪽 조각 중 몇 할이 맞는지로 잰다.
 */
export function relatedSaid(data, question) {
  const wanted = pairsOf(`${question.ask} ${data.sessions[question.session]?.title || ""}`);
  const projectOf = (session) => projectName(data.sessions[session]?.cwd);
  const project = projectOf(question.session);
  if (!project || !wanted.size) return [];
  return data.said
    .filter(
      (said) =>
        said.time < question.time &&
        said.turn !== question.turn &&
        !isPasted(said.text) &&
        projectOf(said.session) === project,
    )
    .map((said) => {
      const pairs = cachedPairs(said);
      let hits = 0;
      for (const pair of wanted) if (pairs.has(pair)) hits++;
      return { said, hits, share: hits / wanted.size };
    })
    .filter((item) => item.hits >= 3 && item.share >= 0.3)
    .sort((a, b) => b.share - a.share)
    .slice(0, 3)
    .map((item) => item.said);
}
