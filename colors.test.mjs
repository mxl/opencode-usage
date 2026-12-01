import { test } from "node:test";
import assert from "node:assert/strict";
import { compactPercentageParts, percentageParts } from "./colors.js";

const flatten = (text) => percentageParts(text).map(({ text: part }) => part).join("");

test("each value in compact 5h:W:M triplets uses strict 10/30 thresholds", () => {
  const bar = "GO 9:10:29  CH 30:-:0~  PP ?:?:?  AA 8:20:31";
  const parts = percentageParts(bar);
  assert.equal(flatten(bar), bar, "formatting must not rewrite text");
  assert.deepEqual(parts.filter(({ text }) => /^\d+$/.test(text)).map(({ text, color }) => [text, color]), [
    ["9", "#ff6b6b"], ["10", "#facc15"], ["29", "#facc15"],
    ["30", undefined], ["0", "#ff6b6b"],
    ["8", "#ff6b6b"], ["20", "#facc15"], ["31", undefined],
  ]);
});

test("dashboard window labels and percentages stay colored together", () => {
  const dashboard = "  5h:9%    reset 4h · W:30%";
  const parts = percentageParts(dashboard);
  assert.equal(flatten(dashboard), dashboard);
  assert.deepEqual(parts.filter(({ text }) => text.includes(":" )).map(({ text, color }) => [text, color]), [
    ["5h:9%", "#ff6b6b"], ["W:30%", undefined],
  ]);
});

test("clock times and other numbers are never interpreted as quota triplets", () => {
  const clock = "Last fetched 4:15:21 PM · auto-refresh 60s · reset 4h26m";
  const parts = percentageParts(clock);
  assert.deepEqual(parts.map(({ color }) => color).filter(Boolean), []);
  assert.equal(flatten(clock), clock);
});

test("short compact values retain strict thresholds and neutral account labels", () => {
  for (const [value, color] of [["9", "#ff6b6b"], ["10", "#facc15"], ["29", "#facc15"], ["30", undefined]]) {
    const parts = compactPercentageParts(`  AA ${value}~`);
    assert.equal(parts.map((part) => part.text).join(""), `  AA ${value}~`);
    assert.equal(parts[1].color, color);
    assert.equal(parts[0].color, undefined);
    assert.equal(parts[2].color, undefined);
  }
});

test("a reset countdown in a value slot is red and keeps sibling colors", () => {
  const bar = "GO 5:87:2d19h  AA 31m:-:-  CH 8h:-:-";
  const parts = percentageParts(bar);
  assert.equal(flatten(bar), bar);
  assert.deepEqual(parts.filter(({ text }) => /^\d+\S*$/.test(text)).map(({ text, color }) => [text, color]), [
    ["5", "#ff6b6b"], ["87", undefined], ["2d19h", "#ff6b6b"],
    ["31m", "#ff6b6b"], ["8h", "#ff6b6b"],
  ]);
  const compact = compactPercentageParts("GO 2d19h");
  assert.equal(compact.map((part) => part.text).join(""), "GO 2d19h");
  assert.equal(compact[1].color, "#ff6b6b");
  const short = compactPercentageParts("  AA 3h12m~");
  assert.equal(short.map((part) => part.text).join(""), "  AA 3h12m~");
  assert.equal(short[1].color, "#ff6b6b");
  assert.equal(short[2].color, undefined, "the captured marker stays neutral");
});

test("labeled bar values color their countdown red and percentages by threshold", () => {
  assert.deepEqual(compactPercentageParts("GO M:10d18h"), [
    { text: "GO ", color: undefined },
    { text: "M:10d18h", color: "#ff6b6b" },
  ]);
  assert.deepEqual(compactPercentageParts("WE W:3d M:55"), [
    { text: "WE ", color: undefined },
    { text: "W:3d", color: "#ff6b6b" },
    { text: " ", color: undefined },
    { text: "M:55", color: undefined },
  ]);
  const low = compactPercentageParts("MO M:9");
  assert.equal(low[1].color, "#ff6b6b");
  assert.deepEqual(percentageParts("  M:0%    reset 10d18h").filter(({ color }) => color).map(({ text, color }) => [text, color]),
    [["M:0%", "#ff6b6b"]]);
  // An all-disabled source reports its nearest reset in the same slot, so it
  // reads as unavailable rather than as remaining quota.
  assert.deepEqual(compactPercentageParts("CPA 2h"), [
    { text: "CPA ", color: undefined },
    { text: "2h", color: "#ff6b6b" },
  ]);
});

test("durations outside a value slot are not colored", () => {
  const dashboard = "  W:10%    reset 2d21h";
  assert.deepEqual(percentageParts(dashboard).filter(({ color }) => color).map(({ text }) => text), ["W:10%"]);
});
