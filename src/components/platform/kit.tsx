"use client";

import { useEffect, useId, useMemo, useState, type ReactNode } from "react";
import {
  ArrowDownRight,
  ArrowUpRight,
  ChevronLeft,
  ChevronRight,
  Download,
  Minus,
  Search,
  X,
  type LucideIcon,
} from "lucide-react";
import { downloadCsv, type Tone } from "./format";

/* ------------------------------------------------------------------ *
 * Colours (Tailwind classes kept literal so the JIT picks them up)
 * ------------------------------------------------------------------ */

export const TONES: Record<Tone, { soft: string; text: string; dot: string; stroke: string }> = {
  blue: { soft: "bg-blue-50 text-blue-700 ring-blue-600/15", text: "text-blue-600", dot: "bg-blue-500", stroke: "#2563eb" },
  green: { soft: "bg-emerald-50 text-emerald-700 ring-emerald-600/15", text: "text-emerald-600", dot: "bg-emerald-500", stroke: "#059669" },
  amber: { soft: "bg-amber-50 text-amber-800 ring-amber-600/20", text: "text-amber-600", dot: "bg-amber-500", stroke: "#d97706" },
  red: { soft: "bg-red-50 text-red-700 ring-red-600/15", text: "text-red-600", dot: "bg-red-500", stroke: "#dc2626" },
  violet: { soft: "bg-violet-50 text-violet-700 ring-violet-600/15", text: "text-violet-600", dot: "bg-violet-500", stroke: "#7c3aed" },
  slate: { soft: "bg-slate-100 text-slate-600 ring-slate-500/15", text: "text-slate-500", dot: "bg-slate-400", stroke: "#64748b" },
};

/** Status pill like the mockup: soft background, coloured dot, small caps. */
export function Pill({ tone, children }: { tone: Tone; children: ReactNode }) {
  return (
    <span
      className={`inline-flex items-center gap-1.5 whitespace-nowrap rounded-md px-2 py-1 text-[0.68rem] font-bold uppercase tracking-wide ring-1 ring-inset ${TONES[tone].soft}`}
    >
      <span className={`size-1.5 rounded-full ${TONES[tone].dot}`} aria-hidden />
      {children}
    </span>
  );
}

/* ------------------------------------------------------------------ *
 * Charts (pure SVG, responsive via viewBox)
 * ------------------------------------------------------------------ */

/**
 * SVG path through the points with a MONOTONE cubic interpolation (same
 * family as d3.curveMonotoneX): smooth, but it never overshoots the data —
 * no fake dips below zero, no exaggerated peaks.
 */
function pathFor(
  values: number[],
  w: number,
  h: number,
  pad = 2,
  scaleMax?: number,
): { line: string; area: string; flat: boolean } {
  const n = values.length;
  if (n === 0) return { line: "", area: "", flat: true };
  const max = Math.max(scaleMax ?? 0, ...values, 1);
  const min = Math.min(...values, 0);
  const flat = values.every((v) => v === values[0]);
  const span = max - min || 1;
  const pts = values.map((v, i) => {
    const x = n === 1 ? w / 2 : (i / (n - 1)) * w;
    // A constant series is drawn as a calm mid-height line, not a full block.
    const y = flat && scaleMax === undefined && v !== 0 ? h / 2 : h - pad - ((v - min) / span) * (h - pad * 2);
    return [x, y] as const;
  });
  const f = (v: number) => v.toFixed(1);
  if (n === 1) {
    const line = `M0,${f(pts[0]![1])} L${w},${f(pts[0]![1])}`;
    return { line, area: `${line} L${w},${h} L0,${h} Z`, flat: true };
  }
  // Secant slopes, then monotone tangents.
  const sec: number[] = [];
  for (let i = 0; i < n - 1; i++) sec.push((pts[i + 1]![1] - pts[i]![1]) / (pts[i + 1]![0] - pts[i]![0]));
  const tan: number[] = pts.map((_, i) => {
    if (i === 0) return sec[0]!;
    if (i === n - 1) return sec[n - 2]!;
    const s0 = sec[i - 1]!;
    const s1 = sec[i]!;
    if (s0 * s1 <= 0) return 0;
    const h0 = pts[i]![0] - pts[i - 1]![0];
    const h1 = pts[i + 1]![0] - pts[i]![0];
    const p = (s0 * h1 + s1 * h0) / (h0 + h1);
    return Math.sign(s0) * Math.min(Math.abs(s0), Math.abs(s1), 0.5 * Math.abs(p)) * 2;
  });
  let line = `M${f(pts[0]![0])},${f(pts[0]![1])}`;
  for (let i = 0; i < n - 1; i++) {
    const [x0, y0] = pts[i]!;
    const [x1, y1] = pts[i + 1]!;
    const dx = (x1 - x0) / 3;
    line += ` C${f(x0 + dx)},${f(y0 + tan[i]! * dx)} ${f(x1 - dx)},${f(y1 - tan[i + 1]! * dx)} ${f(x1)},${f(y1)}`;
  }
  const area = `${line} L${w},${h} L0,${h} Z`;
  return { line, area, flat };
}

