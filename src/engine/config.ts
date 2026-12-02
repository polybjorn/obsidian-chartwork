import { Chart } from "chart.js";
import type {
  ActiveElement, ArcElement, BarElement, ChartConfiguration, ChartDataset, ChartType, LegendItem, Plugin,
  TooltipPosition, TooltipPositionerFunction,
} from "chart.js";
import { allIntegers, onTimeAxis, prepareData } from "./data.ts";
import type { PreparedData, PreparedSeries } from "./data.ts";
import { isPlain } from "./guards.ts";
import { barHoldsLabel, formatLabel, insidePlot } from "./labels.ts";
import type { Obj } from "./guards.ts";
import type { AxisSpec, ChartSpec, DateUnit, Stepped } from "./spec.ts";
import type { Theme } from "./theme.ts";

const TOOLTIP_FORMATS: Record<DateUnit, string> = {
  day: "ll",
  week: "[Week of] ll",
  month: "MMMM YYYY",
  year: "YYYY",
};

function timeAxis(unit: DateUnit): Obj {
  return { type: "time", time: { unit, isoWeekday: true, tooltipFormat: TOOLTIP_FORMATS[unit] } };
}

type DateAdapterLike = { startOf(time: number, unit: "isoWeek" | DateUnit, weekday?: number): number; format(time: number, format: string): string };
type DatedPoint = { chart: { scales: Record<string, { _adapter?: DateAdapterLike } | undefined> }; parsed: Record<string, unknown>; label: string };

/**
 * The hover title on a time axis: the unit's own format for a date at the start
 * of its unit, as a bucketed Bases label always is, and the full date for any
 * other, so a daily point on month ticks still says which day it is.
 */
export function datedTitle(unit: DateUnit, axis: "x" | "y"): (items: DatedPoint[]) => string {
  return (items) => {
    const item = items[0];
    if (!item) return "";
    const adapter = item.chart.scales[axis]?._adapter;
    const time = item.parsed[axis];
    if (!adapter || typeof time !== "number") return item.label;
    const start = unit === "week" ? adapter.startOf(time, "isoWeek", 1) : adapter.startOf(time, unit);
    return start === time ? item.label : adapter.format(time, TOOLTIP_FORMATS.day);
  };
}

export const DEFAULT_BAR_THICKNESS = 28;
// A fingertip covers far more than a line point's few pixels
const LINE_HIT_RADIUS = 20;
// Chart.js's dark box melts into a dark note, so an outline in the theme's text
// color marks its edge, and on a light note it stays out of sight
function tooltipFrame(theme: Theme): Obj {
  return { borderColor: withAlpha(theme.text, 0.4), borderWidth: 1 };
}

// A raw config keeps Chart.js's color key, drawn flush against the text
const TOOLTIP_BOX_PADDING = 4;
const DEFAULT_HEIGHT = 300;
export const DEFAULT_TENSION = 0.2;
export const DEFAULT_POINT_RADIUS = 4;
// Only reached with an empty palette, which readTheme never returns
const FALLBACK_COLOR = "#888888";

