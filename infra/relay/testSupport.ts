import { afterEach, vi } from "vite-plus/test";
import * as NodeFS from "node:fs";
import * as NodeSqlite from "node:sqlite";
import type { D1Database } from "./types.ts";

export function createTestDb(...files: string[]): D1Database {
  const db = new NodeSqlite.DatabaseSync(":memory:");
  for (const file of files) db.exec(NodeFS.readFileSync(new URL(file, import.meta.url), "utf8"));

  function prepare(sql: string, values: NodeSqlite.SQLInputValue[] = []) {
    const statement = db.prepare(sql);
    return {
      bind: (...args: NodeSqlite.SQLInputValue[]) => prepare(sql, args),
      first: async (column?: string) => {
        const row = statement.get(...values);
        return (column ? row?.[column] : row) ?? null;
      },
      run: async () => ({ success: true, results: [], meta: statement.run(...values) }),
      all: async () => ({ success: true, results: statement.all(...values), meta: {} }),
      execute: () =>
        statement.columns().length ? statement.all(...values) : statement.run(...values),
    };
  }

  return {
    prepare,
    exec: async (sql: string) => db.exec(sql),
    batch: async (statements: ReturnType<typeof prepare>[]) => {
      db.exec("BEGIN");
      try {
        const rows = statements.map((s) => {
          const result = s.execute();
          return Array.isArray(result)
            ? { success: true, results: result, meta: {} }
            : { success: true, results: [], meta: result };
        });
        db.exec("COMMIT");
        return rows;
      } catch (error) {
        db.exec("ROLLBACK");
        throw error;
      }
    },
  } as unknown as D1Database;
}

afterEach(() => vi.unstubAllGlobals());

export function mockFetch<T extends (...args: never[]) => Promise<Response>>(handler: T) {
  const mock = vi.fn(handler);
  vi.stubGlobal("fetch", mock);
  return mock;
}
