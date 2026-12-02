import type { ChartConfiguration } from "chart.js";
import { AXIS_SIDES, CHART_KINDS, DATE_UNITS, ISO_DATE, LEGEND_ALIGNS, LEGEND_SIDES, STEPS } from "../engine/spec.ts";
import type { AxisId, AxisSpec, ChartKind, ChartSpec, Series } from "../engine/spec.ts";
import { applyAxis, legendPlace } from "../engine/config.ts";
import { isObj, isOneOf } from "../engine/guards.ts";
import { LAYOUTS } from "./table.ts";
import type { Layout } from "./table.ts";

/** Where a table-backed block finds its numbers; labels and series come from the table. */
export type TableRef = {
  layout: Layout;
  select?: string[];
  fill?: boolean;
} & (
  | {
    id: string;
    /** Note holding the table, as a link path. Absent means the note the block sits in. */
    file?: string;
  }
  | {
    /** A CSV file, as a vault path or file name. */
    csv: string;
  }
);

export interface ParsedBlock {
  spec: ChartSpec;
  /** Any CSS width from the block, for the host element. */
  width?: string;
  /** Set when the block names a table with id: or a file with csv:. The spec then has no labels or series yet. */
  table?: TableRef;
}

/** A block that goes straight to Chart.js because it has no labels-and-series shape. */
export interface RawBlock {
  config: ChartConfiguration;
  width?: string;
}

export type ParseResult = { ok: true; value: ParsedBlock | RawBlock } | { ok: false; error: string };

const KIND_LIST = "bar, line, pie, doughnut, radar, polarArea, scatter or sankey";

/** Every key the parser reads; any other key in a block is ignored. */
export const BLOCK_KEYS: readonly string[] = [
  "type", "labels", "series", "indexAxis", "stacked", "fill", "tension",
  "beginAtZero", "xTitle", "yTitle", "legend", "legendPosition", "width", "height",
  "id", "file", "csv", "layout", "select", "labelColors",
  "xMin", "xMax", "xReverse", "xDisplay", "xTickDisplay", "xTickPadding",
  "yMin", "yMax", "yReverse", "yDisplay", "yTickDisplay", "yTickPadding",
  "rMin", "rMax", "spanGaps", "title", "valueLabels", "xLine", "yLine", "average",
  "bestFit", "bestFitTitle", "bestFitNumber", "cumulative", "time", "xPosition", "yPosition", "legendAlign",
];

function legendAlign(input: Record<string, unknown>): (typeof LEGEND_ALIGNS)[number] | undefined {
  const align = input["legendAlign"];
  return isOneOf(LEGEND_ALIGNS, align) ? align : undefined;
}

function fail(error: string): ParseResult {
  return { ok: false, error };
}

// YAML reads an unquoted 2024-01-05 as a Date in some parsers, and a bare 2024 as a number.
function label(v: unknown): string | undefined {
  if (typeof v === "string") return v;
  if (typeof v === "number" || typeof v === "boolean") return String(v);
  if (v instanceof Date) return v.toISOString().slice(0, 10);
  return undefined;
}

// A series is named the way the note names it, so a block with several finds
// the one meant without counting
function seriesName(raw: unknown, index: number): string {
  const title = isObj(raw) ? label(raw["title"]) : undefined;
  return title ? `Series "${title}"` : `Series ${index + 1}`;
}

const YAML_HINTS: Record<string, string> = {
  TAB_AS_INDENT: "Indent with spaces, not tabs.",
  DUPLICATE_KEY: "A key appears twice.",
  // What the parser reports for type:bar, a colon with no space after it
  MULTILINE_IMPLICIT_KEY: "Check for a missing space after a colon, as in type: bar.",
};

/**
 * A block Obsidian's YAML parser rejects, in words a note writer can act on.
 * The parser's own message names YAML internals and ends in a code excerpt an
 * error box would run together, so only its line and error code are used.
 */
