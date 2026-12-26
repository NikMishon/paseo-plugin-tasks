# Fork notes

This fork (NikMishon/paseo-plugin-tasks) adds provider-quota fallback to presets on branch
`feat/quota-fallback`, on top of upstream `anh-chu/paseo-plugin-tasks` `main`. The installed
Paseo plugin tracks that branch.

## What the fork adds

- `server/provider-quota.ts`, `server/zerosub-usage.ts`: quota rules and ZeroSub account usage.
- Fork tests live in their own files (`test/quota-fallback.test.ts`, `test/provider-quota.test.ts`,
  `test/zerosub-usage.test.ts`, `test/fork-schema.test.ts`); upstream test files stay untouched.
- Preset fields `fallbackPresetIds`, `quotaSourceId` (store, contract, CLI `--fallback`,
  `--quota-source`, Manage → Presets).
- Permission modes for custom providers come from the provider's own mode list.

## Relay (PLG-2, branch `feat/relay`)

The relay (design: `design/README.md`) lives in its own files: `server/relay/*`, tests in
`test/relay-*.test.ts`. It is off unless `$PASEO_HOME/plugin-data/tasks/relay.json` exists.
Its tables (`relay_runs`, `relay_chain_state`, `relay_once`, `relay_resume`, and the event feed
`relay_events`, the owner-message queue `relay_outbox` in `server/relay/outbox.ts`) are created with `CREATE TABLE IF NOT EXISTS` by `server/relay/state.ts`, outside
`MIGRATIONS` and `FORK_COLUMNS`; a column added later to an own table gets its own `ALTER TABLE`
there. Every relay launch takes its preset from `server/relay/choose.ts` (`choosePreset`), the
one place to change when presets become per role with provider by quota (design §19a). It also
remembers a provider's "usage limit" refusal for 30 minutes and sends fresh launches to another
provider's preset meanwhile (`server/relay/provider-limit.ts`, PLG-36).
relay.json `version: 2` is one board for every project (`server/relay/config.ts` reads it into one chain,
`server/relay/board.ts` resolves the projects on each pass); `version: 1` chains are still read.
Pause, resume and status live in `server/relay/control.ts` (pause state in `relay_chain_state`,
relay.json `paused` is only the default). It watches task changes by wrapping methods of the `domain` object at start-up
(`watchDomain`), so `server/domain.ts` is not edited.

**Merge points in upstream files** (keep them when merging upstream):

- `index.server.ts`: `import { startRelay } from "./server/relay";`, the `startRelay(...)` call
  right before the bridge starts, and `relay.stop();` in the cleanup. Each line is marked
  `// fork: relay (FORK.md)`.

- `server/cli-runner.ts`: `import { runRelayCli } from "./fork/cli";` and one dispatch line
  `if (cmd0 === "relay") return runRelayCli(..., (name) => getFlag(parsed, name))` right after `twoWord` — the
  `paseo-tasks relay pause|resume|status` commands and the event feed `relay event` (agents write
  `duty`/`improve`/`note` rows: the factory engineer, PLG-26) / `relay events` (read, `--since 24h`),
  `relay preset --task KEY` (the executor preset of the task's project, for the Telegram bridge's wake, PLG-39)
  (`server/fork/cli.ts`). Marked `// fork: relay (FORK.md)`.

- `client/screen.tsx`: `import { RelayControl } from "./relay-control";` and
  `<RelayControl theme={theme} compact={compact} />` first in the right group of the top toolbar —
  the «Пауза / Продолжить» button with the relay state and agents at work. Marked
  `// fork: relay (FORK.md)`. Its RPCs (`tasks.relay_status`, `tasks.relay_set_paused`) are in
  `shared/relay-contract.ts` and registered by `startRelay`, so `index.server.ts` gets no new line.

- `server/domain.ts` `delegate` (one line + import): `forkTaskWorkspace(...)` from `server/fork/workspace.ts`
  picks the workspace — a directory asked by the relay (`forkWorkspaceDirectory`: the reviewer's own copy,
  `server/fork/review-copy.ts`, design §14.1), else the card's live workspace; null → upstream creates one.
- `server/domain.ts` `delegate`: one workspace per task card. Before `paseo.workspaces.create`
  it takes the task's live workspace (`liveTaskWorkspace` from `server/fork/workspace.ts`:
  the newest non-archived workspace of the task's threads) and starts the agent there; only
  without one it creates a workspace as upstream does. Marked `// fork: one workspace per card
  (FORK.md)` on the import and the call. Upstream PR candidate. The relay starts every agent
  through `delegate`, so it has no copy of the agent-creation code.

## Epics and subtasks on the board (PLG-25, branch `feat/epic-board`)

Subtasks show on the board in their own status columns with their epic (key and title,
press opens the epic); the toolbar toggle «Скрыть подзадачи» hides them and is remembered.
An epic (label `epic`) has a mark, stands at the top of its column and shows the progress of
its subtasks: «3/7 готово · 1 в работе · 1 на проверке · 1 ждёт владельца» (waits for the
owner = label `approve`, `owner` or `question`; canceled subtasks are not counted). Needs you
is unchanged. Code: `client/epic-board.tsx` (hook `useEpicBoard`, `EpicMark`, `EpicLine`,
`SubtasksToggle`), pure helpers `client/epic-logic.ts`, tests `test/epic-board.test.ts`.
Upstream PR candidate.

**Merge points in upstream files**, each marked `// fork: epic board (FORK.md)`:

- `shared/settings.ts`: setting `hideSubtasksOnBoard` (default `false`).
- `client/screen.tsx`: the imports of `./epic-board` and `./epic-logic`; `hideSubtasks` /
  `setHideSubtasks` before `tasksQuery`, `hideSubtasks` in its query key, and
  `parentTaskId: null` sent only when subtasks are hidden (upstream always sends it);
  `useEpicBoard` before `tasksByStatus`, which goes through `pinEpics`; `<SubtasksToggle>`
  after the sort menu; `<EpicMark>` after the key and `<EpicLine>` after the title on board
  cards, `<EpicLine>` after the title in list rows.

## Schema rule

Never add fork columns to `MIGRATIONS` in `server/schema.ts`: its versions are positions in
upstream's list, so a fork entry would take the version of upstream's next migration and that
migration would be skipped on installed databases. Add them to `FORK_COLUMNS` instead (applied
idempotently after migrations).

## Pulling upstream

```bash
git fetch upstream
git checkout feat/quota-fallback
git merge upstream/main          # resolve conflicts, keep both sides
npm ci && npx tsc --noEmit
ELECTRON_RUN_AS_NODE=1 /opt/Paseo/Paseo.bin node_modules/vitest/vitest.mjs run   # node:sqlite needs Node >= 22
git push
paseo plugin update tasks --ref feat/quota-fallback
```

Merging (not rebasing) keeps the pushed branch history, so no force-push is needed.
`main` of the fork stays equal to upstream `main`.
