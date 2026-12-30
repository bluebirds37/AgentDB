import type { ColumnInfo } from "./api";

/// 各引擎的标识符引用符
export const quoteOf = (kind: string) => (kind === "mysql" ? "`" : '"');

export const ident = (kind: string, n: string) => `${quoteOf(kind)}${n}${quoteOf(kind)}`;

/// PG 的非 public schema 必须限定，否则 search_path 会指到 public 上去
export function qualifiedTable(kind: string, schema: string, table: string) {
  if ((kind === "postgres" || kind === "pgvector") && schema && schema !== "public")
    return `${ident(kind, schema)}.${ident(kind, table)}`;
  return ident(kind, table);
}

export function sqlDefault(raw: string) {
  const def = raw.trim();
  return /^(current_timestamp|now\(\)|null|true|false|-?\d+(\.\d+)?)$/i.test(def)
    ? def
    : `'${def.replace(/'/g, "''")}'`;
}

export const slug = (s: string) => s.replace(/[^0-9a-zA-Z_]/g, "_");

export type ColumnDraft = {
  name: string;
  data_type: string;
  nullable: boolean;
  default: string;
  comment: string;
};

export type IndexDraft = { name: string; columns: string; unique: boolean };
export type FkDraft = {
  name: string;
  column: string;
  refTable: string;
  refColumn: string;
  onDelete: string;
  onUpdate: string;
};

export const REF_ACTIONS_MYSQL = ["RESTRICT", "CASCADE", "SET NULL", "NO ACTION"];
export const REF_ACTIONS_PG = ["RESTRICT", "CASCADE", "SET NULL", "SET DEFAULT", "NO ACTION"];
export const REF_ACTIONS = [
  { field: "onDelete", label: "ON DELETE" },
  { field: "onUpdate", label: "ON UPDATE" },
] as const;

export function autoIndexName(table: string, cols: string[]) {
  return `idx_${slug(table)}_${cols.map(slug).join("_")}`.slice(0, 60);
}
export function autoFkName(table: string, col: string) {
  return `fk_${slug(table)}_${slug(col)}`.slice(0, 60);
}

/// 按引擎拼出修改一列所需的 DDL；返回空数组表示没有可执行的变更
export function columnAlterSqls(
  kind: string,
  table: string,
  col: ColumnInfo,
  next: ColumnDraft
): string[] {
  const q = quoteOf(kind);
  const id = (n: string) => `${q}${n}${q}`;
  const t = id(table);
  const newName = next.name.trim();
  const type = next.data_type.trim();
  const renamed = !!newName && newName !== col.name;
  const target = renamed ? newName : col.name;
  const out: string[] = [];

  if (kind === "mysql") {
    const parts = [id(target), type || col.data_type];
    parts.push(next.nullable ? "NULL" : "NOT NULL");
    const def = next.default.trim();
    const origDef = (col.default ?? "").trim();
    // 读回来的默认值已经是可用的字面量形式，没改过就原样回填，避免二次加引号
    if (def) parts.push(`DEFAULT ${def === origDef ? def : sqlDefault(def)}`);
    else if (origDef) parts.push("DEFAULT NULL");
    if (col.extra) parts.push(col.extra);
    if (next.comment.trim() || col.comment)
      parts.push(`COMMENT '${next.comment.replace(/'/g, "''")}'`);
    out.push(
      `ALTER TABLE ${t} ${renamed ? "CHANGE COLUMN" : "MODIFY COLUMN"} ${id(col.name)} ${parts.join(" ")}`
    );
    return out;
  }

  // SQLite 改类型 / 约束需要整表重建，这里只做重命名，避免静默丢数据
  if (kind === "sqlite") {
    if (renamed)
      out.push(`ALTER TABLE ${t} RENAME COLUMN ${id(col.name)} TO ${id(newName)}`);
    return out;
  }

  if (renamed) out.push(`ALTER TABLE ${t} RENAME COLUMN ${id(col.name)} TO ${id(newName)}`);
  if (type && type.toUpperCase() !== col.data_type.toUpperCase())
    out.push(`ALTER TABLE ${t} ALTER COLUMN ${id(target)} TYPE ${type}`);
  if (next.nullable !== col.nullable)
    out.push(
      `ALTER TABLE ${t} ALTER COLUMN ${id(target)} ${next.nullable ? "DROP NOT NULL" : "SET NOT NULL"}`
    );
  const def = next.default.trim();
  if (def !== (col.default ?? "").trim())
    out.push(
      `ALTER TABLE ${t} ALTER COLUMN ${id(target)} ${def ? `SET DEFAULT ${sqlDefault(def)}` : "DROP DEFAULT"}`
    );
  if (next.comment !== (col.comment ?? ""))
    out.push(`COMMENT ON COLUMN ${t}.${id(target)} IS '${next.comment.replace(/'/g, "''")}'`);
  return out;
}