export function yamlError(e: unknown): string {
  const err = isObj(e) ? e : {};
  const at = Array.isArray(err["linePos"]) ? (err["linePos"] as unknown[])[0] : undefined;
  const line = isObj(at) && typeof at["line"] === "number" ? at["line"] : undefined;
  const code = typeof err["code"] === "string" ? err["code"] : "";
  const hint = YAML_HINTS[code] ?? "Look for an unclosed bracket, a missing space after a colon, or uneven indentation.";
  return `The block's formatting is broken${line === undefined ? "" : ` near line ${line}`}. ${hint}`;
}

function bool(v: unknown): boolean | undefined {
  return typeof v === "boolean" ? v : undefined;
}

function num(v: unknown): number | undefined {
  return typeof v === "number" && Number.isFinite(v) ? v : undefined;
}

// Charts reads these as xMin, yReverse, rMax and so on, one flat key per axis.
// A category axis takes a label as its bound, which YAML may have read as a date.
// A string back is the error for a side the axis can't take.
function parseAxis(input: Record<string, unknown>, id: AxisId): AxisSpec | string | undefined {
  const bound = (v: unknown): number | string | undefined => id === "r" ? num(v) : num(v) ?? label(v);
  const axis: AxisSpec = {};
  const min = bound(input[`${id}Min`]);
  const max = bound(input[`${id}Max`]);
  if (min !== undefined) axis.min = min;
  if (max !== undefined) axis.max = max;
  if (id !== "r") {
    const reverse = bool(input[`${id}Reverse`]);
    const display = bool(input[`${id}Display`]);
    const ticks = bool(input[`${id}TickDisplay`]);
    const padding = num(input[`${id}TickPadding`]);
    if (reverse !== undefined) axis.reverse = reverse;
    if (display !== undefined) axis.display = display;
    if (ticks !== undefined) axis.ticks = ticks;
    if (padding !== undefined) axis.tickPadding = padding;
    const sides = AXIS_SIDES[id];
    const side = input[`${id}Position`];
    if (side !== undefined) {
      if (!isOneOf(sides, side)) return `${id}Position must be ${sides.join(" or ")}, not ${JSON.stringify(side)}.`;
      axis.position = side;
    }
  }
  return Object.keys(axis).length > 0 ? axis : undefined;
}

// Radar shapes read as areas, so they fill unless the block says not to,
// while a line fills only when asked
export function seriesFill(kind: ChartKind, fill: boolean | undefined): boolean | undefined {
  if (kind === "radar") return fill ?? true;
  return kind === "line" && fill ? true : undefined;
}

function parseSeries(raw: unknown, index: number, kind: ChartKind, fill: boolean | undefined): Series | string {
  if (!isObj(raw)) return `Series ${index + 1} must have a title and data.`;
  const data = raw["data"];
  if (!Array.isArray(data)) return `${seriesName(raw, index)} needs a data list, like data: [1, 2, 3].`;
  const values: (number | null)[] = [];
  for (const v of data) {
    if (typeof v === "number") values.push(v);
    else if (v === null || v === undefined) values.push(null);
    else return `${seriesName(raw, index)} has a value that is not a number: ${JSON.stringify(v)}.`;
  }
  const title = label(raw["title"]);
  const series: Series = { name: title ?? `Series ${index + 1}`, values };
  const f = seriesFill(kind, fill);
  if (f !== undefined) series.fill = f;
  // Charts hands a series' other keys to Chart.js, so these keep its spelling
  const stepped = raw["stepped"];
  if (kind === "line" && stepped !== undefined) {
    if (typeof stepped !== "boolean" && !isOneOf(STEPS, stepped)) {
      return `Series ${index + 1}: stepped must be true, false, before, after or middle, not ${JSON.stringify(stepped)}.`;
    }
    if (stepped !== false) series.stepped = stepped;
  }
  if ((kind === "bar" || kind === "line" || kind === "radar") && bool(raw["hidden"]) === true) series.hidden = true;
  const radius = num(raw["pointRadius"]);
  if ((kind === "line" || kind === "radar") && radius !== undefined && radius >= 0) series.pointRadius = radius;
  return series;
}

