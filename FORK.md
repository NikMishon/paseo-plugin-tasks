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