/** Round a maximum up to a readable axis value (1, 2, 5 × 10ⁿ). */
export function niceMax(v: number): number {
  if (v <= 0) return 1;
  const p = 10 ** Math.floor(Math.log10(v));
  const m = v / p;
  return (m <= 1 ? 1 : m <= 2 ? 2 : m <= 5 ? 5 : 10) * p;
}

export function Sparkline({ values, tone, className = "h-10 w-24" }: { values: number[]; tone: Tone; className?: string }) {
  const id = useId().replace(/:/g, "");
  const { line, area, flat } = pathFor(values, 100, 32);
  const color = TONES[tone].stroke;
  return (
    <svg viewBox="0 0 100 32" preserveAspectRatio="none" className={className} aria-hidden>
      <defs>
        <linearGradient id={`sg${id}`} x1="0" x2="0" y1="0" y2="1">
          <stop offset="0%" stopColor={color} stopOpacity="0.28" />
          <stop offset="100%" stopColor={color} stopOpacity="0" />
        </linearGradient>
      </defs>
      {!flat && <path d={area} fill={`url(#sg${id})`} />}
      <path d={line} fill="none" stroke={color} strokeWidth="1.8" vectorEffect="non-scaling-stroke" strokeLinecap="round" />
    </svg>
  );
}

