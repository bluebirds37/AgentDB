import { useEffect, useState } from "react";
import { Eye, Loader2, Play, Save, Trash2 } from "lucide-react";
import { Modal } from "./Modal";
import { api, type ConnectionConfig, type QueryPage } from "../services/api";

/// 列的显示宽度：数值右对齐、文本靠左，和主数据网格保持一致的观感
function cellText(v: unknown) {
  if (v === null || v === undefined) return "NULL";
  if (typeof v === "object") return JSON.stringify(v);
  return String(v);
}

export function ViewDesigner({
  connection,
  database,
  schema,
  view,
  initialSql,
  onClose,
  onSaved,
}: {
  connection: ConnectionConfig;
  database: string;
  schema?: string | null;
  view?: string | null;
  initialSql?: string;
  onClose: () => void;
  onSaved: (message: string) => void;
}) {
  const editing = !!view;
  const [name, setName] = useState(view || "");
  const [body, setBody] = useState(initialSql || "");
  const [loading, setLoading] = useState(editing);
  const [busy, setBusy] = useState<"" | "preview" | "save" | "drop">("");
  const [preview, setPreview] = useState<QueryPage | null>(null);
  const [error, setError] = useState("");
  const [confirmDrop, setConfirmDrop] = useState(false);

  useEffect(() => {
    if (!editing) return;
    let alive = true;
    setLoading(true);
    api
      .getViewDefinition(connection.id, database, schema, view as string)
      .then((sql) => {
        if (!alive) return;
        setBody(sql.trim());
      })
      .catch((e) => alive && setError(String(e)))
      .finally(() => alive && setLoading(false));
    return () => {
      alive = false;
    };
  }, [connection.id, database, schema, view, editing]);

  const cleanBody = body.trim().replace(/;+\s*$/, "");

  const runPreview = async () => {
    if (!cleanBody) {
      setError("先写一段 SELECT");
      return;
    }
    setBusy("preview");
    setError("");
    setPreview(null);
    try {
      // 包一层子查询就能同时支持 MySQL / PostgreSQL / SQLite，且不改用户语句
      const res = await api.queryPage(
        connection.id,
        database,
        `SELECT * FROM (${cleanBody}) AS agentdb_view_preview LIMIT 100`,
        1,
        100
      );
      setPreview(res);
    } catch (e) {
      setError(String(e));
    } finally {
      setBusy("");
    }
  };

  const save = async () => {
    if (!name.trim()) {
      setError("视图名不能为空");
      return;
    }
    if (!cleanBody) {
      setError("先写一段 SELECT");
      return;
    }
    setBusy("save");
    setError("");
    try {
      const res = await api.saveView({
        connectionId: connection.id,
        database,
        schema,
        name: name.trim(),
        body: cleanBody,
        replace: editing,
      });
      onSaved(res.message || `已保存视图 ${name.trim()}`);
      onClose();
    } catch (e) {
      setError(String(e));
    } finally {
      setBusy("");
    }
  };

  const drop = async () => {
    if (!view) return;
    setBusy("drop");
    setError("");
    try {
      const res = await api.dropView(connection.id, database, schema, view);
      onSaved(res.message || `已删除视图 ${view}`);
      onClose();
    } catch (e) {
      setError(String(e));
      setConfirmDrop(false);
    } finally {
      setBusy("");
    }
  };

  return (
    <Modal
      title={editing ? `编辑视图 · ${view}` : "新建视图"}
      onClose={onClose}
      wide
      footer={
        <>
          {editing && (
            <button
              className="btn btn-danger"
              type="button"
              onClick={() => setConfirmDrop(true)}
              disabled={busy !== ""}
            >
              <Trash2 size={13} /> 删除视图
            </button>
          )}
          <span className="flex-1" />
          <button className="btn" type="button" onClick={onClose} disabled={busy !== ""}>
            取消
          </button>
          <button
            className="btn"
            type="button"
            onClick={() => void runPreview()}
            disabled={busy !== "" || loading || !cleanBody}
          >
            {busy === "preview" ? <Loader2 size={13} className="animate-spin" /> : <Play size={13} />}
            预览
          </button>
          <button
            className="btn btn-primary"
            type="button"
            onClick={() => void save()}
            disabled={busy !== "" || loading || !name.trim() || !cleanBody}
          >
            {busy === "save" ? <Loader2 size={13} className="animate-spin" /> : <Save size={13} />}
            {editing ? "保存" : "创建视图"}
          </button>
        </>
      }
    >
      <div className="space-y-3">
        <div className="dialog-hint" style={{ marginTop: 0 }}>
          源：{connection.name} / {database}
          {schema && (connection.kind === "postgres" || connection.kind === "pgvector")
            ? ` / ${schema}`
            : ""}
        </div>
        <label className="block">
          <span className="field-label">视图名</span>
          <input
            className="input mono mt-1"
            value={name}
            placeholder="例如 v_order_summary"
            disabled={editing}
            onChange={(e) => setName(e.target.value)}
          />
          {editing && (
            <span className="text-[11px] mt-1 block" style={{ color: "var(--text-subtle)" }}>
              改名请新建一个视图，再删掉旧的
            </span>
          )}
        </label>
        <label className="block">
          <span className="field-label">SELECT 主体</span>
          <textarea
            className="sql-editor mt-1"
            rows={10}
            value={body}
            spellCheck={false}
            placeholder={"SELECT o.id, o.status, o.amount, c.name\nFROM orders o JOIN customers c ON c.id = o.customer_id"}
            onChange={(e) => setBody(e.target.value)}
            onKeyDown={(e) => {
              if ((e.ctrlKey || e.metaKey) && e.key === "Enter") {
                e.preventDefault();
                void runPreview();
              }
            }}
          />
          <span className="text-[11px] mt-1 block" style={{ color: "var(--text-subtle)" }}>
            只写 SELECT；Ctrl + Enter 预览。保存时按引擎拼 CREATE
            {editing ? " OR REPLACE" : ""} VIEW 语句。
          </span>
        </label>

        {error && (
          <div className="error-banner" style={{ marginTop: 0 }}>
            {error}
          </div>
        )}

        {preview && (
          <div>
            <div className="flex items-center gap-2 mb-1.5">
              <Eye size={12} />
              <span className="section-title">预览</span>
              <span className="text-[11px]" style={{ color: "var(--text-subtle)" }}>
                前 {preview.rows.length} 行 · {preview.columns.length} 列 · {preview.elapsed_ms} ms
              </span>
            </div>
            <div className="view-preview-wrap">
              <table className="data-table">
                <thead>
                  <tr>
                    {preview.columns.map((c) => (
                      <th key={c}>{c}</th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {preview.rows.map((row, i) => (
                    <tr key={i}>
                      {row.map((v, j) => (
                        <td key={j} className="mono">
                          {cellText(v)}
                        </td>
                      ))}
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        )}
      </div>

      {confirmDrop && (
        <div className="modal-backdrop" onClick={() => setConfirmDrop(false)}>
          <div className="modal" onClick={(e) => e.stopPropagation()}>
            <h3 className="font-semibold mb-2">删除视图 {view}</h3>
            <p className="text-sm mb-4" style={{ color: "var(--text-muted)" }}>
              「{database}」里的视图 {view} 会被 DROP VIEW，定义一起消失，底层表的数据不受影响。
            </p>
            <div className="flex justify-end gap-2">
              <button className="btn" type="button" onClick={() => setConfirmDrop(false)}>
                取消
              </button>
              <button
                className="btn btn-danger"
                type="button"
                onClick={() => void drop()}
                disabled={busy !== ""}
              >
                删除视图
              </button>
            </div>
          </div>
        </div>
      )}
    </Modal>
  );
}
