import test from "node:test";
import assert from "node:assert/strict";
import { specHint, validateSpec } from "../src/api/validate.ts";
import { shouldInstallRenderChart, shouldRemoveRenderChart } from "../src/api/coexist.ts";
import { unwrapRaw } from "../src/api/raw.ts";
import { makeRender } from "../src/api/render.ts";
import type { Drawers } from "../src/api/render.ts";

function fakeRender() {
  const calls: unknown[][] = [];
  const log = (name: string) => (...args: unknown[]) => { calls.push([name, ...args]); };
  const drawers: Drawers = {
    spec: (_el, spec, owner) => { calls.push(["spec", spec, owner]); return { update: log("spec.update"), destroy: log("spec.destroy") }; },
    config: (_el, config, owner, width) => { calls.push(["config", config, owner, width]); return { update: log("config.update"), destroy: log("config.destroy") }; },
  };
  const render = makeRender(drawers, "plugin" as never);
  return { render: (input: unknown, owner?: unknown) => render({} as never, input as never, owner as never), calls };
}

const config = () => ({ type: "bar", data: { labels: ["a"], datasets: [{ data: [1] }] } });

void test("render draws a spec and checks it", () => {
  const { render, calls } = fakeRender();
  render(good(), "note");
  assert.equal(calls[0]?.[0], "spec");
  assert.equal(calls[0]?.[2], "note");
  assert.throws(() => render({ kind: "bar" }), /labels must be an array/);
});

void test("render owns a chart by the plugin unless told otherwise", () => {
  const { render, calls } = fakeRender();
  render(config());
  assert.equal(calls[0]?.[2], "plugin");
});

void test("render draws a raw config, bare or wrapped with a width", () => {
  const { render, calls } = fakeRender();
  render(config(), "note");
  assert.deepEqual(calls[0], ["config", config(), "note", undefined]);
  render({ chartOptions: config(), width: "60%" });
  assert.deepEqual(calls[1], ["config", config(), "plugin", "60%"]);
  assert.throws(() => render({ chartOptions: 5 }), /chartOptions must be/);
});

void test("render rejects an object with both kind and type", () => {
  const { render, calls } = fakeRender();
  assert.throws(() => render({ ...good(), type: "bar" }), /both "kind" and "type"/);
  assert.throws(() => render({ ...good(), data: {} }), /both "kind" and "data"/);
  assert.throws(() => render({ ...good(), chartOptions: config() }), /both "kind" and "chartOptions"/);
  assert.equal(calls.length, 0);
});

void test("update takes the shape the chart was made with", () => {
  const { render, calls } = fakeRender();
  const spec = render(good());
  const next = { ...good(), title: "t" };
  spec.update(next as never);
  assert.deepEqual(calls.at(-1), ["spec.update", validateSpec(next)]);

  const raw = render(config());
  const nextConfig = { type: "line", data: { datasets: [] } };
  raw.update(nextConfig as never);
  assert.deepEqual(calls.at(-1), ["config.update", nextConfig]);
  raw.update({ chartOptions: nextConfig } as never);
  assert.deepEqual(calls.at(-1), ["config.update", nextConfig]);
  raw.destroy();
  assert.equal(calls.at(-1)?.[0], "config.destroy");
});

void test("update with the other shape throws", () => {
  const { render, calls } = fakeRender();
  const spec = render(good());
  const raw = render(config());
  const before = calls.length;
  assert.throws(() => spec.update(config() as never), /same shape.*a spec, but got a Chart\.js config/);
  assert.throws(() => raw.update(good() as never), /same shape.*a Chart\.js config, but got a spec/);
  assert.throws(() => spec.update({ ...good(), type: "bar" } as never), /both "kind" and "type"/);
  assert.equal(calls.length, before);
});

const good = () => ({
  kind: "bar",
  labels: ["a", "b"],
  series: [{ name: "n", values: [1, 2], color: ["#fff", "red"], stepped: "middle", hidden: false, pointRadius: 0 }],
});

void test("accepts a minimal and a full spec", () => {
  assert.doesNotThrow(() => validateSpec(good()));
  assert.doesNotThrow(() =>
    validateSpec({
      ...good(), title: "t", horizontal: true, stacked: false, valueLabels: true, sort: "value",
      order: ["b"], topN: 3, other: "Other", categoryColors: { a: "red" }, valueTitle: "v", barThickness: 20,
      beginAtZero: false, tension: 0.4, legend: "chartArea", legendAlign: "end", labelColors: true, spanGaps: true,
      referenceLines: { x: ["a"], y: [2, 3] }, average: true, cumulative: true, bestFit: true, bestFitTitle: "t", bestFitNumber: 0,
      axes: { x: { min: "a", max: 1, reverse: true, display: true, ticks: false, tickPadding: 4, position: "top" }, y: { position: "right" }, r: { max: 5 } },
    }),
  );
});