/// 新增一列；注释在 MySQL 写进列定义、PG 走 COMMENT ON、SQLite 没有注释
export function addColumnSqls(
  kind: string,
  schema: string,
  table: string,
  d: ColumnDraft
): string[] {
  const name = d.name.trim();
  if (!name) return [];
  const t = qualifiedTable(kind, schema, table);
  const parts = [ident(kind, name), d.data_type.trim() || "text"];
  parts.push(d.nullable ? "NULL" : "NOT NULL");
  const def = d.default.trim();
  if (def) parts.push(`DEFAULT ${sqlDefault(def)}`);
  const out = [`ALTER TABLE ${t} ADD COLUMN ${parts.join(" ")}`];
  if (kind === "mysql" && d.comment.trim())
    out.push(
      `ALTER TABLE ${t} MODIFY COLUMN ${ident(kind, name)} ${d.data_type.trim() || "text"} ${
        d.nullable ? "NULL" : "NOT NULL"
      }${def ? ` DEFAULT ${sqlDefault(def)}` : ""} COMMENT '${d.comment.replace(/'/g, "''")}'`
    );
  if ((kind === "postgres" || kind === "pgvector") && d.comment.trim())
    out.push(`COMMENT ON COLUMN ${t}.${ident(kind, name)} IS '${d.comment.replace(/'/g, "''")}'`);
  return out;
}

export function dropColumnSql(kind: string, schema: string, table: string, column: string) {
  return `ALTER TABLE ${qualifiedTable(kind, schema, table)} DROP COLUMN ${ident(kind, column)}`;
}

/// 加主键：三种引擎语法一致；SQLite 不支持后加主键，由界面禁用
export function addPrimaryKeySql(kind: string, schema: string, table: string, column: string) {
  return `ALTER TABLE ${qualifiedTable(kind, schema, table)} ADD PRIMARY KEY (${ident(kind, column)})`;
}

/// 删主键：MySQL 是 DROP PRIMARY KEY，PG 要按约束名删（名字从 list_indexes 里取）
export function dropPrimaryKeySql(
  kind: string,
  schema: string,
  table: string,
  pkIndexName?: string | null
) {
  const t = qualifiedTable(kind, schema, table);
  if (kind === "mysql") return `ALTER TABLE ${t} DROP PRIMARY KEY`;
  return `ALTER TABLE ${t} DROP CONSTRAINT ${ident(kind, pkIndexName || `${table}_pkey`)}`;
}

export function renameTableSql(kind: string, schema: string, table: string, next: string) {
  return `ALTER TABLE ${qualifiedTable(kind, schema, table)} RENAME TO ${ident(kind, next)}`;
}

export function createIndexSql(kind: string, schema: string, table: string, d: IndexDraft, cols: string[]) {
  const name = d.name.trim() || autoIndexName(table, cols);
  const list = cols.map((c) => ident(kind, c)).join(", ");
  const t = qualifiedTable(kind, schema, table);
  return `CREATE ${d.unique ? "UNIQUE " : ""}INDEX ${ident(kind, name)} ON ${t} (${list})`;
}

export function dropIndexSql(kind: string, schema: string, table: string, name: string) {
  if (kind === "mysql")
    return `ALTER TABLE ${ident(kind, table)} DROP INDEX ${ident(kind, name)}`;
  return `DROP INDEX ${qualifiedTable(kind, schema, name)}`;
}

export function addFkSql(kind: string, schema: string, table: string, d: FkDraft) {
  const name = d.name.trim() || autoFkName(table, d.column.trim());
  const acts = `${d.onDelete ? ` ON DELETE ${d.onDelete}` : ""}${
    d.onUpdate ? ` ON UPDATE ${d.onUpdate}` : ""
  }`;
  return (
    `ALTER TABLE ${qualifiedTable(kind, schema, table)} ADD CONSTRAINT ${ident(kind, name)} ` +
    `FOREIGN KEY (${ident(kind, d.column.trim())}) REFERENCES ` +
    `${qualifiedTable(kind, schema, d.refTable.trim())} (${ident(kind, d.refColumn.trim())})${acts}`
  );
}

export function dropFkSql(kind: string, schema: string, table: string, name: string) {
  const t = qualifiedTable(kind, schema, table);
  return kind === "mysql"
    ? `ALTER TABLE ${t} DROP FOREIGN KEY ${ident(kind, name)}`
    : `ALTER TABLE ${t} DROP CONSTRAINT ${ident(kind, name)}`;
}