// Chart.js parses colours itself and knows no color-mix(), so translucency is
// added to the hex or rgb() value that readTheme normalised the theme to.
export function withAlpha(color: string, alpha: number): string {
  const hex = /^#([0-9a-f]{3}|[0-9a-f]{6})$/i.exec(color.trim());
  if (hex?.[1]) {
    const h = hex[1].length === 3 ? [...hex[1]].map((c) => c + c).join("") : hex[1];
    const [r, g, b] = [0, 2, 4].map((i) => parseInt(h.slice(i, i + 2), 16));
    return `rgba(${r}, ${g}, ${b}, ${alpha})`;
  }
  const rgb = /^rgba?\(\s*([\d.]+)[\s,]+([\d.]+)[\s,]+([\d.]+)/i.exec(color.trim());
  if (rgb) return `rgba(${rgb[1]}, ${rgb[2]}, ${rgb[3]}, ${alpha})`;
  return color;
}

const RADIAL = new Set(["radar", "polarArea"]);

// Legend, ticks and value labels sit a step under the body text, as a caption
// does. Chart.js reads no font off a chart's root options, so each text element
// names its own.
function smallSize(theme: Theme): number {
  return Math.round(theme.fontSize * 0.85);
}

function textFont(theme: Theme): Obj {
  return { family: theme.font, size: smallSize(theme) };
}

/** Grays a hidden entry, in place of the strikethrough Chart.js gives one with `hidden` set. */
export function fadeHiddenEntries(items: LegendItem[], theme: Theme): LegendItem[] {
  const key = withAlpha(theme.text, 0.25);
  return items.map((item) => item.hidden
    ? { ...item, hidden: false, fontColor: withAlpha(theme.text, 0.45), fillStyle: key, strokeStyle: key }
    : item);
}

// Chart.js draws legend keys 40 px wide, longer than most of the labels they
// mark, so a key is a square a little under the text's height
function legendLabels(theme: Theme): Obj {
  const box = Math.round(smallSize(theme) * 0.85);
  return {
    color: theme.text,
    font: textFont(theme),
    boxWidth: box,
    boxHeight: box,
    generateLabels: (chart: Chart) => {
      // Setting this option replaces the per-slice entries pie and polar charts bring
      const own = Chart.overrides[(chart.config as ChartConfiguration).type]?.plugins?.legend?.labels;
      const items = own?.generateLabels ? own.generateLabels(chart) : Chart.defaults.plugins.legend.labels.generateLabels(chart);
      return fadeHiddenEntries(items, theme);
    },
  };
}

function titleFont(theme: Theme): Obj {
  return { family: theme.font, size: theme.fontSize, weight: "bold" };
}

function radialScale(theme: Theme): { ticks: Obj; grid: Obj; angleLines: Obj; pointLabels: Obj } {
  return {
    // Above the data and on the page colour, so a number stays readable where
    // a shape or segment covers it; Chart.js's own white backdrop shows on a
    // dark theme
    ticks: { color: theme.text, font: textFont(theme), backdropColor: theme.background, z: 1 },
    grid: { color: theme.grid },
    angleLines: { color: theme.grid },
    pointLabels: { color: theme.text, font: textFont(theme) },
  };
}

export function wantsValueLabels(spec: ChartSpec): boolean {
  return spec.valueLabels ?? (spec.kind === "bar" && spec.series.length === 1);
}

function colorFor(spec: ChartSpec, theme: Theme, data: PreparedData, si: number): string | string[] {
  const series = data.series[si];
  const pick = (i: number): string => theme.palette[i % theme.palette.length] ?? FALLBACK_COLOR;
  const perLabel = spec.kind === "pie" || spec.kind === "doughnut" || spec.kind === "polarArea" ||
    (spec.kind === "bar" && (data.series.length === 1 || spec.labelColors === true));

  if (!perLabel) return (typeof series?.color === "string" ? series.color : undefined) ?? pick(si);

  const base = typeof series?.color === "string" ? series.color : undefined;
  const hasPerLabel = Array.isArray(series?.color) || spec.categoryColors !== undefined || spec.labelColors === true;
  if (!hasPerLabel && spec.kind === "bar") return base ?? pick(0);

  return data.labels.map((label, j) => {
    const fromArray = Array.isArray(series?.color) ? series.color[j] : undefined;
    return spec.categoryColors?.[label] ?? (fromArray || undefined) ?? base ?? pick(j);
  });
}

interface LabelStyle {
  /** Where a label goes: past the end of a bar, above a point, or inside a slice. */
  shape: "bar" | "line" | "arc";
  color: string;
  size: number;
  /** Drawn around slice and point labels, which sit on colored slices and lines. */
  halo: string;
  font: string;
  horizontal: boolean;
  stacked: boolean;
  /** The value axis runs backwards, so a label sits past the other end of its bar, or under its point. */
  reversed: boolean;
  /** Datasets past the chart's own series, such as a trend line, carry no labels. */
  seriesCount: number;
}

// Below this angle a slice is too thin to hold its value
const MIN_LABEL_ANGLE = 0.3;

function drawArcLabel(ctx: CanvasRenderingContext2D, el: ArcElement, text: string): void {
  if (el.circumference < MIN_LABEL_ANGLE || el.outerRadius - el.innerRadius < 16) return;
  const { x, y } = el.tooltipPosition(false);
  ctx.strokeText(text, x, y);
  ctx.fillText(text, x, y);
}

// Chart.js has no always-on value labels, and a dependency for one draw call
// is not worth it.
function valueLabelsPlugin(style: LabelStyle): Plugin {
  return {
    id: "chartworkValueLabels",
    afterDatasetsDraw(chart) {
      const ctx = chart.ctx;
      ctx.save();
      ctx.font = `bold ${style.size}px ${style.font}`;
      ctx.fillStyle = style.color;
      ctx.strokeStyle = style.halo;
      ctx.lineWidth = 3;
      ctx.lineJoin = "round";
      chart.data.datasets.forEach((ds, i) => {
        if (i >= style.seriesCount || !chart.isDatasetVisible(i)) return;
        chart.getDatasetMeta(i).data.forEach((el, j) => {
          const v = ds.data[j];
          if (typeof v !== "number") return;
          const text = formatLabel(v, chart.options.locale);
          if (style.shape === "arc") {
            if (!chart.getDataVisibility(j)) return;
            ctx.textAlign = "center";
            ctx.textBaseline = "middle";
            drawArcLabel(ctx, el as ArcElement, text);
            return;
          }
          if (style.shape === "line") {
            if (!insidePlot(el.x, el.y, chart.chartArea)) return;
            ctx.textAlign = "center";
            ctx.textBaseline = style.reversed ? "top" : "bottom";
            const y = el.y + (style.reversed ? 8 : -8);
            ctx.strokeText(text, el.x, y);
            ctx.fillText(text, el.x, y);
            return;
          }
          const bar = el as BarElement & { base: number };
          if (!insidePlot(bar.x, bar.y, chart.chartArea)) return;
          const neg = (v < 0) !== style.reversed;
          const segment = style.horizontal ? bar.x - bar.base : bar.y - bar.base;
          const needed = style.horizontal ? ctx.measureText(text).width + 4 : style.size + 2;
          if (!barHoldsLabel(v, style.stacked, segment, needed)) return;
          if (style.stacked) {
            ctx.textAlign = "center";
            ctx.textBaseline = "middle";
            const mid = style.horizontal ? (bar.x + bar.base) / 2 : (bar.y + bar.base) / 2;
            if (style.horizontal) ctx.fillText(text, mid, bar.y);
            else ctx.fillText(text, bar.x, mid);
          } else if (style.horizontal) {
            ctx.textAlign = neg ? "right" : "left";
            ctx.textBaseline = "middle";
            ctx.fillText(text, bar.x + (neg ? -6 : 6), bar.y);
          } else {
            ctx.textAlign = "center";
            ctx.textBaseline = neg ? "top" : "bottom";
            ctx.fillText(text, bar.x, bar.y + (neg ? 4 : -4));
          }
        });
      });
      ctx.restore();
    },
  };
}

export function applyAxis(scale: Record<string, unknown>, axis: AxisSpec | undefined): Record<string, unknown> {
  if (!axis) return scale;
  const out: Obj = { ...scale };
  if (axis.min !== undefined) out.min = axis.min;
  if (axis.max !== undefined) out.max = axis.max;
  // Chart.js widens a range by its grace even past a bound the note set
  if (axis.min !== undefined || axis.max !== undefined) delete out.grace;
  if (axis.reverse !== undefined) out.reverse = axis.reverse;
  if (axis.display !== undefined) out.display = axis.display;
  if (axis.position !== undefined) out.position = axis.position;
  if (axis.ticks !== undefined || axis.tickPadding !== undefined) {
    const ticks: Obj = { ...(isPlain(scale.ticks) ? scale.ticks : {}) };
    if (axis.ticks !== undefined) ticks.display = axis.ticks;
    if (axis.tickPadding !== undefined) ticks.padding = axis.tickPadding;
    out.ticks = ticks;
  }
  return out;
}

function lineExtras(s: PreparedSeries): { stepped?: Stepped; hidden?: boolean; pointRadius?: number } {
  const out: { stepped?: Stepped; hidden?: boolean; pointRadius?: number } = {};
  if (s.stepped !== undefined && s.stepped !== false) out.stepped = s.stepped;
  if (s.hidden) out.hidden = true;
  if (s.pointRadius !== undefined) out.pointRadius = s.pointRadius;
  return out;
}

const REFERENCE_DASH = [4, 4];

/**
 * Least squares against each value's position, so text labels such as month
 * names fit as well as numbers. Gaps are skipped; fewer than two values give
 * no line.
 */
export function bestFitValues(values: (number | null)[]): number[] | undefined {
  const points = values.flatMap((v, i) => (v === null ? [] : [[i, v] as const]));
  if (points.length < 2) return undefined;
  const meanX = points.reduce((sum, [x]) => sum + x, 0) / points.length;
  const meanY = points.reduce((sum, [, y]) => sum + y, 0) / points.length;
  const slope = points.reduce((sum, [x, y]) => sum + (x - meanX) * (y - meanY), 0) /
    points.reduce((sum, [x]) => sum + (x - meanX) ** 2, 0);
  return values.map((_, i) => Number((meanY + slope * (i - meanX)).toPrecision(6)));
}

// The annotation plugin places a line by scale id and a value on that scale.
// The label axis reads a bare number as a position, so a number that is also a
// label, such as a year, goes in as the label. An average follows its series:
// the legend switching the series off hides its line too.
function referenceAnnotations(spec: ChartSpec, theme: Theme, data: PreparedData, horizontal: boolean, stacked: boolean): Obj[] {
  const lines: Obj[] = [];
  const labelAxis = horizontal ? "y" : "x";
  for (const id of ["x", "y"] as const) {
    for (const at of spec.referenceLines?.[id] ?? []) {
      const value = id === labelAxis && data.labels.includes(String(at)) ? String(at) : at;
      lines.push({ type: "line", scaleID: id, value, borderColor: theme.text, borderWidth: 1, borderDash: REFERENCE_DASH });
    }
  }
  if (!spec.average) return lines;
  const means = data.series.map((s) => {
    const values = s.values.filter((v): v is number => v !== null);
    return values.length === 0 ? undefined : values.reduce((sum, v) => sum + v, 0) / values.length;
  });
  // A stacked series is drawn on top of the ones below it, so its line sits
  // on top of their means too
  let below = 0;
  data.series.forEach((_, si) => {
    const mean = means[si];
    if (mean === undefined) return;
    const base = below;
    below += mean;
    const color = colorFor(spec, theme, data, si);
    lines.push({
      type: "line",
      scaleID: horizontal ? "x" : "y",
      value: stacked ? base + mean : mean,
      borderColor: Array.isArray(color) ? theme.text : color,
      borderWidth: 1.5,
      borderDash: REFERENCE_DASH,
      display: (ctx: { chart: { isDatasetVisible(i: number): boolean } }) => ctx.chart.isDatasetVisible(si),
    });
  });
  return lines;
}

/**
 * Greedy word wrap. A word wider than the room stays on a line of its own
 * rather than being cut. `width` measures one string in pixels.
 */
export function wrapTitle(text: string, room: number, width: (s: string) => number): string | string[] {
  if (width(text) <= room) return text;
  const lines: string[] = [];
  let line = "";
  for (const word of text.split(/\s+/).filter(Boolean)) {
    const next = line ? `${line} ${word}` : word;
    if (line && width(next) > room) {
      lines.push(line);
      line = word;
    } else line = next;
  }
  if (line) lines.push(line);
  return lines.length > 1 ? lines : text;
}

// Chart.js squeezes a single-line title into the chart's width, so the lines
// are chosen here on every layout, since a resize changes the width.
function titleWrapPlugin(text: string, font: string): Plugin {
  return {
    id: "chartworkTitleWrap",
    beforeLayout(chart) {
      const block = (chart as unknown as { titleBlock?: { options: { text: string | string[] } } }).titleBlock;
      if (!block) return;
      const ctx = chart.ctx;
      ctx.save();
      ctx.font = font;
      // The title block pads 10 px on each side
      block.options.text = wrapTitle(text, chart.width - 20, (s) => ctx.measureText(s).width);
      ctx.restore();
    },
  };
}

// A value past a fixed rMax would otherwise draw over the point labels. A
// radar's grid is a polygon, so a circular clip would leave arcs bulging out
// between the spokes.
function radialClipPlugin(polygon: boolean): Plugin {
  return {
    id: "chartworkRadialClip",
    beforeDatasetsDraw(chart) {
      const r = chart.scales.r as unknown as {
        xCenter: number;
        yCenter: number;
        drawingArea: number;
        getPointPosition(i: number, distance: number): { x: number; y: number };
      } | undefined;
      if (!r) return;
      const ctx = chart.ctx;
      // A little over the ring so its own line is not trimmed
      const reach = r.drawingArea + 1;
      ctx.save();
      ctx.beginPath();
      const count = chart.data.labels?.length ?? 0;
      if (polygon && count >= 3) {
        for (let i = 0; i < count; i++) {
          const { x, y } = r.getPointPosition(i, reach);
          if (i === 0) ctx.moveTo(x, y);
          else ctx.lineTo(x, y);
        }
        ctx.closePath();
      } else {
        ctx.arc(r.xCenter, r.yCenter, reach, 0, Math.PI * 2);
      }
      ctx.clip();
    },
    afterDatasetsDraw(chart) {
      if (chart.scales.r) chart.ctx.restore();
    },
  };
}

export function buildConfig(spec: ChartSpec, theme: Theme): ChartConfiguration {
  const data = prepareData(spec);
  const cartesian = spec.kind === "bar" || spec.kind === "line";
  const horizontal = cartesian && spec.horizontal === true;
  const stacked = cartesian && spec.stacked === true;
  const labelShape = spec.kind === "bar" || spec.kind === "line" ? spec.kind
    : spec.kind === "pie" || spec.kind === "doughnut" || spec.kind === "polarArea" ? "arc" : undefined;
  const labelsOn = labelShape !== undefined && wantsValueLabels(spec);

  const tension = spec.tension ?? DEFAULT_TENSION;
  const datasets: ChartDataset[] = data.series.map((s, si) => {
    const color = colorFor(spec, theme, data, si);
    if (spec.kind === "scatter") {
      const c = Array.isArray(color) ? color[0] : color;
      const points = s.points ?? [];
      return {
        label: s.name,
        data: points.map((p) => ({ x: p.x, y: p.y, name: p.name, ...(p.size === undefined ? {} : { size: p.size }) })),
        borderColor: c,
        backgroundColor: withAlpha(c ?? FALLBACK_COLOR, 0.6),
        pointRadius: points.map((p) => p.radius ?? DEFAULT_POINT_RADIUS),
        pointHoverRadius: points.map((p) => (p.radius ?? DEFAULT_POINT_RADIUS) + 2),
        ...(s.hidden ? { hidden: true } : {}),
      };
    }
    if (spec.kind === "line") {
      const c = Array.isArray(color) ? color[0] : color;
      return {
        label: s.name,
        data: s.values,
        borderColor: c,
        backgroundColor: s.fill ? withAlpha(c ?? FALLBACK_COLOR, 0.25) : c,
        // Stacked, each area fills down to the series below it, as it is drawn
        fill: s.fill === true ? (stacked ? (si === 0 ? "origin" : "-1") : true) : false,
        tension,
        // Bezier curves overshoot, so a count line could dip below its real
        // values. Monotone ignores tension, so a tension a note sets keeps
        // Chart.js' meaning, as Charts draws it
        ...(spec.tension === undefined ? { cubicInterpolationMode: "monotone" as const } : {}),
        spanGaps: spec.spanGaps === true,
        pointHitRadius: LINE_HIT_RADIUS,
        ...lineExtras(s),
      };
    }
    if (spec.kind === "radar") {
      const c = Array.isArray(color) ? color[0] : color;
      return {
        label: s.name,
        data: s.values,
        borderColor: c,
        backgroundColor: s.fill === false ? c : withAlpha(c ?? FALLBACK_COLOR, 0.25),
        pointBackgroundColor: c,
        fill: s.fill !== false,
        spanGaps: spec.spanGaps === true,
        ...lineExtras(s),
      };
    }
    if (spec.kind === "bar") {
      return { label: s.name, data: s.values, backgroundColor: color, borderWidth: 0, ...(s.hidden ? { hidden: true } : {}) };
    }
    return { label: s.name, data: s.values, backgroundColor: color, borderColor: theme.background, borderWidth: 2 };
  });

  const fitIndex = spec.bestFitNumber ?? 0;
  const fit = spec.kind === "line" && spec.bestFit === true ? bestFitValues(data.series[fitIndex]?.values ?? []) : undefined;
  if (fit) {
    datasets.push({
      label: spec.bestFitTitle ?? "Line of Best Fit",
      data: fit,
      borderColor: theme.palette[data.series.length % theme.palette.length] ?? FALLBACK_COLOR,
      backgroundColor: theme.palette[data.series.length % theme.palette.length] ?? FALLBACK_COLOR,
      // Dashed per segment: the legend copies a dataset's borderDash onto its key
      segment: { borderDash: () => REFERENCE_DASH },
      pointRadius: 0,
      fill: false,
      tension: 0,
      // Its own stack, so a stacked chart draws the fit at the series' values
      stack: "chartworkBestFit",
    });
  }

  const maxLabel = Math.max(0, ...data.series.flatMap((s) => s.values.map((v) => (v === null ? 0 : String(v).length))));
  const labelRoom = 12 + maxLabel * Math.ceil(smallSize(theme) * 0.65);
  // Sideways bars' labels run past the bar ends. With the label axis on the
  // right, the room goes between the plot and that axis, not outside it.
  const labelsRight = horizontal && spec.axes?.y?.position === "right";
  const padding = labelsOn && labelShape !== "arc" && !labelsRight
    ? horizontal ? { right: labelRoom } : { top: smallSize(theme) + 8 }
    : undefined;

  // Tooltips name their series or slice in text, and the color key would only
  // indent the whole block to clear it
  const tooltip: Obj = { displayColors: false, ...tooltipFrame(theme) };
  const plugins: Obj = {
    legend: {
      display: legendShown(spec, datasets.length),
      ...legendPlace(spec.legend, spec.legendAlign),
      labels: legendLabels(theme),
    },
    title: { display: Boolean(spec.title), text: spec.title ?? "", color: theme.text, font: titleFont(theme) },
    tooltip,
  };

  const options: Obj = {
    responsive: true,
    maintainAspectRatio: false,
    color: theme.text,
    font: textFont(theme),
    plugins,
  };
  if (padding) options.layout = { padding };
  const annotations = cartesian ? referenceAnnotations(spec, theme, data, horizontal, stacked) : [];
  if (annotations.length > 0) plugins.annotation = { annotations };

  if (cartesian) {
    const integers = allIntegers(data.series);
    const valueAxis: Obj = {
      beginAtZero: spec.beginAtZero ?? true,
      grace: "5%",
      stacked,
      ticks: { color: theme.text, font: textFont(theme), ...(integers ? { precision: 0 } : {}) },
      grid: { color: theme.grid },
    };
    if (spec.valueTitle) valueAxis.title = { display: true, text: spec.valueTitle, color: theme.text, font: textFont(theme) };
    const categoryAxis: Obj = {
      stacked,
      ticks: { color: theme.text, font: textFont(theme) },
      grid: horizontal ? { display: false } : { color: theme.grid },
    };
    if (labelsOn && labelsRight) (categoryAxis.ticks as Obj).padding = labelRoom;
    if (spec.dateUnit && onTimeAxis(spec)) {
      Object.assign(categoryAxis, timeAxis(spec.dateUnit));
      // A time axis runs upward, but sideways bars read top-down like a list
      if (horizontal) categoryAxis.reverse = true;
    }
    options.indexAxis = horizontal ? "y" : "x";
    options.scales = {
      x: applyAxis(horizontal ? valueAxis : categoryAxis, spec.axes?.x),
      y: applyAxis(horizontal ? categoryAxis : valueAxis, spec.axes?.y),
    };
  }

  if (RADIAL.has(spec.kind)) {
    const scale = radialScale(theme);
    options.scales = {
      r: applyAxis({
        ...scale,
        beginAtZero: spec.beginAtZero ?? true,
        ...(allIntegers(data.series) ? { ticks: { ...scale.ticks, precision: 0 } } : {}),
      }, spec.axes?.r),
    };
  }

  if (stacked) tooltip.callbacks = { footer: (items: HoveredPoint[]) => stackTotal(data.series, items) };
  // A day label already shows the full date
  if (cartesian && spec.dateUnit && spec.dateUnit !== "day" && onTimeAxis(spec)) {
    tooltip.callbacks = { ...(tooltip.callbacks as Obj | undefined), title: datedTitle(spec.dateUnit, horizontal ? "y" : "x") };
  }
  // A stacked segment's top edge is also the bottom of the next one, so a
  // tooltip aimed at that edge could mean either
  if (spec.kind === "bar") tooltip.position = "barSide";

  if (spec.kind === "scatter") {
    const axisOf = (title: string | undefined, id: "x" | "y"): Obj => applyAxis({
      type: "linear",
      // Zero is no more meaningful than any other floor for two measurements
      beginAtZero: false,
      grace: "5%",
      ticks: { color: theme.text, font: textFont(theme) },
      grid: { color: theme.grid },
      ...(title ? { title: { display: true, text: title, color: theme.text, font: textFont(theme) } } : {}),
    }, spec.axes?.[id]);
    options.scales = { x: axisOf(spec.xTitle, "x"), y: axisOf(spec.valueTitle, "y") };
    // The default tooltip prints bare coordinates; the note's name is the point of hovering
    tooltip.callbacks = {
      title: (items: { raw: unknown }[]) => String((items[0]?.raw as { name?: string } | undefined)?.name ?? ""),
      label: (item: { raw: unknown; dataset: { label?: string } }) => {
        const p = item.raw as { x: number; y: number; size?: number };
        const lines = [`${spec.xTitle ?? "x"}: ${formatLabel(p.x, undefined)}`, `${spec.valueTitle ?? "y"}: ${formatLabel(p.y, undefined)}`];
        if (p.size !== undefined) lines.push(`${spec.sizeTitle ?? "Size"}: ${formatLabel(p.size, undefined)}`);
        return data.series.length > 1 ? [item.dataset.label ?? "", ...lines] : lines;
      },
    };
  }

  const extra: Plugin[] = [];
  if (spec.title) extra.push(titleWrapPlugin(spec.title, `bold ${theme.fontSize}px ${theme.font}`));
  if (RADIAL.has(spec.kind) && spec.axes?.r?.max !== undefined) extra.push(radialClipPlugin(spec.kind === "radar"));

  return {
    type: spec.kind,
    data: { labels: data.labels, datasets },
    options,
    plugins: [...extra, ...(labelsOn && labelShape
      ? [valueLabelsPlugin({
        shape: labelShape, color: theme.text, size: smallSize(theme), halo: theme.background, font: theme.font, horizontal, stacked,
        reversed: spec.axes?.[horizontal ? "x" : "y"]?.reverse === true, seriesCount: data.series.length,
      })]
      : [])],
  };
}

type HoveredPoint = { chart: { isDatasetVisible(index: number): boolean }; dataIndex: number; datasetIndex: number };

/** The hovered stack's total over the series showing; empty below two, where it would only repeat the value. */
declare module "chart.js" {
  interface TooltipPositionerMap {
    barSide: TooltipPositionerFunction<ChartType>;
  }
}

/** Sets the tooltip beside the hovered bar, level with its middle, on the roomier side. */
export function barSide(this: { chart: Chart }, items: readonly ActiveElement[]): TooltipPosition | false {
  const bar = items[0]?.element as unknown as BarElement | undefined;
  if (!bar) return false;
  const center = bar.getCenterPoint() as { x: number; y: number };
  const { width, height, horizontal } = bar.getProps(["width", "height", "horizontal"]);
  const { left, right, top, bottom } = this.chart.chartArea;
  if (horizontal) {
    const below = center.y <= (top + bottom) / 2;
    return { x: center.x, y: center.y + (below ? height : -height) / 2, xAlign: "center", yAlign: below ? "top" : "bottom" };
  }
  const after = center.x <= (left + right) / 2;
  return { x: center.x + (after ? width : -width) / 2, y: center.y, xAlign: after ? "left" : "right", yAlign: "center" };
}

function stackTotal(series: PreparedSeries[], items: HoveredPoint[]): string {
  const hovered = items[0];
  // Past the series sit the best-fit lines, which belong to no stack
  if (!hovered || hovered.datasetIndex >= series.length) return "";
  const values = series.flatMap((s, i) => {
    const value = s.values[hovered.dataIndex];
    return hovered.chart.isDatasetVisible(i) && typeof value === "number" ? [value] : [];
  });
  return values.length > 1 ? `Total: ${formatLabel(values.reduce((a, b) => a + b, 0), undefined)}` : "";
}

// A legend inside the plot defaults to its top-left corner, where a chart whose
// lines start low leaves room
export function legendPlace(legend: ChartSpec["legend"], align: ChartSpec["legendAlign"]): Obj {
  const out: Obj = typeof legend === "string" ? { position: legend } : {};
  const at = align ?? (legend === "chartArea" ? "start" : undefined);
  if (at) out.align = at;
  return out;
}

function legendShown(spec: ChartSpec, datasetCount: number): boolean {
  if (spec.legend !== undefined) return spec.legend !== false;
  return spec.kind === "pie" || spec.kind === "doughnut" || spec.kind === "polarArea" || datasetCount > 1;
}

/** Wrapper height in pixels. An explicit height wins; horizontal bars otherwise get one fixed slot per bar. */
export function chartHeight(spec: ChartSpec): number {
  if (spec.height !== undefined) return spec.height;
  if (!(spec.kind === "bar" && spec.horizontal === true)) return DEFAULT_HEIGHT;
  const data = prepareData(spec);
  // Unstacked series sit side by side within a label, so each takes a bar's
  // room. A legend above or below the plot takes height from it; one beside or
  // inside it takes none.
  const bars = data.labels.length * (spec.stacked === true ? 1 : Math.max(1, data.series.length));
  const sideLegend = spec.legend === "left" || spec.legend === "right" || spec.legend === "chartArea";
  const legend = legendShown(spec, data.series.length) && !sideLegend ? 32 : 0;
  const room = 56 + (spec.title ? 32 : 0) + (spec.valueTitle ? 24 : 0) + legend;
  return bars * (spec.barThickness ?? DEFAULT_BAR_THICKNESS) + room;
}

// Returns a new object tree where defaults fill only what the caller left
// undefined; plain objects merge, arrays and everything else are the caller's.
export function fillDefaults<T>(target: T, defaults: unknown): T {
  if (target === undefined) return defaults as T;
  if (!isPlain(target) || !isPlain(defaults)) return target;
  const out: Obj = { ...target };
  for (const [key, value] of Object.entries(defaults)) {
    out[key] = fillDefaults(out[key], value);
  }
  return out as T;
}

const CARTESIAN = new Set(["bar", "line", "scatter", "bubble"]);
// One colour per data point rather than per dataset
const PER_POINT = new Set(["pie", "doughnut", "polarArea"]);

// The plugin's own colours are fixed blues and blacks that clash with a theme.
// Annotations come as a keyed object or a list; each keeps any colour it sets.
function annotationDefaults(options: Obj, theme: Theme): Obj {
  const plugins = options.plugins;
  const block = isPlain(plugins) ? plugins.annotation : undefined;
  if (!isPlain(plugins) || !isPlain(block) || block.annotations === undefined) return options;
  const paint = (a: unknown): unknown => {
    if (!isPlain(a)) return a;
    return a.type === "label" ? fillDefaults(a, { color: theme.text }) : fillDefaults(a, { borderColor: theme.text });
  };
  const list = block.annotations;
  const annotations = Array.isArray(list)
    ? list.map(paint)
    : isPlain(list) ? Object.fromEntries(Object.entries(list).map(([k, a]) => [k, paint(a)])) : list;
  return { ...options, plugins: { ...plugins, annotation: { ...block, annotations } } };
}

// Sankey nodes take palette colours in order of first appearance. A plain
// object for colorFrom or colorTo maps node names to colours, as Charts' block
// writes it; Chart.js itself only takes a colour or a function there.
function sankeyDataset(d: Obj, theme: Theme): Obj {
  const rows = Array.isArray(d.data) ? d.data : [];
  const order: string[] = [];
  for (const row of rows) {
    if (!isPlain(row)) continue;
    for (const key of [row.from, row.to]) {
      if (typeof key === "string" && !order.includes(key)) order.push(key);
    }
  }
  const fallback = (node: unknown): string =>
    theme.palette[order.indexOf(String(node)) % theme.palette.length] ?? FALLBACK_COLOR;
  const endpoint = (side: "from" | "to", given: unknown): unknown => {
    if (given !== undefined && !isPlain(given)) return given;
    const named = isPlain(given) ? given : {};
    return (ctx: { dataset: { data: Obj[] }; dataIndex: number }): string => {
      const node = ctx.dataset.data[ctx.dataIndex]?.[side];
      const color = named[String(node)];
      return typeof color === "string" ? color : fallback(node);
    };
  };
  return {
    ...d,
    color: d.color ?? theme.text,
    font: d.font ?? textFont(theme),
    borderColor: d.borderColor ?? theme.text,
    colorFrom: endpoint("from", d.colorFrom),
    colorTo: endpoint("to", d.colorTo),
  };
}

/** Theme colours for a raw Chart.js config, without touching anything it already sets. */
export function fillThemeDefaults(config: ChartConfiguration, theme: Theme): ChartConfiguration {
  const type = String(config.type);
  const axis = {
    ticks: { color: theme.text, font: textFont(theme) },
    grid: { color: theme.grid },
    title: { color: theme.text, font: textFont(theme) },
  };
  const defaults: Obj = {
    color: theme.text,
    font: textFont(theme),
    plugins: {
      legend: { labels: legendLabels(theme) },
      title: { color: theme.text, font: titleFont(theme) },
      tooltip: { boxPadding: TOOLTIP_BOX_PADDING, ...tooltipFrame(theme) },
    },
  };
  const options: Obj = config.options ?? {};
  if (CARTESIAN.has(type)) {
    // Only axes that exist: an option block for an unused id would add an
    // empty axis. A config that names one axis still draws the other.
    const scales = isPlain(options.scales) ? options.scales : {};
    const names = new Set(Object.keys(scales));
    for (const d of config.data.datasets as unknown as Obj[]) {
      names.add(typeof d.xAxisID === "string" ? d.xAxisID : "x");
      names.add(typeof d.yAxisID === "string" ? d.yAxisID : "y");
    }
    if (names.size === 0) ["x", "y"].forEach((n) => names.add(n));
    defaults.scales = Object.fromEntries([...names].map((n) => [n, axis]));
  } else if (RADIAL.has(type)) {
    defaults.scales = { r: radialScale(theme) };
  }

  const paint = (i: number): string => theme.palette[i % theme.palette.length] ?? FALLBACK_COLOR;
  const datasets = config.data.datasets.map((ds, i) => {
    const d = ds as unknown as Obj;
    if (type === "sankey") return sankeyDataset(d, theme);
    // A mixed chart sets the type per dataset, as a line over bars, and
    // each one takes the colors its own type draws with
    const kind = typeof d.type === "string" ? d.type : type;
    if (PER_POINT.has(kind)) {
      const n = Array.isArray(d.data) ? d.data.length : 0;
      return {
        ...d,
        backgroundColor: d.backgroundColor ?? Array.from({ length: n }, (_, j) => paint(j)),
        borderColor: d.borderColor ?? theme.background,
      };
    }
    if (d.backgroundColor !== undefined || d.borderColor !== undefined) return d;
    if (kind === "bar") return { ...d, backgroundColor: paint(i) };
    // A radar or bubble fill covers what lies under it unless it lets it show through
    const fill = kind === "radar" || kind === "bubble" ? withAlpha(paint(i), 0.3) : paint(i);
    return { ...d, borderColor: paint(i), backgroundColor: fill };
  });

  return {
    ...config,
    data: { ...config.data, datasets },
    options: annotationDefaults(fillDefaults(options, defaults), theme),
  } as unknown as ChartConfiguration;
}