const bad: [string, (s: Record<string, unknown>) => void, RegExp][] = [
  ["kind", (s) => { s.kind = "scatter"; }, /kind must be one of/],
  ["labels type", (s) => { s.labels = "ab"; }, /labels must be an array/],
  ["label item", (s) => { s.labels = ["a", 2]; }, /labels\[1\]/],
  ["series type", (s) => { s.series = {}; }, /series must be an array/],
  ["series item", (s) => { s.series = [null]; }, /series\[0\] must be an object/],
  ["series name", (s) => { s.series = [{ name: 1, values: [1, 2] }]; }, /series\[0\]\.name/],
  ["value NaN", (s) => { s.series = [{ name: "n", values: [1, NaN] }]; }, /values\[1\]/],
  ["tension", (s) => { s.tension = 2; }, /tension/],
  ["legend", (s) => { s.legend = "middle"; }, /legend must be/],
  ["value string", (s) => { s.series = [{ name: "n", values: ["1", 2] }]; }, /values\[0\]/],
  ["value length", (s) => { s.series = [{ name: "n", values: [1] }]; }, /1 entries but labels has 2/],
  ["color", (s) => { s.series = [{ name: "n", values: [1, 2], color: 5 }]; }, /color/],
  ["fill", (s) => { s.series = [{ name: "n", values: [1, 2], fill: "yes" }]; }, /fill/],
  ["stepped", (s) => { s.series = [{ name: "n", values: [1, 2], stepped: "up" }]; }, /stepped must be a boolean, "before"/],
  ["hidden", (s) => { s.series = [{ name: "n", values: [1, 2], hidden: 1 }]; }, /hidden must be a boolean/],
  ["pointRadius", (s) => { s.series = [{ name: "n", values: [1, 2], pointRadius: -1 }]; }, /pointRadius must be a number of 0 or more/],
  ["spanGaps", (s) => { s.spanGaps = "yes"; }, /spanGaps must be a boolean/],
  ["average", (s) => { s.average = 1; }, /average must be a boolean/],
  ["cumulative", (s) => { s.cumulative = "yes"; }, /cumulative must be a boolean/],
  ["bestFitNumber", (s) => { s.bestFitNumber = 1; }, /bestFitNumber must be a series index from 0 to 0/],
  ["referenceLines", (s) => { s.referenceLines = [2]; }, /referenceLines must be an object/],
  ["referenceLines axis", (s) => { s.referenceLines = { r: [2] }; }, /unknown field referenceLines\.r/],
  ["referenceLines item", (s) => { s.referenceLines = { y: [2, null] }; }, /referenceLines\.y\[1\] must be a finite number or a label/],
  ["title", (s) => { s.title = 3; }, /title must be a string/],
  ["horizontal", (s) => { s.horizontal = "true"; }, /horizontal must be a boolean/],
  ["sort", (s) => { s.sort = "random"; }, /sort must be one of/],
  ["dateUnit", (s) => { s.dateUnit = "hour"; }, /dateUnit must be one of day, week/],
  ["dateUnit labels", (s) => { s.dateUnit = "day"; s.labels = ["2026-01-02", "Jan 3"]; }, /labels must be ISO dates.*"Jan 3" at labels\[1\]/],
  ["axes type", (s) => { s.axes = [1]; }, /axes must be an object/],
  ["axis id", (s) => { s.axes = { z: {} }; }, /unknown field axes\.z/],
  ["axis key", (s) => { s.axes = { y: { minimum: 0 } }; }, /unknown field axes\.y\.minimum/],
  ["axis bound", (s) => { s.axes = { y: { max: true } }; }, /axes\.y\.max must be a finite number or a label/],
  ["axis flag", (s) => { s.axes = { x: { reverse: "yes" } }; }, /axes\.x\.reverse must be a boolean/],
  ["axis position", (s) => { s.axes = { y: { position: "top" } }; }, /axes\.y\.position must be "left" or "right", got "top"/],
  ["x axis position", (s) => { s.axes = { x: { position: "right" } }; }, /axes\.x\.position must be "bottom" or "top", got "right"/],
  ["r axis position", (s) => { s.axes = { r: { position: "top" } }; }, /axes\.r\.position must be unset/],
  ["legendAlign", (s) => { s.legendAlign = "left"; }, /legendAlign must be one of start, center, end/],
  ["legend side", (s) => { s.legend = "inside"; }, /legend must be true, false or one of top, bottom, left, right, chartArea/],
  ["topN", (s) => { s.topN = 2.5; }, /topN/],
  ["barThickness", (s) => { s.barThickness = -1; }, /barThickness/],
  ["height", (s) => { s.height = 0; }, /height/],
  ["width", (s) => { s.width = -5; }, /width/],
  ["empty width", (s) => { s.width = " "; }, /width/],
  ["order", (s) => { s.order = [1]; }, /order\[0\]/],
  ["categoryColors", (s) => { s.categoryColors = { a: 1 }; }, /categoryColors\.a/],
  ["top-level field", (s) => { s.colour = "red"; }, /unknown field colour/],
  ["series field", (s) => { s.series = [{ name: "n", values: [1, 2], colour: "red" }]; }, /unknown field series\[0\]\.colour/],
];
for (const [name, mutate, re] of bad) {
  void test(`rejects bad ${name}`, () => {
    const s: Record<string, unknown> = good();
    mutate(s);
    assert.throws(() => validateSpec(s), re);
  });
}

