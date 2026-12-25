// The board as the relay sees it on each pass (owner 2026-12-26): every project on
// the board is in the relay unless relay.json lists projects; a project without a
// Paseo link cannot run agents, so it is left out and the owner gets one task for it.
import type { TasksApiStore } from "../domain";
import type { Project } from "../types";
import type { ChainConfig } from "./config";

export const ALL_PROJECTS = "*";

export function resolveBoard(store: TasksApiStore, chain: ChainConfig): { chain: ChainConfig; unlinked: Project[] } {
  const all = store.tasks.listProjects();
  const wanted = chain.projects.includes(ALL_PROJECTS)
    ? all
    : all.filter((p) => chain.projects.some((prefix) => prefix.toUpperCase() === p.prefix.toUpperCase()));
  const unlinked = wanted.filter((p) => !p.linkedBbProjectId);
  const linked = wanted.filter((p) => p.linkedBbProjectId);
  const fallback = chain.executors[ALL_PROJECTS];
  const executors = { ...chain.executors };
  for (const project of linked) {
    if (!executors[project.prefix] && fallback) executors[project.prefix] = fallback;
  }
  return { chain: { ...chain, projects: linked.map((p) => p.prefix), executors }, unlinked };
}
