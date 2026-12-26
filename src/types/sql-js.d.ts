declare module "sql.js" {
  export interface SqlJsStatement {
    run(params?: ReadonlyArray<string | number | Uint8Array | null>): void;
    free(): boolean;
  }
  export interface SqlJsDatabase {
    run(sql: string): this;
    prepare(sql: string): SqlJsStatement;
    export(): Uint8Array;
    close(): void;
  }
  export interface SqlJsStatic {
    Database: new (data?: ArrayLike<number>) => SqlJsDatabase;
  }
  export default function initSqlJs(config?: {
    locateFile?: (file: string, prefix?: string) => string;
    wasmBinary?: ArrayBuffer | ArrayBufferLike;
  }): Promise<SqlJsStatic>;
}
