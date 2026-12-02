// `@types/node` 20 predates `node:sqlite` (stable in Node 24), so importing the
// built-in fails type-checking even though it runs. Only the read-only surface
// the migration preflight uses is declared here.
declare module "node:sqlite" {
  export interface DatabaseSyncOptions {
    readOnly?: boolean;
  }

  export interface StatementSync {
    all(...params: unknown[]): Record<string, unknown>[];
    get(...params: unknown[]): Record<string, unknown> | undefined;
    run(...params: unknown[]): {
      changes: number;
      lastInsertRowid: number | bigint;
    };
  }

  export class DatabaseSync {
    constructor(path: string, options?: DatabaseSyncOptions);
    prepare(sql: string): StatementSync;
    exec(sql: string): void;
    close(): void;
  }
}
