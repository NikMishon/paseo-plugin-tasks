import type { PluginTimelineItemProps } from "@getpaseo/plugin/client";
import { useRevealedText } from "@getpaseo/plugin/client/react-native";
import { Children, type ReactElement } from "react";
import { Text } from "react-native";
import { describe, expect, it, vi } from "vitest";
import { TASK_CARD_KIND, TASK_TEXT_KIND } from "../shared/constants";
import { taskTextDataSchema, type TaskTextData } from "../shared/contract";
import { transformAssistantTaskDirectives } from "../shared/directive";

vi.mock("@getpaseo/plugin/client/react-native", () => ({
  useRevealedText: vi.fn<(text: string, phase: TaskTextData["phase"]) => string>(),
}));
vi.mock("react-native", () => ({
  Text: "Text",
  View: "View",
}));

const Markdown = () => null;

describe.each([
  { host: "with Markdown", ui: { Markdown }, renderer: Markdown },
  { host: "without Markdown", ui: {}, renderer: Text },
])("a host $host", ({ ui, renderer }) => {
  it.each(["streaming", "complete"] as const)(
    "renders the prose around the live card (%s)",
    async (phase) => {
      vi.resetModules();
      vi.doMock("@getpaseo/plugin/client/ui", () => ui);
      const { TaskTimelineTextItem } = await import("../client/timeline-card");

      const before = "**Progress** and a [link](https://paseo.sh).";
      const after = "| Check |\n| --- |\n| Passed |";
      const items = transformAssistantTaskDirectives(
        `${before}\n\n::task{key="PROD-1"}\n\n${after}`,
        phase,
      )?.items;

      expect(items?.map((item) => item.kind)).toEqual([
        TASK_TEXT_KIND,
        TASK_CARD_KIND,
        TASK_TEXT_KIND,
      ]);
      expect(items?.[1]?.data).toMatchObject({ taskKey: "PROD-1", valid: true });

      vi.mocked(useRevealedText).mockImplementation((text, phase) =>
        phase === "streaming" ? text.slice(0, -1) : text,
      );
      const rendered = [items?.[0], items?.[2]].map((item) => {
        const data = taskTextDataSchema.parse(item?.data);
        const row = TaskTimelineTextItem({
          item: { ...item, data },
          theme: { colors: { foreground: "#000" } },
        } as PluginTimelineItemProps<TaskTextData>);
        const content = Children.only(row.props.children) as ReactElement<{
          children: string;
          selectable?: boolean;
        }>;
        expect(content.type).toBe(renderer);
        if (renderer === Text) expect(content.props.selectable).toBe(true);
        return content.props.children;
      });

      expect(rendered).toEqual(
        phase === "streaming" ? [before.slice(0, -1), after.slice(0, -1)] : [before, after],
      );
    },
  );
});
