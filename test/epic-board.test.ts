import { describe, expect, it } from "vitest";
import {
  epicProgress,
  formatEpicProgress,
  isEpicTask,
  pinEpics,
} from "../client/epic-logic";

const labels: Record<string, string> = {
  l1: "epic",
  l2: "question",
  l3: "code",
  l4: "approve",
  l5: "Owner",
};
const labelName = (id: string) => labels[id];
const t = (status: string, ...labelIds: string[]) => ({ status, labelIds });

describe("epic board", () => {
  it("knows an epic by its label", () => {
    expect(isEpicTask(t("backlog", "l3", "l1"), labelName)).toBe(true);
    expect(isEpicTask(t("backlog", "l3"), labelName)).toBe(false);
    expect(isEpicTask(t("backlog", "unknown"), labelName)).toBe(false);
  });

  it("puts epics first and keeps the order of the rest", () => {
    const tasks = [
      { id: "a", epic: false },
      { id: "b", epic: true },
      { id: "c", epic: false },
      { id: "d", epic: true },
    ];
    expect(pinEpics(tasks, (x) => x.epic).map((x) => x.id)).toEqual([
      "b",
      "d",
      "a",
      "c",
    ]);
  });

  it("counts subtasks of an epic", () => {
    // The PLG-19 case: 2 done, 1 in progress, 1 in review, 1 backlog question, 1 todo.
    const progress = epicProgress(
      [
        t("backlog", "l2"),
        t("done", "l3"),
        t("done", "l3"),
        t("in_progress", "l3"),
        t("in_review", "l3"),
        t("todo"),
        t("canceled"),
      ],
      labelName,
    );
    expect(progress).toEqual({
      total: 6,
      done: 2,
      inProgress: 1,
      inReview: 1,
      owner: 1,
    });
    expect(formatEpicProgress(progress)).toBe(
      "2/6 готово · 1 в работе · 1 на проверке · 1 ждёт владельца",
    );
  });

  it("counts a task waiting for the owner once, not as in progress; done wins", () => {
    const progress = epicProgress(
      [t("in_progress", "l4"), t("on_hold", "l5"), t("done", "l2")],
      labelName,
    );
    expect(progress).toEqual({ total: 3, done: 1, inProgress: 0, inReview: 0, owner: 2 });
    expect(formatEpicProgress(progress)).toBe("1/3 готово · 2 ждёт владельца");
  });
});
