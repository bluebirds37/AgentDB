import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  AlertTriangle,
  Eye,
  KeyRound,
  Loader2,
  Maximize2,
  Network,
  Plus,
  RefreshCw,
  Trash2,
  X,
  ZoomIn,
  ZoomOut,
} from "lucide-react";
import {
  api,
  type ColumnInfo,
  type ConnectionConfig,
  type ForeignKeyInfo,
  type IndexInfo,
  type TableInfo,
} from "../services/api";
import { ConfirmDialog, Modal } from "./Modal";
import { TableDesigner } from "./TableDesigner";
import { TypePicker, defaultTypeOf } from "./fieldTypes";
import { FilterSelect } from "./FilterSelect";
import {
  REF_ACTIONS_MYSQL,
  REF_ACTIONS_PG,
  addColumnSqls,
  addFkSql,
  addPrimaryKeySql,
  autoFkName,
  columnAlterSqls,
  dropColumnSql,
  dropPrimaryKeySql,
  renameTableSql,
  type ColumnDraft,
  type FkDraft,
} from "../services/ddl";

const NODE_W = 248;
const HEAD_H = 32;
const ROW_H = 26;
const NODE_COLORS = [
  "#4f9cf9",
  "#f6b73c",
  "#8b6cf0",
  "#4ec9a6",
  "#e0664a",
  "#f08ab8",
  "#5ad0d6",
  "#a3c94a",
];

type ErNode = {
  name: string;
  x: number;
  y: number;
  columns: ColumnInfo[];
  indexes: IndexInfo[];
};

type ErEdge = {
  id: string;
  from: string;
  fromCol: string;
  to: string;
  toCol: string;
  name: string;
};

/// 编辑态的列：origName 有值表示库里已存在，空表示新增
type EditCol = {
  origName: string;
  name: string;
  type: string;
  nullable: boolean;
  pk: boolean;
  def: string;
  comment: string;
};

const colorOf = (name: string) => {
  let h = 0;
  for (let i = 0; i < name.length; i++) h = (h * 31 + name.charCodeAt(i)) >>> 0;
  return NODE_COLORS[h % NODE_COLORS.length];
};

const toEdit = (c: ColumnInfo): EditCol => ({
  origName: c.name,
  name: c.name,
  type: c.data_type,
  nullable: c.nullable,
  pk: c.primary_key,
  def: c.default ?? "",
  comment: c.comment ?? "",
});

const newEdit = (kind: string): EditCol => ({
  origName: "",
  name: "",
  type: defaultTypeOf(kind),
  nullable: true,
  pk: false,
  def: "",
  comment: "",
});

async function mapLimit<T, R>(items: T[], limit: number, fn: (t: T) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let next = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    for (;;) {
      const i = next++;
      if (i >= items.length) return;
      out[i] = await fn(items[i]);
    }
  });
  await Promise.all(workers);
  return out;
}

/// 按外键把表分成若干层：被引用的表在左边，引用方在右边；同层纵向排开
function autoLayout(rows: { t: TableInfo; fks: ForeignKeyInfo[]; cols: ColumnInfo[] }[]) {
  const names = rows.map((r) => r.t.name);
  const parents: Record<string, string[]> = {};
  names.forEach((n) => (parents[n] = []));
  rows.forEach((r) =>
    r.fks.forEach((f) => {
      if (parents[r.t.name]) parents[r.t.name].push(f.ref_table);
    })
  );
  const depth: Record<string, number> = {};
  const visit = (n: string, seen: Set<string>): number => {
    if (depth[n] !== undefined) return depth[n];
    if (seen.has(n)) return 0;
    seen.add(n);
    let d = 0;
    for (const p of parents[n] || []) {
      if (p !== n && parents[p]) d = Math.max(d, visit(p, seen) + 1);
    }
    seen.delete(n);
    depth[n] = d;
    return d;
  };
  names.forEach((n) => visit(n, new Set()));
  const buckets: Record<number, string[]> = {};
  names.forEach((n) => {
    const d = depth[n] || 0;
    (buckets[d] ||= []).push(n);
  });
  const heights: Record<string, number> = {};
  rows.forEach((r) => {
    heights[r.t.name] = HEAD_H + Math.max(1, r.cols.length) * ROW_H + 2;
  });
  const out: Record<string, { x: number; y: number }> = {};
  Object.keys(buckets)
    .map(Number)
    .sort((a, b) => a - b)
    .forEach((d) => {
      let y = 32;
      buckets[d].sort().forEach((n) => {
        out[n] = { x: 32 + d * 330, y };
        y += heights[n] + 36;
      });
    });
  return out;
}