/** Area chart with axis labels and hover tooltip. */
export function AreaChart({
  values,
  labels,
  tone = "blue",
  format = (n: number) => String(n),
  axisFormat,
  height = 220,
}: {
  values: number[];
  labels: string[];
  tone?: Tone;
  format?: (n: number) => string;
  /** Short label for the vertical scale (defaults to `format`). */
  axisFormat?: (n: number) => string;
  height?: number;
}) {
  const id = useId().replace(/:/g, "");
  const [hover, setHover] = useState<number | null>(null);
  const W = 600;
  const H = 200;
  // Readable vertical scale (0 … nice max) shared by the curve and the axis.
  // Whole counts never get a "0,5" tick: minimum scale of 2.
  const max = niceMax(Math.max(...values, values.every(Number.isInteger) ? 2 : 0));
  const { line, area } = pathFor(values, W, H, 8, max);
  const ticks = [0, 0.5, 1].map((f) => max * f);
  const color = TONES[tone].stroke;
  const n = values.length;
  const xAt = (i: number) => (n === 1 ? W / 2 : (i / (n - 1)) * W);
  const yAt = (v: number) => H - 8 - (v / max) * (H - 16);
  const tickEvery = Math.max(1, Math.ceil(n / 6));
  return (
    <div className="relative pl-9" style={{ height }}>
      <div className="pointer-events-none absolute top-0 bottom-6 left-0 w-8">
        {ticks.map((t) => (
          <span
            key={t}
            className="absolute right-1 -translate-y-1/2 text-[0.65rem] font-medium text-slate-400 tabular-nums"
            style={{ top: `${(yAt(t) / H) * 100}%` }}
          >
            {(axisFormat ?? format)(t)}
          </span>
        ))}
      </div>
      <div className="absolute top-0 right-0 bottom-6 left-9">
        <svg
          viewBox={`0 0 ${W} ${H}`}
          preserveAspectRatio="none"
          className="size-full overflow-visible"
          onMouseLeave={() => setHover(null)}
          onMouseMove={(e) => {
            const r = e.currentTarget.getBoundingClientRect();
            const i = Math.round(((e.clientX - r.left) / r.width) * (n - 1));
            setHover(Math.max(0, Math.min(n - 1, i)));
          }}
          role="img"
          aria-label="Graphique"
        >
          <defs>
            <linearGradient id={`ag${id}`} x1="0" x2="0" y1="0" y2="1">
              <stop offset="0%" stopColor={color} stopOpacity="0.22" />
              <stop offset="100%" stopColor={color} stopOpacity="0" />
            </linearGradient>
          </defs>
          {[0, 0.5, 1].map((f) => (
            <line key={f} x1="0" x2={W} y1={H - 8 - f * (H - 16)} y2={H - 8 - f * (H - 16)} stroke="#e8edf5" strokeDasharray="4 4" vectorEffect="non-scaling-stroke" />
          ))}
          <path d={area} fill={`url(#ag${id})`} />
          <path d={line} fill="none" stroke={color} strokeWidth="2.5" vectorEffect="non-scaling-stroke" strokeLinecap="round" />
          {hover !== null && (
            <line x1={xAt(hover)} x2={xAt(hover)} y1="0" y2={H} stroke={color} strokeOpacity="0.35" vectorEffect="non-scaling-stroke" />
          )}
        </svg>
        {hover !== null && (
          <>
            <span
              className="pointer-events-none absolute size-2.5 -translate-x-1/2 -translate-y-1/2 rounded-full border-2 border-white shadow"
              style={{ left: `${(xAt(hover) / W) * 100}%`, top: `${(yAt(values[hover] ?? 0) / H) * 100}%`, background: color }}
            />
            <div
              className="pointer-events-none absolute z-10 -translate-x-1/2 -translate-y-[calc(100%+10px)] rounded-lg bg-slate-900 px-2.5 py-1.5 text-xs font-semibold whitespace-nowrap text-white shadow-lg"
              style={{ left: `${(xAt(hover) / W) * 100}%`, top: `${(yAt(values[hover] ?? 0) / H) * 100}%` }}
            >
              {labels[hover]} · {format(values[hover] ?? 0)}
            </div>
          </>
        )}
      </div>
      <div className="absolute right-0 bottom-0 left-9 flex h-5 justify-between text-[0.65rem] font-medium text-slate-400">
        {labels.map((l, i) =>
          i % tickEvery === 0 || i === n - 1 ? (
            <span key={i} className="w-0 whitespace-nowrap" style={{ marginLeft: i === 0 ? 0 : undefined }}>
              <span className={`inline-block ${i === 0 ? "" : i === n - 1 ? "-translate-x-full" : "-translate-x-1/2"}`}>{l}</span>
            </span>
          ) : (
            <span key={i} className="w-0" />
          ),
        )}
      </div>
    </div>
  );
}

/** Donut with legend. */
export function Donut({
  data,
  centerLabel,
  centerValue,
}: {
  data: { label: string; value: number; tone: Tone }[];
  centerLabel: string;
  centerValue: string;
}) {
  const total = data.reduce((s, d) => s + d.value, 0);
  const R = 42;
  const C = 2 * Math.PI * R;
  let offset = 0;
  return (
    <div className="flex flex-col items-center gap-4 sm:flex-row lg:flex-col 2xl:flex-row">
      <div className="relative size-36 shrink-0">
        <svg viewBox="0 0 100 100" className="size-full -rotate-90">
          <circle cx="50" cy="50" r={R} fill="none" stroke="#eef2f7" strokeWidth="12" />
          {total > 0 &&
            data
              .filter((d) => d.value > 0)
              .map((d) => {
                const len = (d.value / total) * C;
                const el = (
                  <circle
                    key={d.label}
                    cx="50"
                    cy="50"
                    r={R}
                    fill="none"
                    stroke={TONES[d.tone].stroke}
                    strokeWidth="12"
                    strokeDasharray={`${len} ${C - len}`}
                    strokeDashoffset={-offset}
                  />
                );
                offset += len;
                return el;
              })}
        </svg>
        <div className="absolute inset-0 flex flex-col items-center justify-center">
          <span className="text-2xl font-extrabold tabular-nums">{centerValue}</span>
          <span className="text-[0.65rem] font-semibold tracking-wide text-slate-400 uppercase">{centerLabel}</span>
        </div>
      </div>
      <ul className="w-full space-y-1.5 text-sm">
        {data.map((d) => (
          <li key={d.label} className="flex items-center justify-between gap-3">
            <span className="flex items-center gap-2 text-slate-600">
              <span className={`size-2.5 rounded-sm ${TONES[d.tone].dot}`} aria-hidden />
              {d.label}
            </span>
            <span className="font-semibold tabular-nums">
              {d.value}
              <span className="ml-1 text-xs font-medium text-slate-400">
                {total ? Math.round((d.value / total) * 100) : 0}%
              </span>
            </span>
          </li>
        ))}
      </ul>
    </div>
  );
}

