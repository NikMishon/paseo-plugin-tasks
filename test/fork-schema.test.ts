import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { initializeTasksSchema } from "../server/schema";
import { openTasksDatabase } from "../server/sqlite";

describe("fork schema", () => {
  it("adds the fork's preset columns without taking a migration version, and reopens cleanly", async () => {
    const dir = await mkdtemp(join(tmpdir(), "tasks-fork-schema-"));
    try {
      const first = openTasksDatabase(join(dir, "tasks.db"));
      initializeTasksSchema(first);
      const versions = first.prepare<[], { version: number }>("SELECT version FROM schema_version").all().length;
      first.close();
      const db = openTasksDatabase(join(dir, "tasks.db"));
      initializeTasksSchema(db);
      const columns = db.prepare<[], { name: string }>("PRAGMA table_info(presets)").all().map((c) => c.name);
      expect(columns).toEqual(expect.arrayContaining(["fallback_preset_ids", "quota_source_id"]));
      // Versions are positions in upstream's MIGRATIONS list; the fork adds none.
      const max = db.prepare<[], { max: number }>("SELECT MAX(version) AS max FROM schema_version").get()!.max;
      expect(max).toBe(versions);
      db.close();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