void test("returns a copy the caller can change afterwards", () => {
  const values = [1, 2];
  const color = ["#fff", "red"];
  const input = { ...good(), series: [{ name: "n", values, color }], order: ["b"], categoryColors: { a: "red" } };
  const out = validateSpec(input);
  input.labels.push("c");
  values.push(3);
  color.push("blue");
  input.order.push("a");
  input.categoryColors.a = "green";
  assert.deepEqual(out.labels, ["a", "b"]);
  assert.deepEqual(out.series, [{ name: "n", values: [1, 2], color: ["#fff", "red"] }]);
  assert.deepEqual(out.order, ["b"]);
  assert.deepEqual(out.categoryColors, { a: "red" });
});

void test("renderChart takes a config as is or wrapped with a width", () => {
  const config = { type: "bar", data: { datasets: [] } };
  assert.deepEqual(unwrapRaw(config), { config });
  assert.deepEqual(unwrapRaw({ chartOptions: config }), { config });
  assert.deepEqual(unwrapRaw({ chartOptions: config, width: "60%" }), { config, width: "60%" });
  assert.deepEqual(unwrapRaw({ chartOptions: config, width: 400 }), { config, width: "400px" });
  assert.deepEqual(unwrapRaw({ chartOptions: config, width: "" }), { config });
  assert.throws(() => unwrapRaw(null), /needs a Chart\.js config/);
  assert.throws(() => unwrapRaw({ chartOptions: 5 }), /chartOptions must be/);
});

void test("accepts null as a gap", () => {
  assert.doesNotThrow(() => validateSpec({ ...good(), series: [{ name: "n", values: [1, null] }] }));
});

void test("rejects non-objects", () => {
  for (const v of [null, undefined, 5, "x", []]) assert.throws(() => validateSpec(v), /spec must be an object/);
});

void test("yields to an existing renderChart", () => {
  assert.equal(shouldInstallRenderChart(undefined), true);
  assert.equal(shouldInstallRenderChart(() => 1), false);
});

void test("removes renderChart only when still ours", () => {
  const ours = () => 1;
  assert.equal(shouldRemoveRenderChart(ours, ours), true);
  assert.equal(shouldRemoveRenderChart(() => 2, ours), false);
  assert.equal(shouldRemoveRenderChart(undefined, ours), false);
});

void test("every unknown field is named in one message, with the valid fields where each sits", () => {
  const s: Record<string, unknown> = { ...good(), colour: "red", valuelabels: true, axes: { y: { minimum: 0 } } };
  s.series = [{ name: "n", values: [1, 2], colour: "red" }];
  assert.throws(() => validateSpec(s), (e: Error) => {
    assert.match(e.message, /^chartwork: unknown fields colour, valuelabels \(did you mean valueLabels\?\), series\[0\]\.colour \(did you mean color\?\), axes\.y\.minimum\. /);
    assert.match(e.message, /the spec takes kind, labels, series, /);
    assert.match(e.message, /series\[n\] takes name, values, color, /);
    assert.match(e.message, /axes\.y takes min, max, /);
    return true;
  });
});

void test("specHint names fields the chart kind does not use", () => {
  assert.equal(specHint({ ...good(), kind: "pie", horizontal: true } as never), "A pie chart doesn't use horizontal.");
  assert.equal(specHint({ ...good(), kind: "polarArea", stacked: true, tension: 0.3 } as never), "A polar area chart doesn't use stacked or tension.");
  assert.equal(specHint({ ...good(), kind: "bar", horizontal: true, stacked: true } as never), undefined);
  assert.equal(specHint({ ...good(), kind: "pie", horizontal: false } as never), undefined);
});

void test("render shows the hint under a spec chart and removes it with the chart", () => {
  const calls: unknown[][] = [];
  const drawers: Drawers = {
    spec: () => ({ update: () => undefined, destroy: () => { calls.push(["destroy"]); } }),
    config: () => ({ update: () => undefined, destroy: () => undefined }),
    hint: (_el, message) => { calls.push(["hint", message]); return { remove: () => { calls.push(["remove"]); } }; },
  };
  const render = makeRender(drawers, "plugin" as never);
  render({} as never, { ...good(), kind: "bar" } as never).destroy();
  assert.deepEqual(calls, [["destroy"]]);
  calls.length = 0;
  render({} as never, { ...good(), kind: "pie", horizontal: true } as never).destroy();
  assert.deepEqual(calls, [["hint", "A pie chart doesn't use horizontal."], ["remove"], ["destroy"]]);
  calls.length = 0;
  const handle = render({} as never, { ...good(), kind: "bar" } as never);
  handle.update({ ...good(), kind: "pie", stacked: true } as never);
  handle.update({ ...good(), kind: "pie", horizontal: true } as never);
  handle.update({ ...good(), kind: "bar", horizontal: true } as never);
  assert.deepEqual(calls, [
    ["hint", "A pie chart doesn't use stacked."],
    ["remove"], ["hint", "A pie chart doesn't use horizontal."],
    ["remove"],
  ]);
});