/** Small vertical bars (client file: sales per day). */
export function Bars({ values, labels, tone = "blue" }: { values: number[]; labels: string[]; tone?: Tone }) {
  const max = Math.max(...values, 1);
  return (
    <div className="flex h-24 items-end gap-[3px]">
      {values.map((v, i) => (
        <div key={i} className="group relative flex h-full flex-1 items-end">
          <div
            className={`w-full rounded-t-sm ${v > 0 ? TONES[tone].dot : "bg-slate-100"}`}
            style={{ height: `${Math.max(v > 0 ? 8 : 4, (v / max) * 100)}%` }}
          />
          <span className="pointer-events-none absolute bottom-full left-1/2 z-10 mb-1 hidden -translate-x-1/2 rounded bg-slate-900 px-1.5 py-0.5 text-[0.65rem] whitespace-nowrap text-white group-hover:block">
            {labels[i]} · {v}
          </span>
        </div>
      ))}
    </div>
  );
}

/* ------------------------------------------------------------------ *
 * KPI card (icon, value, trend vs previous period, sparkline)
 * ------------------------------------------------------------------ */

export function KpiCard({
  icon: Icon,
  tone,
  label,
  value,
  changePct,
  series,
  hint,
  invert = false,
  delta,
}: {
  icon: LucideIcon;
  tone: Tone;
  label: string;
  value: string;
  changePct: number | null;
  series: number[];
  hint?: string;
  invert?: boolean;
  /** Replaces the % change with a neutral/positive count, e.g. "+2". */
  delta?: number;
}) {
  const up = (changePct ?? 0) > 0;
  const flat = changePct === null || changePct === 0;
  const good = invert ? !up : up;
  const TrendIcon = flat ? Minus : up ? ArrowUpRight : ArrowDownRight;
  return (
    <div className="rounded-2xl border border-slate-200/80 bg-white p-4 shadow-[0_1px_2px_rgb(15_23_42/0.04)] transition hover:shadow-md">
      <div className="flex items-start gap-3">
        <span className={`flex size-11 shrink-0 items-center justify-center rounded-xl ring-1 ring-inset ${TONES[tone].soft}`}>
          <Icon className="size-5" aria-hidden />
        </span>
        <div className="min-w-0">
          <p className="truncate text-[0.8rem] font-semibold text-slate-600">{label}</p>
          <p className="mt-0.5 text-2xl font-extrabold tracking-tight text-slate-900 tabular-nums">{value}</p>
        </div>
      </div>
      <div className="mt-3 flex items-end justify-between gap-2">
        <p className="text-xs font-medium text-slate-500">
          {delta !== undefined ? (
            <span className={`mr-1 inline-flex items-center font-bold ${delta > 0 ? "text-emerald-600" : "text-slate-400"}`}>
              {delta > 0 ? `+${delta.toLocaleString("fr-FR")}` : "0"}
            </span>
          ) : (
          <span
            className={`mr-1 inline-flex items-center font-bold ${
              flat ? "text-slate-400" : good ? "text-emerald-600" : "text-red-600"
            }`}
          >
            <TrendIcon className="size-3.5" aria-hidden />
            {changePct === null ? "—" : `${Math.abs(changePct).toLocaleString("fr-FR")}%`}
          </span>
          )}
          {hint ?? "vs période préc."}
        </p>
        <Sparkline values={series} tone={tone} />
      </div>
    </div>
  );
}

/* ------------------------------------------------------------------ *
 * Panel + data table (search, filters, export, pagination)
 * ------------------------------------------------------------------ */

