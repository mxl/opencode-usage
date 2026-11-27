// Keep account names neutral. Color dashboard window/value pairs and each
// number in a compact 5h:W:M triplet independently.
//
// A spent window occupies its value slot with a reset countdown instead of a
// zero (see model.countdown): 2d21h, 3d, 5h, 3h12m or 31m. The window has no
// quota left, so the countdown is red no matter how far away the reset is.
const RESET = "(?:\\d+d(?:\\d+h)?|\\d+h(?:\\d+m)?|\\d+m)";
const VALUE = `(?:${RESET}|-|\\?|\\d+)`;
const NUMERIC = /^-?\d+$/;
const DURATION = new RegExp(`^${RESET}$`);
const EXHAUSTED = "#ff6b6b";

function colorFor(value) {
  return value < 10 ? EXHAUSTED : value < 30 ? "#facc15" : undefined;
}

function valueColor(value) {
  if (NUMERIC.test(value)) return colorFor(Number(value));
  return DURATION.test(value) ? EXHAUSTED : undefined;
}

const TRIPLETS = new RegExp(
  `(^| {2}| · )([A-Z][A-Z0-9]*(?:\\.[A-Z0-9]+)?) (${VALUE}:${VALUE}:${VALUE})(~*)`, "g");
const COMPACT = new RegExp(`^( *)([A-Z][A-Z0-9]*(?:\\.[A-Z0-9]+)?) (${VALUE})(~*)$`);

// Dashboard rows and the labeled bar form (`GO M:10d18h`) pair a window label
// with a value; the value may be a percentage or a reset countdown.
const LABELED = new RegExp(`((?:\\d+(?:m|h|d)|W|M):(?:${RESET}|\\d+(?:\\.\\d+)?%?))`, "g");
const LABELED_VALUE = new RegExp(`^(?:\\d+(?:m|h|d)|W|M):(${RESET}|\\d+(?:\\.\\d+)?)%?$`);

function labeledParts(text) {
  return text.split(LABELED).filter(Boolean).map((part) => {
    const match = LABELED_VALUE.exec(part);
    if (!match) return { text: part, color: undefined };
    const numeric = Number(match[1]);
    return { text: part, color: Number.isFinite(numeric) && !DURATION.test(match[1]) ? colorFor(numeric) : EXHAUSTED };
  });
}

export function percentageParts(text) {
  const parts = [];
  let cursor = 0;
  for (const match of text.matchAll(TRIPLETS)) {
    const start = match.index;
    parts.push(...labeledParts(text.slice(cursor, start)));
    parts.push({ text: `${match[1]}${match[2]} `, color: undefined });
    match[3].split(":").forEach((value, index) => {
      if (index) parts.push({ text: ":", color: undefined });
      parts.push({ text: value, color: valueColor(value) });
    });
    if (match[4]) parts.push({ text: match[4], color: undefined });
    cursor = start + match[0].length;
  }
  parts.push(...labeledParts(text.slice(cursor)));
  return parts;
}

// The bar supplies a single group here, avoiding accidental coloring of
// unrelated numbers in dashboard text.
export function compactPercentageParts(text) {
  const match = COMPACT.exec(text);
  if (!match) return percentageParts(text);
  return [
    { text: `${match[1]}${match[2]} `, color: undefined },
    { text: match[3], color: valueColor(match[3]) },
    ...(match[4] ? [{ text: match[4], color: undefined }] : []),
  ];
}
