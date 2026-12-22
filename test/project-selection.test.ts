import { QueryClient, QueryObserver } from "@tanstack/react-query";
import { expect, it, vi } from "vitest";
import { projectFilter, rememberProject } from "../client/project-selection";

const projects = [{ id: "a" }, { id: "b" }];

it("remembers manual choices by host, including All Tasks", () => {
  const reopen = (hostId: string) =>
    projectFilter({ hostId, params: {} }, undefined, projects).projectId;
  rememberProject("one", "a");
  expect(reopen("one")).toBe("a");
  expect(reopen("two")).toBeNull();
  rememberProject("two", "b");
  rememberProject("one", null);
  expect(reopen("one")).toBeNull();
  expect(reopen("two")).toBe("b");
});

it("keeps links and workspace selections independent of the main choice", () => {
  const hostId = "links";
  rememberProject(hostId, "a");
  const open = (params: Record<string, string>) =>
    projectFilter({ hostId, params }, undefined, projects).projectId;
  expect(open({ projectId: "b" })).toBe("b");
  expect(open({ taskKey: "B-1" })).toBeNull();
  expect(projectFilter(undefined, "b", projects).projectId).toBe("b");
  expect(projectFilter(undefined, undefined, projects).projectId).toBeNull();
  expect(open({})).toBe("a");
});

it.each([true, false])("waits for projects before listing on reopen (exists=%s)", async (exists) => {
  const main = { hostId: "cold", params: {} };
  rememberProject(main.hostId, "a");
  const list = vi.fn(async (_id: string | null) => []);
  const options = (data?: typeof projects) => {
    const { projectId, enabled } = projectFilter(main, undefined, data);
    return { queryKey: ["tasks", "list", projectId], enabled, queryFn: () => list(projectId) };
  };

  const pending = Promise.withResolvers<typeof projects>();
  const observer = new QueryObserver(new QueryClient(), options());
  const unsubscribe = observer.subscribe(() => {});
  expect(list).not.toHaveBeenCalled();
  pending.resolve(exists ? projects : []);
  observer.setOptions(options(await pending.promise));
  expect(list.mock.calls).toEqual([[exists ? "a" : null]]);
  unsubscribe();
});

it("unlocks the board when a failed projects request is retried", async () => {
  const main = { hostId: "failing", params: {} };
  rememberProject(main.hostId, "a");
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const fetchProjects = vi
    .fn<() => Promise<typeof projects>>()
    .mockRejectedValueOnce(new Error("offline"))
    .mockResolvedValue(projects);
  const observer = new QueryObserver(client, { queryKey: ["projects"], queryFn: fetchProjects });
  const unsubscribe = observer.subscribe(() => {});
  await vi.waitFor(() => expect(observer.getCurrentResult().isError).toBe(true));
  const failed = observer.getCurrentResult();
  expect(projectFilter(main, undefined, failed.data).enabled).toBe(false);
  await observer.refetch();
  const retried = observer.getCurrentResult();
  expect(retried.isError).toBe(false);
  expect(projectFilter(main, undefined, retried.data)).toEqual({ projectId: "a", enabled: true });
  unsubscribe();
});