function tableSource(input: Record<string, unknown>): { id: string; file?: string } | { csv: string } | string {
  if (input["csv"] !== undefined) {
    if (input["id"] !== undefined || input["file"] !== undefined) return "Use either csv or id, not both. csv reads a CSV file; id reads a table in a note, with file naming the note when it is another one.";
    const csv = typeof input["csv"] === "string" ? input["csv"].trim().replace(/^\[\[(.*)\]\]$/, "$1").trim() : "";
    return csv ? { csv } : "csv must name a CSV file in the vault, like csv: data/reading.csv.";
  }
  const id = typeof input["id"] === "string" ? input["id"].trim().replace(/^\^/, "") : "";
  if (!id) return "id must be the block id of a table, like id: sales.";
  return typeof input["file"] === "string" && input["file"].trim() ? { id, file: input["file"].trim() } : { id };
}

function parseTableRef(input: Record<string, unknown>, fill: boolean | undefined): TableRef | string {
  const source = tableSource(input);
  if (typeof source === "string") return source;
  const layout = input["layout"] ?? "columns";
  if (!isOneOf(LAYOUTS, layout)) return `layout must be rows or columns, not ${JSON.stringify(layout)}.`;
  const ref: TableRef = { ...source, layout };
  if (fill !== undefined) ref.fill = fill;
  const select = input["select"];
  if (select !== undefined) {
    const names = (Array.isArray(select) ? select : [select]).map(label);
    if (names.some((n) => n === undefined)) return "select must be a list of row or column names, like select: [Data2].";
    ref.select = names as string[];
  }
  return ref;
}

function blockWidth(input: Record<string, unknown>): string | undefined {
  if (typeof input["width"] === "string") return input["width"];
  if (typeof input["width"] === "number") return `${input["width"]}px`;
  return undefined;
}

// Charts writes a sankey as rows of [from, flow, to] under the first series,
// with priority, colorFrom and colorTo as maps from node name. The shape has
// no labels or per-label values, so it becomes a Chart.js config directly.
function parseSankey(input: Record<string, unknown>): ParseResult {
  const series = input["series"];
  const first: unknown = Array.isArray(series) ? series[0] : undefined;
  if (!isObj(first) || !Array.isArray(first["data"]) || first["data"].length === 0) {
    return fail("A sankey block needs series with rows of [from, flow, to], like data: [[Oil, 15, Energy]].");
  }
  const data: { from: string; to: string; flow: number }[] = [];
  for (const row of first["data"] as unknown[]) {
    const [from, flow, to] = Array.isArray(row) ? row as unknown[] : [];
    const a = label(from);
    const b = label(to);
    if (a === undefined || b === undefined || typeof flow !== "number" || !Number.isFinite(flow)) {
      return fail(`A sankey row must be [from, flow, to] with a number for the flow: ${JSON.stringify(row)}.`);
    }
    data.push({ from: a, to: b, flow });
  }
  const dataset: Record<string, unknown> = { data };
  for (const key of ["priority", "colorFrom", "colorTo"]) {
    const map = first[key];
    if (isObj(map)) dataset[key] = map;
  }
  const title = label(input["title"]);
  const options = title ? { plugins: { title: { display: true, text: title } } } : {};
  const config = { type: "sankey", data: { datasets: [dataset] }, options } as unknown as ChartConfiguration;
  const width = blockWidth(input);
  return { ok: true, value: width ? { config, width } : { config } };
}