export function Panel({
  title,
  icon: Icon,
  actions,
  children,
  className = "",
  bodyClass = "p-4 sm:p-5",
}: {
  title?: ReactNode | undefined;
  icon?: LucideIcon | undefined;
  actions?: ReactNode | undefined;
  children: ReactNode;
  className?: string;
  bodyClass?: string;
}) {
  return (
    <section className={`rounded-2xl border border-slate-200/80 bg-white shadow-[0_1px_2px_rgb(15_23_42/0.04)] ${className}`}>
      {title !== undefined && (
        <header className="flex flex-wrap items-center justify-between gap-3 border-b border-slate-100 px-4 py-3.5 sm:px-5">
          <h2 className="flex items-center gap-2.5 text-[0.95rem] font-bold text-slate-900">
            {Icon && <Icon className="size-4.5 text-slate-700" aria-hidden />}
            {title}
          </h2>
          {actions && <div className="flex flex-wrap items-center gap-2">{actions}</div>}
        </header>
      )}
      <div className={bodyClass}>{children}</div>
    </section>
  );
}

export interface Column<T> {
  key: string;
  header: string;
  cell: (row: T) => ReactNode;
  csv?: (row: T) => string | number | null | undefined;
  className?: string;
  hideBelow?: "sm" | "md" | "lg" | "xl" | "2xl";
}

const HIDE: Record<NonNullable<Column<unknown>["hideBelow"]>, string> = {
  sm: "hidden sm:table-cell",
  md: "hidden md:table-cell",
  lg: "hidden lg:table-cell",
  xl: "hidden xl:table-cell",
  "2xl": "hidden 2xl:table-cell",
};

export interface FilterDef<T> {
  key: string;
  label: string;
  options: { value: string; label: string }[];
  match: (row: T, value: string) => boolean;
}