export function ErDiagram({
  connection,
  database,
  schema,
  onClose,
  onChanged,
}: {
  connection: ConnectionConfig;
  database: string;
  schema?: string | null;
  onClose: () => void;
  onChanged: () => void;
}) {
  const kind = connection.kind;
  const [nodes, setNodes] = useState<Record<string, ErNode>>({});
  const [edges, setEdges] = useState<ErEdge[]>([]);
  const [loading, setLoading] = useState(true);
  const [err, setErr] = useState("");
  const [selected, setSelected] = useState<string | null>(null);
  const [edit, setEdit] = useState<EditCol[]>([]);
  const [zoom, setZoom] = useState(1);
  const [pan, setPan] = useState({ x: 24, y: 16 });
  const [panning, setPanning] = useState(false);
  const [search, setSearch] = useState("");
  const [pending, setPending] = useState<{ title: string; sqls: string[]; after?: string } | null>(null);
  const [running, setRunning] = useState(false);
  const [runErr, setRunErr] = useState("");
  const [fkDraft, setFkDraft] = useState<{ child: string; draft: FkDraft } | null>(null);
  const [linkDraft, setLinkDraft] = useState<{
    from: string;
    fromCol: string;
    x: number;
    y: number;
  } | null>(null);
  const [newTableOpen, setNewTableOpen] = useState(false);
  const [renaming, setRenaming] = useState(false);
  const [renameTo, setRenameTo] = useState("");
  const [confirmRename, setConfirmRename] = useState(false);
  const [schemaStamp, setSchemaStamp] = useState(0);

  const canvasRef = useRef<HTMLDivElement | null>(null);
  const dragRef = useRef<
    | { mode: "pan"; clientStart: { x: number; y: number }; panStart: { x: number; y: number } }
    | {
        mode: "node";
        name: string;
        clientStart: { x: number; y: number };
        nodeStart: { x: number; y: number };
      }
    | { mode: "link"; from: string; fromCol: string }
    | null
  >(null);

  const zoomRef = useRef(zoom);
  zoomRef.current = zoom;
  const panRef = useRef(pan);
  panRef.current = pan;
  const nodesRef = useRef(nodes);
  nodesRef.current = nodes;

  const load = useCallback(async () => {
    setLoading(true);
    setErr("");
    try {
      const list = (await api.listTables(connection.id, database, schema)).filter(
        (t) => t.table_type !== "VIEW" && t.table_type !== "MATERIALIZED VIEW"
      );
      const rows = await mapLimit(list, 4, async (t) => {
        const [cols, idxs, fks] = await Promise.all([
          api.listColumns(connection.id, database, t.name, schema).catch(() => [] as ColumnInfo[]),
          api.listIndexes(connection.id, database, t.name, schema).catch(() => [] as IndexInfo[]),
          api.listForeignKeys(connection.id, database, t.name, schema).catch(() => [] as ForeignKeyInfo[]),
        ]);
        return { t, cols, idxs, fks };
      });
      let saved: Record<string, { x: number; y: number }> = {};
      try {
        const raw = await api.loadDiagram(connection.id, database, schema);
        if (raw) {
          const parsed = JSON.parse(raw);
          if (parsed && typeof parsed.nodes === "object") saved = parsed.nodes;
        }
      } catch {
        /* 布局坏了就按自动排布，不阻塞画布 */
      }
      const auto = autoLayout(rows);
      const next: Record<string, ErNode> = {};
      rows.forEach(({ t, cols, idxs }) => {
        const pos = saved[t.name] || auto[t.name] || { x: 32, y: 32 };
        next[t.name] = { name: t.name, x: pos.x, y: pos.y, columns: cols, indexes: idxs };
      });
      const nextEdges: ErEdge[] = [];
      rows.forEach(({ t, fks }) =>
        fks.forEach((f) =>
          nextEdges.push({
            id: `${t.name}.${f.name}`,
            from: t.name,
            fromCol: f.column,
            to: f.ref_table,
            toCol: f.ref_column,
            name: f.name,
          })
        )
      );
      setNodes(next);
      setEdges(nextEdges);
      setSchemaStamp(Date.now());
      setSelected((cur) => (cur && next[cur] ? cur : Object.keys(next)[0] || null));
    } catch (e) {
      setErr(String(e));
    } finally {
      setLoading(false);
    }
  }, [connection.id, database, schema]);

  useEffect(() => {
    void load();
  }, [load]);

  useEffect(() => {
    const node = selected ? nodesRef.current[selected] : null;
    setEdit(node ? node.columns.map(toEdit) : []);
    setRenaming(false);
    setRenameTo(node ? node.name : "");
    // 只有换表或重新读取结构时才重置编辑态；拖节点不该清掉还没应用的输入
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selected, schemaStamp]);

  const persistLayout = useCallback(async () => {
    try {
      const layout = {
        version: 1,
        nodes: Object.fromEntries(
          Object.values(nodesRef.current).map((n) => [n.name, { x: Math.round(n.x), y: Math.round(n.y) }])
        ),
      };
      await api.saveDiagram(connection.id, database, schema, JSON.stringify(layout));
    } catch {
      /* 布局存不下来不影响编辑，下次重新排布 */
    }
  }, [connection.id, database, schema]);

  /// 节点拖动 / 画布平移 / 拉关系线共用一个 window 监听
  useEffect(() => {
    const onMove = (e: PointerEvent) => {
      const d = dragRef.current;
      if (!d) return;
      if (d.mode === "pan") {
        setPan({
          x: d.panStart.x + (e.clientX - d.clientStart.x),
          y: d.panStart.y + (e.clientY - d.clientStart.y),
        });
      } else if (d.mode === "node") {
        const dx = (e.clientX - d.clientStart.x) / zoomRef.current;
        const dy = (e.clientY - d.clientStart.y) / zoomRef.current;
        setNodes((prev) =>
          prev[d.name]
            ? { ...prev, [d.name]: { ...prev[d.name], x: d.nodeStart.x + dx, y: d.nodeStart.y + dy } }
            : prev
        );
      } else if (d.mode === "link") {
        const rect = canvasRef.current?.getBoundingClientRect();
        if (!rect) return;
        setLinkDraft({
          from: d.from,
          fromCol: d.fromCol,
          x: (e.clientX - rect.left - panRef.current.x) / zoomRef.current,
          y: (e.clientY - rect.top - panRef.current.y) / zoomRef.current,
        });
      }
    };
    const onUp = (e: PointerEvent) => {
      const d = dragRef.current;
      dragRef.current = null;
      setPanning(false);
      if (!d) return;
      if (d.mode === "node") void persistLayout();
      if (d.mode === "link") {
        setLinkDraft(null);
        const target = document.elementFromPoint(e.clientX, e.clientY) as HTMLElement | null;
        const colEl = target?.closest?.(".er-col") as HTMLElement | null;
        const table = colEl?.dataset.table;
        const col = colEl?.dataset.col;
        if (table && col && !(table === d.from && col === d.fromCol)) {
          setFkDraft({
            child: d.from,
            draft: {
              name: autoFkName(d.from, d.fromCol),
              column: d.fromCol,
              refTable: table,
              refColumn: col,
              onDelete: "",
              onUpdate: "",
            },
          });
        }
      }
    };
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
    return () => {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
    };
  }, [persistLayout]);

  /// 滚轮缩放要以光标为锚点，React 的 onWheel 是 passive，得自己挂原生监听
  useEffect(() => {
    const el = canvasRef.current;
    if (!el) return;
    const onWheel = (e: WheelEvent) => {
      e.preventDefault();
      const rect = el.getBoundingClientRect();
      const px = e.clientX - rect.left;
      const py = e.clientY - rect.top;
      const z = zoomRef.current;
      const next = Math.min(1.8, Math.max(0.35, z * (e.deltaY < 0 ? 1.1 : 1 / 1.1)));
      const p = panRef.current;
      setPan({ x: px - ((px - p.x) * next) / z, y: py - ((py - p.y) * next) / z });
      setZoom(next);
    };
    el.addEventListener("wheel", onWheel, { passive: false });
    return () => el.removeEventListener("wheel", onWheel);
  }, []);

  const pkIndexName = (name: string) =>
    (nodes[name]?.indexes || []).find((i) => i.primary)?.name || `${name}_pkey`;

  const nodeHeight = (n: ErNode) => HEAD_H + Math.max(1, n.columns.length) * ROW_H + 2;

  const edgePaths = useMemo(() => {
    return edges
      .map((e) => {
        const a = nodes[e.from];
        const b = nodes[e.to];
        if (!a || !b) return null;
        const ai = a.columns.findIndex((c) => c.name === e.fromCol);
        const bi = b.columns.findIndex((c) => c.name === e.toCol);
        if (ai < 0 || bi < 0) return null;
        const fromY = a.y + HEAD_H + ai * ROW_H + ROW_H / 2;
        const toY = b.y + HEAD_H + bi * ROW_H + ROW_H / 2;
        // 谁在左谁在右决定从哪一侧出线
        const aIsLeft = a.x + NODE_W / 2 < b.x + NODE_W / 2;
        const x1 = aIsLeft ? a.x + NODE_W : a.x;
        const x2 = aIsLeft ? b.x : b.x + NODE_W;
        const dx = Math.max(40, Math.abs(x2 - x1) / 2.2);
        const c1 = aIsLeft ? x1 + dx : x1 - dx;
        const c2 = aIsLeft ? x2 - dx : x2 + dx;
        const d = `M ${x1} ${fromY} C ${c1} ${fromY}, ${c2} ${toY}, ${x2} ${toY}`;
        return { id: e.id, d, fromX: x1, fromY, toX: x2, toY, aIsLeft };
      })
      .filter(Boolean) as {
      id: string;
      d: string;
      fromX: number;
      fromY: number;
      toX: number;
      toY: number;
      aIsLeft: boolean;
    }[];
  }, [edges, nodes]);

  const draftPath = useMemo(() => {
    if (!linkDraft) return null;
    const n = nodes[linkDraft.from];
    if (!n) return null;
    const i = n.columns.findIndex((c) => c.name === linkDraft.fromCol);
    if (i < 0) return null;
    const y = n.y + HEAD_H + i * ROW_H + ROW_H / 2;
    const x = n.x + NODE_W;
    return `M ${x} ${y} C ${x + 60} ${y}, ${linkDraft.x - 60} ${linkDraft.y}, ${linkDraft.x} ${linkDraft.y}`;
  }, [linkDraft, nodes]);

  const diffSqls = useMemo(() => {
    if (!selected || !nodes[selected]) return [];
    const node = nodes[selected];
    const out: string[] = [];
    const orig = new Map(node.columns.map((c) => [c.name, c]));
    const kept = new Set<string>();
    edit.forEach((e) => {
      if (e.origName) {
        kept.add(e.origName);
        const c = orig.get(e.origName);
        if (!c) return;
        const next: ColumnDraft = {
          name: e.name,
          data_type: e.type,
          nullable: e.nullable,
          default: e.def,
          comment: e.comment,
        };
        if (!e.name.trim()) return;
        out.push(...columnAlterSqls(kind, node.name, c, next));
        if (e.pk && !c.primary_key)
          out.push(addPrimaryKeySql(kind, schema || "", node.name, e.name.trim()));
        if (!e.pk && c.primary_key && kind !== "sqlite")
          out.push(dropPrimaryKeySql(kind, schema || "", node.name, pkIndexName(node.name)));
      } else {
        out.push(
          ...addColumnSqls(kind, schema || "", node.name, {
            name: e.name,
            data_type: e.type,
            nullable: e.nullable,
            default: e.def,
            comment: e.comment,
          })
        );
      }
    });
    node.columns.forEach((c) => {
      if (!kept.has(c.name)) out.push(dropColumnSql(kind, schema || "", node.name, c.name));
    });
    return out.filter((s) => s.trim().length > 0);
  }, [edit, nodes, selected, kind, schema]);

  const runStatements = async () => {
    if (!pending) return;
    setRunning(true);
    setRunErr("");
    try {
      for (const sql of pending.sqls) {
        await api.executeSql(connection.id, database, sql);
      }
      setPending(null);
      await load();
      onChanged();
    } catch (e) {
      setRunErr(String(e));
    } finally {
      setRunning(false);
    }
  };

  const patchEdit = (i: number, patch: Partial<EditCol>) =>
    setEdit((list) => list.map((e, idx) => (idx === i ? { ...e, ...patch } : e)));

  const fitView = () => {
    const list = Object.values(nodes);
    if (!list.length) return;
    const el = canvasRef.current;
    if (!el) return;
    const minX = Math.min(...list.map((n) => n.x));
    const minY = Math.min(...list.map((n) => n.y));
    const maxX = Math.max(...list.map((n) => n.x + NODE_W));
    const maxY = Math.max(...list.map((n) => n.y + nodeHeight(n)));
    const z = Math.min(
      1.2,
      Math.max(0.35, Math.min(el.clientWidth / (maxX - minX + 80), el.clientHeight / (maxY - minY + 80)))
    );
    setZoom(z);
    setPan({ x: 40 - minX * z, y: 40 - minY * z });
  };

  const relayout = async () => {
    const rows = Object.values(nodes).map((n) => ({
      t: { name: n.name } as TableInfo,
      fks: edges
        .filter((e) => e.from === n.name)
        .map((e) => ({
          name: e.name,
          column: e.fromCol,
          ref_table: e.to,
          ref_column: e.toCol,
        })) as ForeignKeyInfo[],
      cols: n.columns,
    }));
    const auto = autoLayout(rows);
    setNodes((prev) => {
      const next = { ...prev };
      Object.keys(next).forEach((n) => {
        next[n] = { ...next[n], ...(auto[n] || { x: 32, y: 32 }) };
      });
      return next;
    });
    setTimeout(() => void persistLayout(), 60);
  };

  const filteredNames = Object.keys(nodes)
    .filter((n) => !search.trim() || n.toLowerCase().includes(search.trim().toLowerCase()))
    .sort();

  const tableUnitText = kind === "mysql" ? "表" : "表";

  return (
    <div className="er-overlay">
      <div className="er-head">
        <Network size={16} style={{ color: "var(--accent)" }} />
        <div className="min-w-0">
          <div className="text-sm font-semibold truncate">
            ER 图 · <span className="mono">{database}</span>
            {schema && (kind === "postgres" || kind === "pgvector") ? (
              <span className="mono" style={{ color: "var(--text-subtle)" }}>
                .{schema}
              </span>
            ) : null}
          </div>
          <div className="text-[11px] truncate" style={{ color: "var(--text-subtle)" }}>
            {connection.name} · {Object.keys(nodes).length} 张{tableUnitText} · {edges.length} 条关系
            {kind === "sqlite" ? " · SQLite 不支持加主键/改列类型，界面已禁用相应操作" : ""}
          </div>
        </div>
        <span className="flex-1" />
        <div className="er-zoom">
          <button
            className="btn btn-ghost btn-icon"
            title="缩小"
            onClick={() => setZoom((z) => Math.max(0.35, z / 1.15))}
          >
            <ZoomOut size={14} />
          </button>
          <span className="text-[11px] mono" style={{ color: "var(--text-muted)" }}>
            {Math.round(zoom * 100)}%
          </span>
          <button
            className="btn btn-ghost btn-icon"
            title="放大"
            onClick={() => setZoom((z) => Math.min(1.8, z * 1.15))}
          >
            <ZoomIn size={14} />
          </button>
          <button className="btn btn-ghost btn-icon" title="适应画布" onClick={fitView}>
            <Maximize2 size={14} />
          </button>
        </div>
        <button className="btn" onClick={() => void relayout()} title="按外键关系重新排布">
          <RefreshCw size={13} /> 自动排布
        </button>
        <button className="btn" onClick={() => void load()} disabled={loading}>
          {loading ? <Loader2 size={13} className="animate-spin" /> : <RefreshCw size={13} />} 刷新
        </button>
        <button className="btn btn-ghost btn-icon" title="关闭" onClick={onClose}>
          <X size={16} />
        </button>
      </div>

      <div className="er-body">
        <div className="er-side">
          <div className="p-2 border-b" style={{ borderColor: "var(--border)" }}>
            <div className="flex items-center gap-2">
              <input
                className="input"
                style={{ padding: "4px 8px", fontSize: 11.5 }}
                placeholder="搜索表…"
                value={search}
                onChange={(e) => setSearch(e.target.value)}
              />
              <button
                className="btn btn-primary"
                style={{ padding: "4px 8px" }}
                onClick={() => setNewTableOpen(true)}
                title="新建表"
              >
                <Plus size={13} />
              </button>
            </div>
          </div>
          <div className="er-side-list">
            {filteredNames.map((n) => (
              <div
                key={n}
                className={`tree-item text-xs ${selected === n ? "active" : ""}`}
                onClick={() => setSelected(n)}
              >
                <span
                  className="flex-none"
                  style={{ width: 8, height: 8, borderRadius: 3, background: colorOf(n) }}
                />
                <span className="truncate flex-1">{n}</span>
                <span className="tag flex-none" style={{ fontSize: 9, padding: "0 4px" }}>
                  {nodes[n].columns.length}
                </span>
              </div>
            ))}
            {!filteredNames.length && !loading && (
              <div className="text-[11px] px-2 py-3" style={{ color: "var(--text-subtle)" }}>
                这个库里还没有表
              </div>
            )}
          </div>

          {selected && nodes[selected] && (
            <div className="er-side-edit">
              <div className="flex items-center gap-2 mb-2">
                {renaming ? (
                  <>
                    <input
                      className="input mono"
                      style={{ padding: "3px 7px", fontSize: 11.5 }}
                      value={renameTo}
                      onChange={(e) => setRenameTo(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.key === "Enter" && renameTo.trim()) setConfirmRename(true);
                        if (e.key === "Escape") setRenaming(false);
                      }}
                    />
                    <button
                      className="btn btn-primary"
                      style={{ padding: "3px 8px" }}
                      onClick={() => renameTo.trim() && setConfirmRename(true)}
                    >
                      改名
                    </button>
                    <button
                      className="btn btn-ghost btn-icon"
                      onClick={() => setRenaming(false)}
                      title="取消"
                    >
                      <X size={13} />
                    </button>
                  </>
                ) : (
                  <>
                    <span className="text-xs font-semibold truncate flex-1">{selected}</span>
                    <button
                      className="btn btn-ghost btn-icon"
                      title="重命名表"
                      onClick={() => {
                        setRenameTo(selected);
                        setRenaming(true);
                      }}
                    >
                      <KeyRound size={12} />
                    </button>
                  </>
                )}
              </div>

              <div className="space-y-1.5">
                {edit.map((c, i) => (
                  <div key={`${c.origName || "new"}-${i}`} className="er-edit-row">
                    <div className="flex items-center gap-1">
                      <input
                        className="input mono"
                        style={{ padding: "2px 6px", fontSize: 11, flex: 1, minWidth: 0 }}
                        placeholder="列名"
                        value={c.name}
                        onChange={(e) => patchEdit(i, { name: e.target.value })}
                      />
                      <button
                        className={`btn btn-ghost btn-icon ${c.pk ? "btn-on" : ""}`}
                        title={kind === "sqlite" ? "SQLite 不支持后加主键" : c.pk ? "主键" : "设为主键"}
                        disabled={kind === "sqlite"}
                        onClick={() => patchEdit(i, { pk: !c.pk })}
                      >
                        <KeyRound size={12} />
                      </button>
                      <button
                        className={`btn btn-ghost btn-icon ${c.nullable ? "" : "btn-on"}`}
                        title={c.nullable ? "允许为空" : "不允许为空"}
                        onClick={() => patchEdit(i, { nullable: !c.nullable })}
                      >
                        {c.nullable ? "∅" : "!"}
                      </button>
                      <button
                        className="btn btn-ghost btn-icon"
                        title={c.origName ? "标记删除该列" : "移除这一行"}
                        onClick={() => setEdit((list) => list.filter((_, idx) => idx !== i))}
                      >
                        <Trash2 size={12} />
                      </button>
                    </div>
                    <div className="flex items-center gap-1 mt-1">
                      <TypePicker
                        kind={kind}
                        value={c.type}
                        onChange={(v) => patchEdit(i, { type: v })}
                      />
                      <input
                        className="input mono"
                        style={{ padding: "2px 6px", fontSize: 10.5, flex: 1, minWidth: 0 }}
                        placeholder="默认值"
                        title="默认值"
                        value={c.def}
                        onChange={(e) => patchEdit(i, { def: e.target.value })}
                      />
                    </div>
                  </div>
                ))}
              </div>

              <div className="flex items-center gap-2 mt-2">
                <button
                  className="btn"
                  style={{ padding: "3px 8px" }}
                  onClick={() => setEdit((list) => [...list, newEdit(kind)])}
                >
                  <Plus size={12} /> 添加列
                </button>
                <span className="flex-1" />
                <button
                  className="btn"
                  style={{ padding: "3px 8px" }}
                  onClick={() => setEdit(nodes[selected].columns.map(toEdit))}
                  disabled={!diffSqls.length}
                >
                  撤销
                </button>
                <button
                  className="btn btn-primary"
                  style={{ padding: "3px 8px" }}
                  disabled={!diffSqls.length}
                  onClick={() =>
                    setPending({
                      title: `${selected} 结构变更`,
                      sqls: diffSqls,
                    })
                  }
                >
                  应用 {diffSqls.length ? `(${diffSqls.length})` : ""}
                </button>
              </div>
            </div>
          )}
        </div>

        <div
          ref={canvasRef}
          className={`er-canvas ${panning ? "panning" : ""}`}
          onPointerDown={(e) => {
            if (e.button !== 0) return;
            if (e.target !== e.currentTarget && !(e.target as HTMLElement).classList.contains("er-world")) return;
            dragRef.current = {
              mode: "pan",
              clientStart: { x: e.clientX, y: e.clientY },
              panStart: panRef.current,
            };
            setPanning(true);
          }}
        >
          {err && (
            <div className="er-empty">
              <AlertTriangle size={18} style={{ color: "var(--warn)" }} />
              <div style={{ maxWidth: 460, textAlign: "center" }}>{err}</div>
              <button className="btn" onClick={() => void load()} style={{ pointerEvents: "auto" }}>
                重新读取
              </button>
            </div>
          )}
          {!err && loading && Object.keys(nodes).length === 0 && (
            <div className="er-empty">
              <Loader2 size={18} className="animate-spin" />
              读取表结构…
            </div>
          )}
          {!err && !loading && Object.keys(nodes).length === 0 && (
            <div className="er-empty">
              <Network size={20} />
              <div>这个库里还没有表，左上「+」新建一张</div>
            </div>
          )}

          <div
            className="er-world"
            style={{ width: 6000, height: 4000, transform: `translate(${pan.x}px, ${pan.y}px) scale(${zoom})` }}
          >
            <svg className="er-edges" width={6000} height={4000}>
              {edgePaths.map((p) => (
                <g key={p.id}>
                  <path d={p.d} className="er-edge-line" />
                  <circle cx={p.fromX} cy={p.fromY} r={7} className="er-edge-badge" />
                  <text x={p.fromX} y={p.fromY + 3.5} textAnchor="middle" className="er-edge-label">
                    n
                  </text>
                  <circle cx={p.toX} cy={p.toY} r={7} className="er-edge-badge" />
                  <text x={p.toX} y={p.toY + 3.5} textAnchor="middle" className="er-edge-label">
                    1
                  </text>
                </g>
              ))}
              {draftPath && <path d={draftPath} className="er-edge-line draft" />}
            </svg>

            {Object.values(nodes).map((n) => (
              <div
                key={n.name}
                className={`er-node ${selected === n.name ? "selected" : ""}`}
                style={{ left: n.x, top: n.y, ["--er-color" as string]: colorOf(n.name) }}
                onPointerDown={(e) => e.stopPropagation()}
                onClick={() => setSelected(n.name)}
              >
                <div
                  className="er-node-head"
                  onPointerDown={(e) => {
                    if (e.button !== 0) return;
                    e.stopPropagation();
                    dragRef.current = {
                      mode: "node",
                      name: n.name,
                      clientStart: { x: e.clientX, y: e.clientY },
                      nodeStart: { x: n.x, y: n.y },
                    };
                  }}
                >
                  <span className="truncate flex-1">{n.name}</span>
                  {n.indexes.some((i) => i.unique && !i.primary) && (
                    <span className="tag" style={{ fontSize: 9, padding: "0 4px" }} title="有唯一索引">
                      U
                    </span>
                  )}
                </div>
                {n.columns.map((c) => (
                  <div
                    key={c.name}
                    className={`er-col ${c.primary_key ? "pk" : ""}`}
                    data-table={n.name}
                    data-col={c.name}
                    title={`${c.name} · ${c.data_type}${c.nullable ? "" : " · NOT NULL"}${
                      c.comment ? `\n${c.comment}` : ""
                    }`}
                  >
                    {c.primary_key ? (
                      <KeyRound size={10} className="flex-none" style={{ color: "var(--accent)" }} />
                    ) : (
                      <span className="flex-none" style={{ width: 10 }} />
                    )}
                    <span className="er-col-name">{c.name}</span>
                    <span className="er-col-type">{c.data_type}</span>
                    <span
                      className="er-handle"
                      title="从这里拖到另一张表的字段上建立外键"
                      onPointerDown={(e) => {
                        e.stopPropagation();
                        e.preventDefault();
                        dragRef.current = { mode: "link", from: n.name, fromCol: c.name };
                        setLinkDraft({ from: n.name, fromCol: c.name, x: 0, y: 0 });
                      }}
                    />
                  </div>
                ))}
                {!n.columns.length && (
                  <div className="er-col" style={{ color: "var(--text-subtle)" }}>
                    <span className="er-col-name">（没有字段）</span>
                  </div>
                )}
              </div>
            ))}
          </div>
        </div>
      </div>

      {newTableOpen && (
        <TableDesigner
          connection={connection}
          database={database}
          onClose={() => setNewTableOpen(false)}
          onCreated={(name) => {
            setNewTableOpen(false);
            void load().then(() => setSelected(name));
            onChanged();
          }}
        />
      )}

      {fkDraft && (
        <Modal
          title={`新建外键 · ${fkDraft.child}.${fkDraft.draft.column} → ${fkDraft.draft.refTable}.${fkDraft.draft.refColumn}`}
          onClose={() => setFkDraft(null)}
          footer={
            <>
              <button className="btn" onClick={() => setFkDraft(null)}>
                取消
              </button>
              <button
                className="btn btn-primary"
                onClick={() => {
                  const ddl = addFkSql(kind, schema || "", fkDraft.child, fkDraft.draft);
                  setPending({ title: "新建外键", sqls: [ddl] });
                  setFkDraft(null);
                }}
              >
                生成 DDL
              </button>
            </>
          }
        >
          <div className="space-y-3">
            <label className="block">
              <span className="field-label">约束名</span>
              <input
                className="input mono mt-1"
                value={fkDraft.draft.name}
                onChange={(e) =>
                  setFkDraft({ ...fkDraft, draft: { ...fkDraft.draft, name: e.target.value } })
                }
              />
            </label>
            <div className="grid grid-cols-2 gap-3">
              {(
                [
                  ["onDelete", "ON DELETE"],
                  ["onUpdate", "ON UPDATE"],
                ] as const
              ).map(([field, label]) => (
                <label className="block" key={field}>
                  <span className="field-label">{label}</span>
                  <FilterSelect
                    className="mt-1"
                    title={label}
                    value={fkDraft.draft[field]}
                    placeholder="数据库默认"
                    options={[
                      { value: "", label: "数据库默认" },
                      ...(kind === "mysql" ? REF_ACTIONS_MYSQL : REF_ACTIONS_PG).map((a) => ({
                        value: a,
                        label: a,
                      })),
                    ]}
                    onChange={(v) =>
                      setFkDraft({ ...fkDraft, draft: { ...fkDraft.draft, [field]: v } })
                    }
                  />
                </label>
              ))}
            </div>
            <div className="dialog-hint">
              外键加在 <span className="mono">{fkDraft.child}</span>（
              <span className="mono">{fkDraft.draft.column}</span>）上，指向{" "}
              <span className="mono">
                {fkDraft.draft.refTable}.{fkDraft.draft.refColumn}
              </span>
              ；确认后先生成 DDL，执行前还能看一眼。
            </div>
          </div>
        </Modal>
      )}

      {pending && (
        <Modal
          title={`确认执行 · ${pending.title}`}
          onClose={() => {
            if (!running) setPending(null);
          }}
          wide
          footer={
            <>
              <button className="btn" onClick={() => setPending(null)} disabled={running}>
                取消
              </button>
              <button className="btn btn-primary" onClick={() => void runStatements()} disabled={running}>
                {running ? <Loader2 size={13} className="animate-spin" /> : <Eye size={13} />} 执行{" "}
                {pending.sqls.length} 条
              </button>
            </>
          }
        >
          <div className="space-y-2">
            <div className="dialog-hint" style={{ marginTop: 0 }}>
              只改结构，不动数据；按顺序执行，第一条失败就停下并把数据库原话显示出来。
            </div>
            <pre className="sql-preview-box">
              {pending.sqls.map((s, i) => `${i + 1}. ${s}`).join(";\n")}
            </pre>
            {runErr && <div className="error-banner">{runErr}</div>}
          </div>
        </Modal>
      )}

      {confirmRename && (
        <ConfirmDialog
          title={`重命名表 ${selected}`}
          message={`「${database}」里的 ${selected} 会改名为 ${renameTo.trim()}，已有外键会跟着更新；视图里引用旧名字的查询需要自己改。`}
          confirmText="改名"
          onCancel={() => setConfirmRename(false)}
          onConfirm={() => {
            const target = renameTo.trim();
            setConfirmRename(false);
            if (!selected || !target || target === selected) return;
            setPending({
              title: `重命名 ${selected} → ${target}`,
              sqls: [renameTableSql(kind, schema || "", selected, target)],
            });
          }}
        />
      )}
    </div>
  );
}