// Charts hands a scatter series' data to Chart.js as it is, so a point is
// {x, y}, and Chart.js reads an [x, y] pair the same. Points share no labels,
// so the block becomes a Chart.js config directly, as a sankey does.
function parseScatter(input: Record<string, unknown>): ParseResult {
  const rawSeries = input["series"];
  if (!Array.isArray(rawSeries) || rawSeries.length === 0) {
    return fail("A scatter block needs series, each with a title and data of points, like data: [{x: 1, y: 2}].");
  }
  const datasets: Record<string, unknown>[] = [];
  for (const [i, raw] of (rawSeries as unknown[]).entries()) {
    if (!isObj(raw) || !Array.isArray(raw["data"])) {
      return fail(`${seriesName(raw, i)} needs a data list of points, like data: [{x: 1, y: 2}, {x: 3, y: 5}].`);
    }
    const data: { x: number; y: number }[] = [];
    for (const point of raw["data"] as unknown[]) {
      const [x, y] = Array.isArray(point) ? point as unknown[] : isObj(point) ? [point["x"], point["y"]] : [];
      const px = num(x);
      const py = num(y);
      if (px === undefined || py === undefined) {
        return fail(`${seriesName(raw, i)} has a point without a number for x and y: ${JSON.stringify(point)}.`);
      }
      data.push({ x: px, y: py });
    }
    const dataset: Record<string, unknown> = { label: label(raw["title"]) ?? `Series ${i + 1}`, data };
    if (bool(raw["hidden"]) === true) dataset["hidden"] = true;
    const radius = num(raw["pointRadius"]);
    if (radius !== undefined && radius >= 0) dataset["pointRadius"] = radius;
    datasets.push(dataset);
  }

  // Both axes hold values, so xTitle and yTitle each name their own
  const scales: Record<string, unknown> = {};
  for (const id of ["x", "y"] as const) {
    const t = input[`${id}Title`];
    const axis = parseAxis(input, id);
    if (typeof axis === "string") return fail(axis);
    scales[id] = applyAxis(typeof t === "string" && t ? { title: { display: true, text: t } } : {}, axis);
  }
  const legend = bool(input["legend"]);
  const side = input["legendPosition"];
  const place = legendPlace(isOneOf(LEGEND_SIDES, side) ? side : undefined, legendAlign(input));
  const plugins: Record<string, unknown> = {
    legend: isOneOf(LEGEND_SIDES, side) && legend !== false
      ? { display: true, ...place }
      : { display: legend ?? datasets.length > 1, ...place },
  };
  const title = label(input["title"]);
  if (title) plugins["title"] = { display: true, text: title };
  const config = { type: "scatter", data: { datasets }, options: { scales, plugins } } as unknown as ChartConfiguration;
  const width = blockWidth(input);
  return { ok: true, value: width ? { config, width } : { config } };
}

