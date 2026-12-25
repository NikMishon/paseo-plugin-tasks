// Fork: epics and subtasks on the board (FORK.md, PLG-25). Subtasks show their
// epic, epics show progress of their subtasks and stand at the top of a column.
import type { PluginTheme } from "@getpaseo/plugin";
import { useRpc } from "@getpaseo/plugin/client";
import { Icon } from "@getpaseo/plugin/client/react-native";
import { useQuery } from "@tanstack/react-query";
import React, { useMemo } from "react";
import { Pressable, Text, View } from "react-native";
import { TASKS_PAGE_MAX_LIMIT } from "../shared/constants";
import {
  getTaskRpc,
  listTasksRpc,
  type Label,
  type Task,
} from "../shared/contract";
import {
  epicProgress,
  formatEpicProgress,
  isEpicTask,
  type EpicProgress,
} from "./epic-logic";

export interface EpicBoard {
  isEpic: (task: Task) => boolean;
  parentOf: (task: Task) => Task | null;
  progressOf: (task: Task) => EpicProgress | null;
}

// Parents missing from the listed tasks are fetched one by one; subtasks of
// every listed epic are fetched in full, so progress ignores board filters.
export function useEpicBoard(
  tasks: readonly Task[],
  labelById: ReadonlyMap<string, Label>,
): EpicBoard {
  const getTask = useRpc(getTaskRpc);
  const listTasks = useRpc(listTasksRpc);

  const labelName = (id: string) => labelById.get(id)?.name;
  const byId = useMemo(() => new Map(tasks.map((t) => [t.id, t])), [tasks]);
  const epicIds = tasks
    .filter((t) => isEpicTask(t, labelName))
    .map((t) => t.id);
  const missingParentIds = [
    ...new Set(
      tasks
        .map((t) => t.parentTaskId)
        .filter((id): id is string => id !== null && !byId.has(id)),
    ),
  ];

  const parentsQuery = useQuery({
    queryKey: ["tasks", "epicParents", missingParentIds.join(",")],
    queryFn: async () => {
      const results = await Promise.all(
        missingParentIds.map((taskId) => getTask({ taskId })),
      );
      return new Map(
        results
          .map((r) => r.task)
          .filter((t): t is Task => t !== null)
          .map((t) => [t.id, t]),
      );
    },
    enabled: missingParentIds.length > 0,
    refetchInterval: 10000,
  });

  const childrenQuery = useQuery({
    queryKey: ["tasks", "epicChildren", epicIds.join(",")],
    queryFn: async () =>
      new Map(
        await Promise.all(
          epicIds.map(
            async (id) =>
              [
                id,
                (await listTasks({ parentTaskId: id, limit: TASKS_PAGE_MAX_LIMIT }))
                  .tasks,
              ] as const,
          ),
        ),
      ),
    enabled: epicIds.length > 0,
    refetchInterval: 4000,
  });

  const parents = parentsQuery.data;
  const children = childrenQuery.data;
  return useMemo(() => {
    const name = (id: string) => labelById.get(id)?.name;
    return {
      isEpic: (task) => isEpicTask(task, name),
      parentOf: (task) =>
        task.parentTaskId === null
          ? null
          : byId.get(task.parentTaskId) ?? parents?.get(task.parentTaskId) ?? null,
      progressOf: (task) => {
        const list = children?.get(task.id);
        return list && list.length > 0 ? epicProgress(list, name) : null;
      },
    };
  }, [byId, children, labelById, parents]);
}

const EPIC_COLOR = "#8b5cf6";

// Next to the key of an epic.
export function EpicMark({
  task,
  epics,
  theme,
}: {
  task: Task;
  epics: EpicBoard;
  theme: PluginTheme;
}) {
  if (!epics.isEpic(task)) return null;
  return (
    <View
      accessibilityLabel="Эпик"
      style={{
        flexDirection: "row",
        alignItems: "center",
        gap: 3,
        paddingHorizontal: 5,
        paddingVertical: 1,
        borderRadius: 5,
        backgroundColor: theme.colors.surface2,
      }}
    >
      <Icon name="Layers" size={10} color={EPIC_COLOR} />
      <Text style={{ color: EPIC_COLOR, fontSize: 10, fontWeight: "700" }}>
        Эпик
      </Text>
    </View>
  );
}

// Under the title: the epic of a subtask (press opens it), or the progress of an epic.
export function EpicLine({
  task,
  epics,
  theme,
  onOpenTask,
}: {
  task: Task;
  epics: EpicBoard;
  theme: PluginTheme;
  onOpenTask: (taskKey: string) => void;
}) {
  const parent = epics.parentOf(task);
  if (parent) {
    return (
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={`Открыть эпик ${parent.key}`}
        onPress={() => onOpenTask(parent.key)}
        style={{
          flexDirection: "row",
          alignItems: "center",
          gap: 4,
          alignSelf: "flex-start",
          maxWidth: "100%",
          paddingHorizontal: 6,
          paddingVertical: 2,
          borderRadius: 6,
          backgroundColor: theme.colors.surface2,
        }}
      >
        <Icon name="Layers" size={10} color={EPIC_COLOR} />
        <Text
          numberOfLines={1}
          style={{ flexShrink: 1, color: theme.colors.foregroundMuted, fontSize: 11 }}
        >
          <Text style={{ fontWeight: "700", color: EPIC_COLOR }}>{parent.key}</Text>{" "}
          {parent.title}
        </Text>
      </Pressable>
    );
  }
  const progress = epics.isEpic(task) ? epics.progressOf(task) : null;
  if (!progress) return null;
  const share = progress.total > 0 ? progress.done / progress.total : 0;
  return (
    <View style={{ gap: 4 }}>
      <View
        style={{
          height: 4,
          borderRadius: 2,
          backgroundColor: theme.colors.surface2,
          overflow: "hidden",
        }}
      >
        <View
          style={{
            width: `${Math.round(share * 100)}%`,
            height: 4,
            backgroundColor: theme.colors.statusSuccess,
          }}
        />
      </View>
      <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11 }}>
        {formatEpicProgress(progress)}
      </Text>
    </View>
  );
}

// Toolbar toggle, remembered in settings (hideSubtasksOnBoard).
export function SubtasksToggle({
  hidden,
  onChange,
  theme,
  style,
}: {
  hidden: boolean;
  onChange: (hidden: boolean) => void;
  theme: PluginTheme;
  style: object;
}) {
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={hidden ? "Показать подзадачи" : "Скрыть подзадачи"}
      onPress={() => onChange(!hidden)}
      style={style}
    >
      <Icon
        name="ListTree"
        size={12}
        color={hidden ? theme.colors.foregroundMuted : EPIC_COLOR}
      />
      <Text
        style={{
          color: theme.colors.foreground,
          fontSize: 11,
          fontWeight: hidden ? "700" : "500",
        }}
      >
        {hidden ? "Подзадачи скрыты" : "Скрыть подзадачи"}
      </Text>
    </Pressable>
  );
}
