// Short instructions (task key, skill, facts only the code knows) and tolerant
// parsing of the lines the code reads (design/README.md §9, §10, §14, §19).
// Rules for the roles live in skills, not here.
import type { CopiedRepo } from "../fork/review-copy";

// JS \b is ASCII-only, so Cyrillic words need explicit boundaries.
const END = String.raw`(?=$|[\s.,;:!?)\]»"'—–-])`;
const KEY = String.raw`[A-Za-z][A-Za-z0-9]{0,9}-\d+`;

const lines = (text: string) => text.split(/\r?\n/).map((line) => line.replace(/[*_`>]/g, "").trim());

function lastMatch(text: string, pattern: RegExp): RegExpMatchArray | null {
  let found: RegExpMatchArray | null = null;
  for (const line of lines(text)) {
    const match = line.match(pattern);
    if (match) found = match;
  }
  return found;
}

export interface KeyChoice {
  key: string | null;
  why: string;
}

const choice = (match: RegExpMatchArray | null): KeyChoice | null => {
  if (!match) return null;
  const value = match[1]!;
  const why = (match[2] ?? "").replace(/^[\s—–:-]+/, "").trim();
  return /^нет$/i.test(value) ? { key: null, why } : { key: value.toUpperCase(), why };
};

// «Предлагаю следующим: PLG-7 — почему» / «Предлагаю следующим: нет»
export function parseSuggestion(text: string): KeyChoice | null {
  return choice(lastMatch(text, new RegExp(String.raw`предлагаю\s+следующ\S*\s*:?\s*(${KEY}|нет)${END}(.*)$`, "i")));
}

// «Первой: PLG-7 — почему» / «Первой: нет»
export function parseFirstChoice(text: string): KeyChoice | null {
  return choice(lastMatch(text, new RegExp(String.raw`^первой\s*:\s*(${KEY}|нет)${END}(.*)$`, "i")));
}

// «Из бэклога: PLG-7 — почему», one line per task the handoff moved to Todo (§19b).
export function parseBacklogPicks(text: string): { key: string; why: string }[] {
  const pattern = new RegExp(String.raw`^[-•*\d.)\s]*из\s+б[эе]клога\s*:\s*(${KEY})${END}(.*)$`, "i");
  const out: { key: string; why: string }[] = [];
  for (const line of lines(text)) {
    const picked = choice(line.match(pattern));
    if (picked?.key) out.push({ key: picked.key, why: picked.why });
  }
  return out;
}

export type Verdict = "accepted" | "returned" | "owner";

// «Вердикт: принято» / «Вердикт: вернуть» / «Вердикт: приёмка владельца — почему»
export function parseVerdict(text: string): { verdict: Verdict; why: string } | null {
  const match = lastMatch(text, new RegExp(String.raw`^вердикт\s*:\s*(принято|принята|вернуть|при[её]мка\s+владельца)${END}(.*)$`, "i"));
  if (!match) return null;
  const word = match[1]!.toLowerCase();
  const verdict: Verdict = word.startsWith("принят") ? "accepted" : word.startsWith("вернуть") ? "returned" : "owner";
  return { verdict, why: (match[2] ?? "").replace(/^[\s—–:-]+/, "").trim() };
}

// The owner's «да» (decision 9): a comment that starts with one of these words.
export function isOwnerYes(body: string): boolean {
  return new RegExp(String.raw`^\s*(да|ок|ok|okay|принято|принимаю|одобряю|согласен|апрув|approve|approved|\+|👍)${END}`, "i").test(body);
}

// The owner's own words: a Telegram reply arrives as the bridge's comment with the
// message quoted ("> 26.12 02:05: да"); an app comment is the text itself.
export function ownerReplyText(body: string): string {
  if (!body.startsWith("**Владелец ответил в Telegram**")) return body;
  const quoted = body.split("\n").filter((line) => line.startsWith(">")).map((line) => line.replace(/^>\s?(\d{1,2}\.\d{1,2}\s+\d{1,2}:\d{2}:\s*)?/, ""));
  return quoted.join("\n").trim();
}

// The part of an owner reply meant for one task. A batch of decisions asks to answer starting
// with the task key («PLG-5: да», outbox.ts), and the Telegram reply lands in the task of the
// first key, so: a line that starts with a key opens that key's answer (until the next key line);
// lines before any key belong to the task the comment is on (`onTask`). A comment on another task
// counts only through lines with this task's key. Null — the reply is not for this task.
export function ownerAnswerFor(body: string, taskKey: string, onTask: boolean): string | null {
  const keyLine = new RegExp(String.raw`^[\s*_\`]*(${KEY})[*_\`]*(?:\s*[:—–-]\s*|\s+|$)(.*)$`, "i");
  const parts = new Map<string, string[]>();
  let current = "";
  for (const line of ownerReplyText(body).split(/\r?\n/)) {
    const match = line.match(keyLine);
    if (match) {
      current = match[1]!.toUpperCase();
      // The rest of a key line is the start of its answer.
      parts.set(current, [...(parts.get(current) ?? []), match[2]!]);
      continue;
    }
    parts.set(current, [...(parts.get(current) ?? []), line]);
  }
  const text = (key: string) => (parts.get(key) ?? []).join("\n").trim();
  const own = parts.has(taskKey.toUpperCase()) ? text(taskKey.toUpperCase()) : null;
  if (own !== null) return own;
  if (!onTask) return null;
  const unaddressed = text("");
  if (unaddressed) return unaddressed;
  return [...parts.keys()].some((key) => key !== "") ? null : unaddressed;
}

export interface ExecutorPromptInput {
  chain: string;
  key: string;
  skill: string;
  retryError?: string | null;
  resume?: { reason: string; reportCommentId: string | null; note: string | null; sameWorkspace: boolean } | null;
}

const RESUME_REASONS: Record<string, string> = {
  rework: "проверяющий вернул задачу на доработку",
  "owner-rework": "владелец вернул задачу с замечаниями",
  waiting: "дождались блокирующих задач",
  rethink: "блокирующую задачу отменили — пересмотри задачу",
};

export function executorInstructions(input: ExecutorPromptInput): string {
  const out = [`Задача ${input.key}, эстафета «${input.chain}». Работай по навыку \`${input.skill}\`.`];
  if (input.retryError) {
    out.push(`Это повтор: прошлая попытка упала с ошибкой «${input.retryError}».`);
  }
  if (input.resume) {
    const reason = RESUME_REASONS[input.resume.reason] ?? input.resume.reason;
    out.push(
      `Продолжение: ${reason}.` +
        (input.resume.note ? ` Замечания — комментарий ${input.resume.note}.` : "") +
        (input.resume.reportCommentId ? ` Отчёт прошлого исполнителя — комментарий ${input.resume.reportCommentId}.` : "") +
        (input.resume.sameWorkspace
          ? " Рабочее место и ветка те же: продолжи ветку, не начинай заново."
          : " Рабочее место прошлого исполнителя недоступно: найди его ветку в отчёте и продолжи её."),
    );
  }
  return out.join("\n");
}

export interface ReviewerPromptInput {
  chain: string;
  key: string;
  skill: string;
  round: number;
  maxRounds: number;
  reportCommentId: string | null;
  workspaceDirectory: string | null;
  // The reviewer's own temporary copy and the HEAD it was cut at (§14.1).
  copyDirectory?: string | null;
  copyHead?: string | null;
  // What the copy holds: each repository, its copy and commit (PLG-28).
  copyRepos?: readonly CopiedRepo[] | null;
}

const SELF_COPY = "`git -C <репозиторий> worktree add --detach <путь вне рабочего места исполнителя> <коммит>`";

// Where each repository of the reviewer's copy is and which commit it holds (PLG-28).
function copyLines(repos: readonly CopiedRepo[]): string[] {
  const short = (sha: string) => sha.slice(0, 12);
  const lines = repos.map((r) => {
    const where = { external: "отдельный репозиторий", nested: "вложенный репозиторий", submodule: "подмодуль", root: "репозиторий" }[r.place] + ` ${r.repo}`;
    const from =
      r.from === "report"
        ? `коммит ${short(r.head)} из отчёта исполнителя${r.branch ? ` (ветка ${r.branch})` : ""}`
        : r.place === "submodule"
          ? `коммит ${short(r.head)}, записанный в родительском репозитории`
          : `HEAD ${short(r.head)} (в отчёте коммита этого репозитория нет)`;
    return `- ${where} → ${r.path}: ${from}`;
  });
  const named = repos.some((r) => r.from === "report");
  return [
    `Что в копии:\n${lines.join("\n")}`,
    named
      ? `Сверь с отчётом: если работа ещё в каком-то репозитории или на другом коммите, которых здесь нет, — сделай копию нужного коммита сам: ${SELF_COPY}, и проверяй там.`
      : `В отчёте исполнителя код не нашёл ни одного коммита, поэтому копия — с HEAD рабочего места исполнителя, а это может быть не его работа. Найди в отчёте репозиторий и коммит (вложенный репозиторий, отдельный репозиторий задачи) и сделай копию нужного коммита сам: ${SELF_COPY}; проверяй там.`,
  ];
}

export function reviewerInstructions(input: ReviewerPromptInput): string {
  return [
    `Задача ${input.key}, эстафета «${input.chain}». Ты проверяющий: работай по навыку \`${input.skill}\`.`,
    `Круг проверки ${input.round} из ${input.maxRounds}.` +
      (input.reportCommentId ? ` Отчёт исполнителя — комментарий ${input.reportCommentId}.` : " Отчёт исполнителя — последний комментарий агента в задаче.") +
      (input.workspaceDirectory ? ` Рабочее место исполнителя: ${input.workspaceDirectory}.` : ""),
    input.copyDirectory
      ? input.copyRepos?.length
        ? `Ты работаешь в своей временной копии ${input.copyDirectory} — git worktree на коммите ${input.copyHead?.slice(0, 12) ?? ""}. Проверки и тесты запускай здесь. Рабочее место исполнителя только читай: ничего там не правь, не коммить и не переключай ветки. В копии переключать коммит можно (\`git checkout --detach <коммит>\`), коммитить нельзя: коммит в копии отменяет вердикт. Незакоммиченного исполнителя в копии нет. Копия удаляется после проверки.\n${copyLines(input.copyRepos).join("\n")}`
        : `Ты работаешь в своей временной копии ${input.copyDirectory} — git worktree на HEAD исполнителя ${input.copyHead?.slice(0, 12) ?? ""} (вложенные репозитории — тоже копии на их HEAD). Проверки и тесты запускай здесь. Рабочее место исполнителя только читай: ничего там не правь, не коммить и не переключай ветки. Нужна другая ветка — \`git checkout --detach <ветка>\` в копии. Незакоммиченного исполнителя в копии нет. Копия удаляется после проверки.`
      : `Своей копии нет: рабочее место исполнителя только читай — ничего не правь и не коммить. Копию нужного коммита из отчёта сделай сам: ${SELF_COPY}.`,
    "Код читает последнюю строку твоего комментария: `Вердикт: принято`, `Вердикт: вернуть` или `Вердикт: приёмка владельца — почему`.",
  ].join("\n");
}

export interface HandoffPromptInput {
  chain: string;
  skill: string;
  planFile: string | null;
  projects: readonly string[];
  limits: string;
  board: readonly string[];
  reports: readonly { key: string; outcome: string; body: string }[];
  queue: readonly string[];
  journal: readonly string[];
  // Todo below todoMin (§19b): how many are there and how many are wanted.
  refill?: { todo: number; min: number } | null;
  // Inbox cards (key · title) to sort into their projects.
  inbox?: readonly string[];
  // New owner comments on tasks that wait on the owner and in the home task (§10.3).
  ownerReplies?: readonly { key: string; status: string; body: string }[];
  // The last «Первой» that still waits in Todo for a free slot (PLG-30).
  pendingFirst?: string | null;
}

export function handoffInstructions(input: HandoffPromptInput): string {
  const section = (title: string, items: readonly string[]) =>
    `${title}:\n${items.length > 0 ? items.map((item) => `- ${item}`).join("\n") : "- (пусто)"}`;
  return [
    `Ты передающий эстафеты «${input.chain}». Работай по навыку \`${input.skill}\`.`,
    `Общий план: ${input.planFile ?? "(не задан)"}. Проекты: ${input.projects.join(", ")}. ${input.limits}`,
    section("Доска (ключ · статус · приоритет · метки · заголовок)", input.board),
    section("Очередь, как её посчитал код", input.queue),
    ...(input.pendingFirst
      ? [`Прошлый выбор ${input.pendingFirst} ещё ждёт запуска (место занято). Меняй его, только если есть причина важнее.`]
      : []),
    input.reports.length > 0
      ? `Отчёты закончивших исполнителей:\n${input.reports.map((r) => `### ${r.key} (${r.outcome})\n${r.body}`).join("\n\n")}`
      : "Отчётов закончивших исполнителей нет.",
    section("Последние записи журнала", input.journal),
    ...(input.refill
      ? [`Пополнение: в Todo ${input.refill.todo} из ${input.refill.min} (todoMin). Перенеси из Backlog самые важные по плану и приоритетам, задачи с меткой later не трогай.`]
      : []),
    ...(input.ownerReplies && input.ownerReplies.length > 0
      ? [`Владелец ответил (разбери по навыку, шаг «Ответы владельца»):\n${input.ownerReplies.map((r) => `### ${r.key} (${r.status})\n${r.body}`).join("\n\n")}`]
      : []),
    ...(input.inbox && input.inbox.length > 0
      ? [`${section("Входящие: разбери каждую — перенеси в подходящий проект доски (`paseo-tasks move KEY --project P`, ключ сменится), а если подходящего нет, оставь во входящих: её выполнит исполнитель в рабочем месте входящих", input.inbox)}`]
      : []),
    "Код читает из ответа строки `Из бэклога: <KEY> — почему` (по одной на задачу, которую ты действительно перенёс в Todo; задачу, оставшуюся в Backlog, так не называй) и последнюю строку: `Первой: <KEY> — почему` или `Первой: нет`. Первой можно назвать только задачу исполнителя из очереди (не проверку): она в Todo, без question, на ней никто не работает. Задачу In Progress не называй — она уже запущена.",
  ].join("\n\n");
}

export const REPORT_REQUEST =
  "Эстафета: ход закончился, а статус задачи не изменился. Оставь отчёт комментарием (последняя строка «Предлагаю следующим: …») и поставь статус по навыку исполнителя.";

export const VERDICT_REQUEST =
  "Эстафета: ход закончился без вердикта. Напиши комментарий в задачу, последней строкой — «Вердикт: принято», «Вердикт: вернуть» или «Вердикт: приёмка владельца — почему».";