export function DataTable<T>({
  title,
  icon,
  rows,
  columns,
  rowKey,
  searchText,
  filters = [],
  exportName,
  onRowClick,
  initialPageSize = 10,
  emptyText = "Aucune donnée.",
  query: controlledQuery,
  onQueryChange,
  headerExtra,
}: {
  title: string;
  icon?: LucideIcon | undefined;
  rows: T[];
  columns: Column<T>[];
  rowKey: (row: T) => string;
  searchText?: (row: T) => string;
  filters?: FilterDef<T>[];
  exportName?: string;
  onRowClick?: (row: T) => void;
  initialPageSize?: number;
  emptyText?: string;
  /** Controlled search (e.g. the top-bar search); uncontrolled when omitted. */
  query?: string | undefined;
  onQueryChange?: ((q: string) => void) | undefined;
  headerExtra?: ReactNode;
}) {
  const [localQuery, setLocalQuery] = useState("");
  const query = controlledQuery ?? localQuery;
  const setQuery = (q: string) => (onQueryChange ? onQueryChange(q) : setLocalQuery(q));
  const [active, setActive] = useState<Record<string, string>>({});
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState(initialPageSize);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    return rows.filter((r) => {
      if (q && searchText && !searchText(r).toLowerCase().includes(q)) return false;
      for (const f of filters) {
        const v = active[f.key];
        if (v && !f.match(r, v)) return false;
      }
      return true;
    });
  }, [rows, query, active, filters, searchText]);

  const pages = Math.max(1, Math.ceil(filtered.length / pageSize));
  const current = Math.min(page, pages);
  const slice = filtered.slice((current - 1) * pageSize, current * pageSize);
  const from = filtered.length === 0 ? 0 : (current - 1) * pageSize + 1;
  const to = Math.min(current * pageSize, filtered.length);
  const activeCount = Object.values(active).filter(Boolean).length;

  function exportCsv() {
    const cols = columns.filter((c) => c.csv);
    downloadCsv(
      `${exportName ?? "export"}-${new Date().toISOString().slice(0, 10)}.csv`,
      cols.map((c) => c.header),
      filtered.map((r) => cols.map((c) => c.csv!(r))),
    );
  }

  const pageButtons = (() => {
    const out: (number | "…")[] = [];
    for (let i = 1; i <= pages; i++) {
      if (i === 1 || i === pages || Math.abs(i - current) <= 1) out.push(i);
      else if (out[out.length - 1] !== "…") out.push("…");
    }
    return out;
  })();

  return (
    <Panel
      title={title}
      icon={icon}
      bodyClass=""
      actions={
        <>
          {headerExtra}
          {searchText && (
            <label className="relative">
              <Search className="pointer-events-none absolute top-1/2 left-2.5 size-4 -translate-y-1/2 text-slate-400" aria-hidden />
              <input
                value={query}
                onChange={(e) => {
                  setQuery(e.target.value);
                  setPage(1);
                }}
                placeholder="Rechercher…"
                className="h-9 w-44 rounded-lg border border-slate-200 bg-white pr-7 pl-8 text-sm outline-none placeholder:text-slate-400 focus:border-blue-500 focus:ring-2 focus:ring-blue-500/15 sm:w-52"
              />
              {query && (
                <button type="button" onClick={() => setQuery("")} className="absolute top-1/2 right-1.5 -translate-y-1/2 rounded p-0.5 text-slate-400 hover:text-slate-700" aria-label="Effacer">
                  <X className="size-3.5" />
                </button>
              )}
            </label>
          )}
          {filters.map((f) => (
            <select
              key={f.key}
              value={active[f.key] ?? ""}
              onChange={(e) => {
                setActive((a) => ({ ...a, [f.key]: e.target.value }));
                setPage(1);
              }}
              className={`h-9 rounded-lg border bg-white px-2.5 text-sm font-medium outline-none focus:ring-2 focus:ring-blue-500/15 ${
                active[f.key] ? "border-blue-500 text-blue-700" : "border-slate-200 text-slate-700"
              }`}
              aria-label={f.label}
            >
              <option value="">{f.label} : tous</option>
              {f.options.map((o) => (
                <option key={o.value} value={o.value}>
                  {o.label}
                </option>
              ))}
            </select>
          ))}
          {activeCount > 0 && (
            <button type="button" onClick={() => setActive({})} className="h-9 rounded-lg px-2 text-sm font-semibold text-slate-500 hover:text-slate-900">
              Réinitialiser
            </button>
          )}
          {exportName && (
            <button
              type="button"
              onClick={exportCsv}
              className="inline-flex h-9 items-center gap-1.5 rounded-lg bg-blue-600 px-3.5 text-sm font-semibold text-white shadow-sm hover:bg-blue-700"
            >
              <Download className="size-4" aria-hidden />
              Exporter
            </button>
          )}
        </>
      }
    >
      <div className="overflow-x-auto">
        <table className="w-full min-w-[520px] text-left text-sm">
          <thead>
            <tr className="bg-blue-50/70 text-[0.8rem] font-bold text-slate-800">
              {columns.map((c) => (
                <th key={c.key} className={`whitespace-nowrap px-4 py-3 first:pl-5 last:pr-5 ${c.hideBelow ? HIDE[c.hideBelow] : ""} ${c.className ?? ""}`}>
                  {c.header}
                </th>
              ))}
            </tr>
          </thead>
          <tbody className="divide-y divide-slate-100">
            {slice.map((r) => (
              <tr
                key={rowKey(r)}
                onClick={onRowClick ? () => onRowClick(r) : undefined}
                className={onRowClick ? "cursor-pointer transition-colors hover:bg-slate-50" : ""}
              >
                {columns.map((c) => (
                  <td key={c.key} className={`px-4 py-3 align-middle first:pl-5 last:pr-5 ${c.hideBelow ? HIDE[c.hideBelow] : ""} ${c.className ?? ""}`}>
                    {c.cell(r)}
                  </td>
                ))}
              </tr>
            ))}
            {slice.length === 0 && (
              <tr>
                <td colSpan={columns.length} className="px-5 py-12 text-center text-sm text-slate-500">
                  {emptyText}
                </td>
              </tr>
            )}
          </tbody>
        </table>
      </div>
      <footer className="flex flex-wrap items-center justify-between gap-3 border-t border-slate-100 px-4 py-3 text-sm text-slate-600 sm:px-5">
        <span>
          Affichage {from} à {to} sur {filtered.length} entrée{filtered.length > 1 ? "s" : ""}
        </span>
        <div className="flex items-center gap-1">
          <button type="button" disabled={current <= 1} onClick={() => setPage(current - 1)} className="rounded-md p-1.5 hover:bg-slate-100 disabled:opacity-30" aria-label="Page précédente">
            <ChevronLeft className="size-4" />
          </button>
          {pageButtons.map((p, i) =>
            p === "…" ? (
              <span key={`e${i}`} className="px-1.5 text-slate-400">…</span>
            ) : (
              <button
                key={p}
                type="button"
                onClick={() => setPage(p)}
                className={`min-w-8 rounded-md px-2 py-1 text-sm font-semibold ${
                  p === current ? "bg-blue-600 text-white shadow-sm" : "text-slate-700 hover:bg-slate-100"
                }`}
              >
                {p}
              </button>
            ),
          )}
          <button type="button" disabled={current >= pages} onClick={() => setPage(current + 1)} className="rounded-md p-1.5 hover:bg-slate-100 disabled:opacity-30" aria-label="Page suivante">
            <ChevronRight className="size-4" />
          </button>
        </div>
        <label className="flex items-center gap-2">
          Lignes par page
          <select
            value={pageSize}
            onChange={(e) => {
              setPageSize(Number(e.target.value));
              setPage(1);
            }}
            className="h-8 rounded-md border border-slate-200 bg-white px-2 text-sm font-semibold"
          >
            {[5, 10, 25, 50].map((n) => (
              <option key={n} value={n}>
                {n}
              </option>
            ))}
          </select>
        </label>
      </footer>
    </Panel>
  );
}

