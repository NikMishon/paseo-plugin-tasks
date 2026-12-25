// Fork: epics and subtasks on the board (FORK.md, PLG-25). Pure helpers, kept
// free of React Native so tests can run them.

export const EPIC_LABEL = "epic";
// Labels that mean the task waits for the owner, not for an agent.
export const OWNER_LABELS: readonly string[] = ["approve", "owner", "question"];

export interface LabeledTask {
  status: string;
  labelIds: readonly string[];
}

export type LabelName = (labelId: string) => string | undefined;

function hasLabel(task: LabeledTask, labelName: LabelName, names: readonly string[]) {
  return task.labelIds.some((id) => {
    const name = labelName(id)?.trim().toLowerCase();
    return name !== undefined && names.includes(name);
  });
}

export function isEpicTask(task: LabeledTask, labelName: LabelName): boolean {
  return hasLabel(task, labelName, [EPIC_LABEL]);
}

// Epics first, the rest keep their order.
export function pinEpics<T>(tasks: readonly T[], isEpic: (task: T) => boolean): T[] {
  return [...tasks.filter(isEpic), ...tasks.filter((t) => !isEpic(t))];
}

export interface EpicProgress {
  total: number; // canceled subtasks are not counted
  done: number;
  inProgress: number;
  inReview: number;
  owner: number;
}

export function epicProgress(
  children: readonly LabeledTask[],
  labelName: LabelName,
): EpicProgress {
  const progress: EpicProgress = { total: 0, done: 0, inProgress: 0, inReview: 0, owner: 0 };
  for (const child of children) {
    if (child.status === "canceled") continue;
    progress.total += 1;
    if (child.status === "done") progress.done += 1;
    else if (hasLabel(child, labelName, OWNER_LABELS)) progress.owner += 1;
    else if (child.status === "in_progress") progress.inProgress += 1;
    else if (child.status === "in_review") progress.inReview += 1;
  }
  return progress;
}

// "3/7 готово · 1 в работе · 1 на проверке · 1 ждёт владельца"; empty parts are left out.
export function formatEpicProgress(p: EpicProgress): string {
  const parts = [`${p.done}/${p.total} готово`];
  if (p.inProgress > 0) parts.push(`${p.inProgress} в работе`);
  if (p.inReview > 0) parts.push(`${p.inReview} на проверке`);
  if (p.owner > 0) parts.push(`${p.owner} ждёт владельца`);
  return parts.join(" · ");
}
