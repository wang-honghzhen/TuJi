declare module 'node:sqlite' {
  export interface StatementSync {
    run(...values: unknown[]): { changes: number; lastInsertRowid: number | bigint };
    get(...values: unknown[]): Record<string, unknown> | undefined;
    all(...values: unknown[]): Record<string, unknown>[];
    setReadBigInts?(enabled: boolean): void;
  }
  export class DatabaseSync {
    constructor(path: string, options?: { readOnly?: boolean; allowExtension?: boolean; defensive?: boolean });
    readonly isTransaction: boolean;
    exec(sql: string): void;
    prepare(sql: string): StatementSync;
    setAuthorizer?(callback: ((actionCode: number, arg1: string | null, arg2: string | null, arg3: string | null, arg4: string | null) => number) | null): void;
    close(): void;
  }
  export const constants: {
    SQLITE_OK: number;
    SQLITE_DENY: number;
    SQLITE_IGNORE: number;
    SQLITE_SELECT: number;
    SQLITE_READ: number;
    SQLITE_FUNCTION: number;
    SQLITE_RECURSIVE: number;
  };
}
