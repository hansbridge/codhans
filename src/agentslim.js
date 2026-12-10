// 코단스 — 에이전트 자료를 PC 밖으로 내보내기 전에 추리기: 기간 자르기, 키처럼 보이는 글자 가리기.
// 휴대폰용 잠금 파일과 클라우드 올리기가 함께 쓴다 (2026-12-06)

const KEEP_DAYS = { docs: 30, questions: 60, turns: 14 };

const SECRET_PATTERNS = [
  /\b(?:sk|pk|rk)[-_][A-Za-z0-9_-]{16,}/g,
  /\bgh[pousr]_[A-Za-z0-9]{20,}/g,
  /\bgithub_pat_[A-Za-z0-9_]{20,}/g,
  /\bAKIA[0-9A-Z]{16}\b/g,
  /\bAIza[0-9A-Za-z_-]{30,}/g,
  /\bxox[abprs]-[A-Za-z0-9-]{10,}/g,
  /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/g,
  /\b[0-9a-f]{40,}\b/gi,
  // 대소문자·숫자가 섞인 40자 이상. 소문자를 하이픈으로 이은 긴 파일 이름은 남긴다
  /\b(?=[\w+-]*\d)(?=[\w+-]*[a-z])(?=[\w+-]*[A-Z])[\w+-]{40,}={0,2}/g,
];
const LABELED = /((?:password|passwd|secret|token|api[_-]?key|비밀번호|토큰)\s*[:=]\s*)\S+/gi;

const daysAgo = (days) => new Date(Date.now() - days * 86_400_000).toISOString();

export function maskSecrets(text) {
  if (!text) return text;
  let out = text.replace(LABELED, "$1[가림]");
  for (const pattern of SECRET_PATTERNS) out = out.replace(pattern, "[가림]");
  return out;
}

/**
 * 최근 것만 남기고 글자를 가린다.
 * keepSession: 뺄 프로젝트 거르기, mapDoc: 문서마다 덧붙일 것, saidDays: 내가 한 말 보관 일수(0이면 전부)
 */
export async function slimRecords(
  local,
  { keepSession = () => true, mapDoc = async (doc) => doc, saidDays = 0 } = {},
) {
  const turnKeys = new Set();

  const docs = [];
  for (const doc of local.docs) {
    if (doc.device) continue;
    const events = doc.events
      .filter((event) => event.time >= daysAgo(KEEP_DAYS.docs) && keepSession(event.session))
      .map((event) => ({ ...event, note: maskSecrets(event.note) }));
    if (!events.length) continue;
    events.forEach((event) => turnKeys.add(event.turn));
    docs.push(await mapDoc({ ...doc, events }));
  }

  const questions = local.questions
    .filter((question) => question.time >= daysAgo(KEEP_DAYS.questions))
    .filter((question) => keepSession(question.session))
    .map((question) => ({
      ...question,
      ask: maskSecrets(question.ask),
      answer: maskSecrets(question.answer),
    }));
  questions.forEach((question) => turnKeys.add(question.turn));

  const turns = {};
  for (const [key, turn] of Object.entries(local.turns)) {
    if (!keepSession(turn.session)) continue;
    if (!turnKeys.has(key) && turn.time < daysAgo(KEEP_DAYS.turns)) continue;
    turns[key] = { ...turn, reason: maskSecrets(turn.reason), recap: maskSecrets(turn.recap) };
  }

  const said = local.said
    .filter((item) => keepSession(item.session))
    .filter((item) => !saidDays || item.time >= daysAgo(saidDays))
    .map((item) => ({
      ...item,
      text: maskSecrets(item.text),
      reply_to: maskSecrets(item.reply_to),
    }));

  const used = new Set([
    ...docs.flatMap((doc) => doc.events.map((event) => event.session)),
    ...questions.map((question) => question.session),
    ...Object.values(turns).map((turn) => turn.session),
    ...said.map((item) => item.session),
  ]);
  const sessions = {};
  for (const id of used) {
    const session = local.sessions[id];
    if (session) sessions[id] = { ...session, title: maskSecrets(session.title) };
  }

  return { docs, questions, turns, said, sessions };
}