export function parseChartBlock(input: unknown): ParseResult {
  if (!isObj(input)) return fail("The chart block is empty or is not a list of options. Start with type: bar.");

  const rawType = typeof input["type"] === "string" ? input["type"].trim() : "";
  if (!rawType) return fail(`The chart block needs a type: ${KIND_LIST}.`);
  const lower = rawType.toLowerCase();
  if (lower === "sankey") return parseSankey(input);
  if (lower === "scatter") return parseScatter(input);
  // Charts spells it polarArea, but a block in any case is meant the same
  const kind = CHART_KINDS.find((k) => k.toLowerCase() === lower);
  if (!kind) {
    return fail(`Unknown chart type "${rawType}". Use ${KIND_LIST}.`);
  }

  const fill = bool(input["fill"]);
  let table: TableRef | undefined;
  let labels: string[] = [];
  const series: Series[] = [];

  if ((input["id"] !== undefined || input["csv"] !== undefined) && input["series"] === undefined) {
    const ref = parseTableRef(input, fill);
    if (typeof ref === "string") return fail(ref);
    table = ref;
  } else {
    const rawLabels = input["labels"];
    if (!Array.isArray(rawLabels)) return fail("The chart block needs labels, like labels: [Mon, Tue].");
    for (const l of rawLabels) {
      const s = label(l);
      if (s === undefined) return fail(`A label is not text or a number: ${JSON.stringify(l)}.`);
      labels.push(s);
    }

    const rawSeries = input["series"];
    if (!Array.isArray(rawSeries) || rawSeries.length === 0) {
      return fail("The chart block needs series, each with a title and data.");
    }
    for (let i = 0; i < rawSeries.length; i++) {
      const s = parseSeries(rawSeries[i], i, kind, fill);
      if (typeof s === "string") return fail(s);
      series.push(s);
    }
  }

  const spec: ChartSpec = { kind, labels, series };
  const title = label(input["title"]);
  if (title) spec.title = title;
  const valueLabels = bool(input["valueLabels"]);
  if (valueLabels !== undefined && kind !== "radar") spec.valueLabels = valueLabels;

  if (kind === "bar" || kind === "line") {
    const axis = input["indexAxis"];
    if (axis === "y") spec.horizontal = true;
    else if (axis !== undefined && axis !== "x") return fail(`indexAxis must be x or y, not ${JSON.stringify(axis)}.`);
    if (bool(input["stacked"]) === true) spec.stacked = true;
    // The value axis is x when the bars run sideways
    const t = input[spec.horizontal ? "xTitle" : "yTitle"];
    if (typeof t === "string" && t) spec.valueTitle = t;
    if (kind === "bar" && bool(input["labelColors"]) === true) spec.labelColors = true;
    for (const id of ["x", "y"] as const) {
      const raw = input[`${id}Line`];
      if (raw === undefined) continue;
      const at = (Array.isArray(raw) ? raw as unknown[] : [raw]).map((v) => num(v) ?? label(v));
      if (at.some((v) => v === undefined)) return fail(`${id}Line must be a value or a label, or a list of them, like ${id}Line: [4, 6].`);
      spec.referenceLines = { ...spec.referenceLines, [id]: at as (number | string)[] };
    }
    if (bool(input["average"]) === true) spec.average = true;
    if (bool(input["cumulative"]) === true) spec.cumulative = true;
    // Charts hands time to Chart.js as the x axis' unit. Chartwork steps by
    // day, week, month or year; any other unit leaves the labels as categories,
    // which blockHint names.
    const unit = typeof input["time"] === "string" ? input["time"].trim().toLowerCase() : "";
    if (isOneOf(DATE_UNITS, unit)) spec.dateUnit = unit;
  }
  if (kind === "line" && bool(input["bestFit"]) === true) {
    spec.bestFit = true;
    const title = input["bestFitTitle"];
    if (typeof title === "string" && title) spec.bestFitTitle = title;
    const n = input["bestFitNumber"];
    if (n !== undefined) {
      if (typeof n !== "number" || !Number.isInteger(n) || n < 0) return fail("bestFitNumber must be a series number, counting from 0.");
      spec.bestFitNumber = n;
    }
  }

  const axisIds: AxisId[] = kind === "bar" || kind === "line" ? ["x", "y"] : kind === "radar" || kind === "polarArea" ? ["r"] : [];
  for (const id of axisIds) {
    const axis = parseAxis(input, id);
    if (typeof axis === "string") return fail(axis);
    if (axis) spec.axes = { ...spec.axes, [id]: axis };
  }

  if (kind === "line" && typeof input["tension"] === "number") spec.tension = input["tension"];
  if ((kind === "line" || kind === "radar") && bool(input["spanGaps"]) === true) spec.spanGaps = true;
  const height = input["height"];
  if (height !== undefined) {
    if (typeof height !== "number" || !Number.isFinite(height) || height <= 0) return fail("height must be a positive number of pixels, like height: 400.");
    spec.height = height;
  }
  const zero = bool(input["beginAtZero"]);
  if (zero !== undefined) spec.beginAtZero = zero;
  const legend = bool(input["legend"]);
  const side = input["legendPosition"];
  if (legend === false) spec.legend = false;
  else if (isOneOf(LEGEND_SIDES, side)) spec.legend = side;
  else if (legend === true) spec.legend = true;
  const align = legendAlign(input);
  if (align) spec.legendAlign = align;

  const value: ParsedBlock = { spec };
  const width = blockWidth(input);
  if (width) value.width = width;
  if (table) value.table = table;
  return { ok: true, value };
}

/**
 * A block with time set whose labels are not all ISO dates draws them as
 * categories instead of failing, with a hint saying why. Table labels are only
 * known at draw time, so this runs on the spec about to be drawn.
 */
export function dateAxis(spec: ChartSpec): { spec: ChartSpec; hint?: string } {
  if (spec.dateUnit === undefined) return { spec };
  const bad = spec.labels.find((l) => !ISO_DATE.test(l));
  if (bad === undefined) return { spec };
  const out = { ...spec };
  delete out.dateUnit;
  return { spec: out, hint: `time needs labels that are dates like 2026-01-31, not ${JSON.stringify(bad)}, so the labels draw as categories.` };
}
