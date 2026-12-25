import { describe, expect, it, vi } from "vitest";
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

vi.mock("react-native", () => ({ Pressable: "Pressable", Text: "Text", View: "View" }));
vi.mock("@getpaseo/plugin/client/react-native", () => ({ Icon: "Icon" }));
vi.mock("@getpaseo/plugin/client", () => ({ useRpc: () => async () => ({}) }));

type Node = { type: unknown; props: Record<string, unknown> } | string | number | null;
function text(node: unknown): string {
  if (node === null || node === undefined || typeof node === "boolean") return "";
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (Array.isArray(node)) return node.map(text).join("");
  const el = node as Exclude<Node, string | number | null>;
  return text(el.props.children);
}

describe("epic board cards", () => {
  const theme = {
    colors: new Proxy({}, { get: (_t, key) => String(key) }),
  } as never;
  const epic = { id: "e", key: "PLG-19", title: "Живая доска", parentTaskId: null, status: "backlog", labelIds: ["l1"] };
  const sub = { id: "s", key: "PLG-2", title: "Эстафета", parentTaskId: "e", status: "in_review", labelIds: [] };
  const progress = { total: 6, done: 2, inProgress: 1, inReview: 1, owner: 1 };
  const epics = {
    isEpic: (t: { id: string }) => t.id === "e",
    parentOf: (t: { parentTaskId: string | null }) => (t.parentTaskId === "e" ? epic : null),
    progressOf: (t: { id: string }) => (t.id === "e" ? progress : null),
  } as never;

  it("shows the epic of a subtask and opens it on press", async () => {
    const { EpicLine, EpicMark } = await import("../client/epic-board");
    const opened: string[] = [];
    const chip = EpicLine({ task: sub as never, epics, theme, onOpenTask: (k) => opened.push(k) }) as {
      props: { onPress: () => void };
    };
    expect(text(chip)).toBe("PLG-19 Живая доска");
    chip.props.onPress();
    expect(opened).toEqual(["PLG-19"]);
    expect(EpicMark({ task: sub as never, epics, theme })).toBeNull();
  });

  it("marks an epic and shows its progress", async () => {
    const { EpicLine, EpicMark } = await import("../client/epic-board");
    expect(text(EpicMark({ task: epic as never, epics, theme }))).toBe("Эпик");
    expect(text(EpicLine({ task: epic as never, epics, theme, onOpenTask: () => {} }))).toBe(
      "2/6 готово · 1 в работе · 1 на проверке · 1 ждёт владельца",
    );
  });

  it("toggle says what it does and flips the setting", async () => {
    const { SubtasksToggle } = await import("../client/epic-board");
    const seen: boolean[] = [];
    const shown = SubtasksToggle({ hidden: false, onChange: (h) => seen.push(h), theme, style: {} }) as {
      props: { onPress: () => void };
    };
    expect(text(shown)).toBe("Скрыть подзадачи");
    shown.props.onPress();
    expect(seen).toEqual([true]);
    expect(text(SubtasksToggle({ hidden: true, onChange: () => {}, theme, style: {} }))).toBe(
      "Подзадачи скрыты",
    );
  });
});
