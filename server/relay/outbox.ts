// Owner notifications (rule of 2026-12-26, design §19d). Decisions go to Telegram batched:
// at most one message per 15 minutes (several become one numbered message) and at most one
// per task until the owner answers. Automation trouble goes to one daily digest. Everything
// else is only the feed. A notifyCommand exit code 3 means "queued, will be sent".
import type { PluginDatabase } from "../sqlite";

export const NOTIFY_QUEUED = 3;
const BATCH_MS = 15 * 60_000;
const DIGEST_EVERY_MS = 24 * 3600_000;
// A held entry (a hanging permission) counts only while the decider still emits it.
const SEEN_FRESH_MS = 20 * 60_000;

export type Channel = "decision" | "digest";

interface Row {
  key: string;
  chain_id: string;
  task_key: string;
  channel: Channel;
  text: string;
  hold_minutes: number | null;
  created_at: string;
  seen_at: string;
  sent_at: string | null;
  status: string | null;
}

export function initOutbox(db: PluginDatabase): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS relay_outbox (
      key TEXT PRIMARY KEY,
      chain_id TEXT NOT NULL,
      task_key TEXT NOT NULL,
      channel TEXT NOT NULL,
      text TEXT NOT NULL,
      hold_minutes INTEGER,
      created_at TEXT NOT NULL,
      seen_at TEXT NOT NULL,
      sent_at TEXT,
      status TEXT
    );
    CREATE INDEX IF NOT EXISTS relay_outbox_pending ON relay_outbox (status, channel);
  `);
}

export function putNotice(db: PluginDatabase, notice: { key: string; chainId: string; taskKey: string; channel: Channel; text: string; holdMinutes?: number | null }, now: number): boolean {
  const at = new Date(now).toISOString();
  const inserted = db
    .prepare("INSERT OR IGNORE INTO relay_outbox (key, chain_id, task_key, channel, text, hold_minutes, created_at, seen_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)")
    .run(notice.key, notice.chainId, notice.taskKey, notice.channel, notice.text, notice.holdMinutes ?? null, at, at);
  if (inserted.changes === 0) db.prepare("UPDATE relay_outbox SET seen_at = ? WHERE key = ? AND status IS NULL").run(at, notice.key);
  return inserted.changes > 0;
}

export interface FlushDeps {
  db: PluginDatabase;
  chainId: string;
  now: number;
  send: (taskKey: string, text: string) => Promise<"sent" | "queued">;
  // Did the owner write in this task after `since`?
  ownerAnsweredSince: (taskKey: string, since: string) => boolean;
  event: (text: string, taskKey: string | null, type: "notify" | "error") => void;
}

// Sends what is due; returns when it should be called again (ms epoch) or null.
export async function flushOutbox(deps: FlushDeps): Promise<number | null> {
  const { db, chainId, now } = deps;
  const iso = (ms: number) => new Date(ms).toISOString();
  const mark = (keys: string[], status: string) => {
    const stmt = db.prepare("UPDATE relay_outbox SET status = ?, sent_at = ? WHERE key = ?");
    for (const key of keys) stmt.run(status, iso(now), key);
  };
  const lastSent = (channel: Channel): number | null => {
    const row = db.prepare<[string, string], { at: string | null }>("SELECT max(sent_at) AS at FROM relay_outbox WHERE chain_id = ? AND channel = ? AND status = 'sent'").get(chainId, channel);
    return row?.at ? Date.parse(row.at) : null;
  };
  const pending = (channel: Channel) =>
    db.prepare<[string, string], Row>("SELECT * FROM relay_outbox WHERE chain_id = ? AND channel = ? AND status IS NULL ORDER BY created_at").all(chainId, channel);
  let next: number | null = null;
  const later = (at: number) => {
    next = next === null ? at : Math.min(next, at);
  };

  // ── Decisions ──
  const decisions: Row[] = [];
  for (const row of pending("decision")) {
    const prior = db
      .prepare<[string, string], { at: string | null }>("SELECT max(sent_at) AS at FROM relay_outbox WHERE task_key = ? AND channel = 'decision' AND status = 'sent' AND key <> ?")
      .get(row.task_key, row.key);
    if (prior?.at && !deps.ownerAnsweredSince(row.task_key, prior.at)) {
      mark([row.key], "held");
      deps.event(`Владельцу не отправлено: он ещё не ответил на прошлое сообщение по ${row.task_key}.`, row.task_key, "notify");
      continue;
    }
    decisions.push(row);
  }
  if (decisions.length > 0) {
    const last = lastSent("decision");
    if (last !== null && now - last < BATCH_MS) later(last + BATCH_MS);
    else {
      const text = decisions.length === 1
        ? decisions[0]!.text
        : `Нужны ваши решения (${decisions.length}):\n${decisions.map((d, i) => `${i + 1}) ${d.text}`).join("\n")}\n\nОтвечайте, начиная с ключа задачи, например «${decisions[0]!.task_key}: да».`;
      try {
        const result = await deps.send(decisions[0]!.task_key, text);
        mark(decisions.map((d) => d.key), "sent");
        deps.event(`Владельцу${result === "queued" ? " (в очереди Telegram)" : ""}: ${decisions.length === 1 ? decisions[0]!.text : `${decisions.length} решения одним сообщением`}`, decisions.length === 1 ? decisions[0]!.task_key : null, "notify");
      } catch (error) {
        deps.event(`Сообщение владельцу не ушло, повтор на следующей сверке: ${(error as Error).message}`, null, "error");
        later(now + 5 * 60_000);
      }
    }
  }

  // ── Daily digest of automation trouble ──
  const due: Row[] = [];
  for (const row of pending("digest")) {
    if (row.hold_minutes) {
      const fresh = now - Date.parse(row.seen_at) <= SEEN_FRESH_MS;
      if (!fresh) {
        mark([row.key], "gone");
        continue;
      }
      const ripe = Date.parse(row.created_at) + row.hold_minutes * 60_000;
      if (now < ripe) {
        later(ripe);
        continue;
      }
    }
    due.push(row);
  }
  if (due.length > 0) {
    const last = lastSent("digest");
    const oldest = Date.parse(due[0]!.created_at);
    const at = Math.max(last === null ? 0 : last + DIGEST_EVERY_MS, oldest + BATCH_MS);
    if (now < at) later(at);
    else {
      const text = `Сводка сбоев автоматики (агенты продолжают сами, ответ не нужен):\n${due.map((d, i) => `${i + 1}) ${d.text}`).join("\n")}`;
      try {
        await deps.send(due[0]!.task_key, text);
        mark(due.map((d) => d.key), "sent");
        deps.event(`Сводка сбоев владельцу: ${due.length}.`, null, "notify");
      } catch (error) {
        deps.event(`Сводка сбоев не ушла, повтор позже: ${(error as Error).message}`, null, "error");
        later(now + 30 * 60_000);
      }
    }
  }
  return next;
}
