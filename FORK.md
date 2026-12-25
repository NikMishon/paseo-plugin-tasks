# Fork notes

This fork (NikMishon/paseo-plugin-tasks) adds provider-quota fallback to presets on branch
`feat/quota-fallback`, on top of upstream `anh-chu/paseo-plugin-tasks` `main`. The installed
Paseo plugin tracks that branch.

## What the fork adds

- `server/provider-quota.ts`, `server/zerosub-usage.ts`: quota rules and ZeroSub account usage.
- Fork tests live in their own files (`test/quota-fallback.test.ts`, `test/provider-quota.test.ts`,
  `test/zerosub-usage.test.ts`, `test/fork-schema.test.ts`, `test/default-preset.test.ts`); upstream test files stay untouched.
- Preset fields `fallbackPresetIds`, `quotaSourceId` (store, contract, CLI `--fallback`,
  `--quota-source`, Manage → Presets).
- Permission modes for custom providers come from the provider's own mode list.
- Task panel default preset (`shared/project-presets.ts`, `server/project-presets.ts`): the project's
  auto-start preset, else the preset its tasks were last started with, else the first; the
  project's presets are listed first. There is no default (Dispatch stays off unless a preset is
  picked by hand) until the presets, the projects and, when needed, the recent presets have loaded.
  "Last started with" is recorded by `delegate` (new agent and hand-over, two lines marked
  `// fork: last preset used (FORK.md)`) in the fork's own table `fork_preset_uses`, created with
  `CREATE TABLE IF NOT EXISTS` by `server/project-presets.ts`, outside `MIGRATIONS` and
  `FORK_COLUMNS`; older dispatches come from `task_threads`. A new-worktree preset whose base
  branch the repository lacks is refused with a clear error before the worktree is created.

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