/* ------------------------------------------------------------------ *
 * Small controls
 * ------------------------------------------------------------------ */

export function Btn({
  children,
  variant = "primary",
  className = "",
  loading,
  ...rest
}: React.ButtonHTMLAttributes<HTMLButtonElement> & { variant?: "primary" | "outline" | "ghost" | "danger" | "success"; loading?: boolean }) {
  const v = {
    primary: "bg-blue-600 text-white hover:bg-blue-700 shadow-sm",
    outline: "border border-slate-200 bg-white text-slate-800 hover:bg-slate-50",
    ghost: "text-slate-600 hover:bg-slate-100 hover:text-slate-900",
    danger: "bg-red-600 text-white hover:bg-red-700",
    success: "bg-emerald-600 text-white hover:bg-emerald-700 shadow-sm",
  }[variant];
  return (
    <button
      type="button"
      {...rest}
      disabled={rest.disabled || loading}
      className={`inline-flex h-9 items-center justify-center gap-1.5 rounded-lg px-3.5 text-sm font-semibold transition disabled:cursor-not-allowed disabled:opacity-50 ${v} ${className}`}
    >
      {loading && <span className="size-3.5 animate-spin rounded-full border-2 border-current border-t-transparent" aria-hidden />}
      {children}
    </button>
  );
}

export const inputCls =
  "h-10 w-full rounded-lg border border-slate-200 bg-white px-3 text-sm outline-none placeholder:text-slate-400 focus:border-blue-500 focus:ring-2 focus:ring-blue-500/15";

export function FormField({ label, children, hint }: { label: string; children: ReactNode; hint?: string | undefined }) {
  return (
    <label className="block">
      <span className="mb-1 block text-xs font-semibold text-slate-600">{label}</span>
      {children}
      {hint && <span className="mt-1 block text-[0.7rem] text-slate-400">{hint}</span>}
    </label>
  );
}

export function ErrorNote({ text }: { text?: string | null | undefined }) {
  if (!text) return null;
  return <p className="rounded-lg bg-red-50 px-3 py-2 text-sm font-medium text-red-700" role="alert">{text}</p>;
}

/** Centered modal (used for "record a payment / new task" from list views). */
export function Modal({ title, onClose, children }: { title: string; onClose: () => void; children: ReactNode }) {
  useEffect(() => {
    const k = (e: KeyboardEvent) => e.key === "Escape" && onClose();
    window.addEventListener("keydown", k);
    return () => window.removeEventListener("keydown", k);
  }, [onClose]);
  return (
    <div className="fixed inset-0 z-[60] flex items-end justify-center bg-slate-900/40 p-0 backdrop-blur-[2px] sm:items-center sm:p-4" onClick={onClose}>
      <div
        role="dialog"
        aria-modal="true"
        aria-label={title}
        className="max-h-[92vh] w-full max-w-lg overflow-y-auto rounded-t-2xl bg-white shadow-2xl sm:rounded-2xl"
        onClick={(e) => e.stopPropagation()}
      >
        <header className="sticky top-0 flex items-center justify-between border-b border-slate-100 bg-white px-5 py-4">
          <h3 className="font-bold text-slate-900">{title}</h3>
          <button type="button" onClick={onClose} className="rounded-lg p-1.5 text-slate-400 hover:bg-slate-100 hover:text-slate-700" aria-label="Fermer">
            <X className="size-5" />
          </button>
        </header>
        <div className="p-5">{children}</div>
      </div>
    </div>
  );
}
