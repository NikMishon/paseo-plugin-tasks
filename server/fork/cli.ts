// Fork CLI commands (FORK.md). Connected from server/cli-runner.ts with one line.
import type { CliRunResult } from "../cli-runner";
import type { TasksApiStore } from "../domain";
import { relayStatus, setRelayPaused } from "../relay/control";
import type { RelayStatus } from "../../shared/relay-contract";

export const RELAY_HELP = `paseo-tasks relay status [--json]   state of the relay: работает / пауза / спит / нет квоты, agents at work
paseo-tasks relay pause  [--json]   no new launches; agents at work finish their turn
paseo-tasks relay resume [--json]   launches start again`;

function formatStatus(status: RelayStatus): string {
  const lines = [`Эстафета: ${status.label}`, `Работает агентов: ${status.working}`, `В очереди: ${status.queued}`];
  if (status.paused) {
    lines.push(status.source === "file" ? "Пауза из relay.json (paused: true)" : `Пауза: ${status.pausedBy ?? "?"}, ${status.pausedAt ?? "?"}`);
  }
  if (status.detail) lines.push(status.detail);
  if (status.at) lines.push(`Последний проход: ${status.at}`);
  return lines.join("\n");
}

export function runRelayCli(
  sub: string | undefined,
  wantJson: boolean,
  invokingThreadId: string | undefined,
  store: TasksApiStore,
): CliRunResult {
  const by = invokingThreadId ? `агент ${invokingThreadId}` : "владелец, CLI";
  let status: RelayStatus;
  if (sub === "status") status = relayStatus(store);
  else if (sub === "pause") status = setRelayPaused(store, true, by);
  else if (sub === "resume") status = setRelayPaused(store, false, by);
  else return { exitCode: sub ? 2 : 0, stdout: sub ? "" : RELAY_HELP, stderr: sub ? `unknown relay command "${sub}"\n${RELAY_HELP}` : undefined };
  if ((sub === "pause" || sub === "resume") && (status.state === "off" || status.state === "error")) {
    return { exitCode: 1, stdout: wantJson ? JSON.stringify(status) : "", stderr: `relay is ${status.label}: ${status.detail ?? ""}`.trim() };
  }
  return { exitCode: 0, stdout: wantJson ? JSON.stringify(status) : formatStatus(status) };
}
