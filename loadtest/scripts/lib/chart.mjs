// A dependency-free SVG chart: stacked line panels sharing one time axis.

const COLORS = {
  blue: "#2563eb",
  green: "#16a34a",
  orange: "#ea580c",
  red: "#dc2626",
  purple: "#7c3aed",
  gray: "#6b7280",
};
export { COLORS };

const escapeXml = (text) =>
  String(text).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

function niceMax(value) {
  if (value <= 0) return 1;
  const exponent = Math.pow(10, Math.floor(Math.log10(value)));
  const fraction = value / exponent;
  const nice = fraction <= 1 ? 1 : fraction <= 2 ? 2 : fraction <= 5 ? 5 : 10;
  return nice * exponent;
}

const compact = (n) =>
  n >= 10000
    ? `${Math.round(n / 1000)}k`
    : n >= 1000
      ? `${(n / 1000).toFixed(1)}k`
      : String(Math.round(n * 10) / 10);

function panel({ title, series, x, y, width, height, xMax, note }) {
  const left = 62;
  const right = 14;
  const top = 26;
  const bottom = 26;
  const plotW = width - left - right;
  const plotH = height - top - bottom;
  const drawn = series.filter((s) => s.points.length > 0);
  const yMax = niceMax(Math.max(0, ...drawn.flatMap((s) => s.points.map((p) => p.y))));
  const sx = (v) => x + left + (xMax > 0 ? (v / xMax) * plotW : 0);
  const sy = (v) => y + top + plotH - (v / yMax) * plotH;
  const out = [
    `<text x="${x + left}" y="${y + 16}" font-size="13" font-weight="600" fill="#111827">${escapeXml(title)}</text>`,
  ];

  for (let i = 0; i <= 4; i++) {
    const value = (yMax / 4) * i;
    out.push(
      `<line x1="${x + left}" y1="${sy(value)}" x2="${x + left + plotW}" y2="${sy(value)}" stroke="#e5e7eb"/>`,
    );
    out.push(
      `<text x="${x + left - 6}" y="${sy(value) + 4}" font-size="10" text-anchor="end" fill="#6b7280">${compact(value)}</text>`,
    );
  }
  const ticks = 6;
  for (let i = 0; i <= ticks; i++) {
    const value = (xMax / ticks) * i;
    out.push(
      `<text x="${sx(value)}" y="${y + height - 8}" font-size="10" text-anchor="middle" fill="#6b7280">${Math.round(value)}s</text>`,
    );
  }
  if (drawn.length === 0) {
    out.push(
      `<text x="${x + left + plotW / 2}" y="${y + top + plotH / 2}" font-size="12" text-anchor="middle" fill="#9ca3af">${escapeXml(note || "not measured in this run")}</text>`,
    );
  }
  let legendX = x + left + 330;
  for (const s of drawn) {
    const d = s.points
      .map((p, i) => `${i === 0 ? "M" : "L"}${sx(p.x).toFixed(1)},${sy(p.y).toFixed(1)}`)
      .join(" ");
    out.push(`<path d="${d}" fill="none" stroke="${s.color}" stroke-width="1.8"/>`);
    out.push(
      `<line x1="${legendX}" y1="${y + 12}" x2="${legendX + 14}" y2="${y + 12}" stroke="${s.color}" stroke-width="3"/>`,
    );
    out.push(
      `<text x="${legendX + 18}" y="${y + 16}" font-size="11" fill="#374151">${escapeXml(s.name)}</text>`,
    );
    legendX += 22 + s.name.length * 6.2;
  }
  return out.join("\n");
}

/**
 * panels: [{ title, series: [{ name, color, points: [{x, y}] }], note? }]
 * header: lines of text shown above the panels.
 */
export function renderChart({ title, header = [], panels, width = 960, panelHeight = 190 }) {
  const headerHeight = 34 + header.length * 17;
  const xMax = Math.max(
    1,
    ...panels.flatMap((p) => p.series.flatMap((s) => s.points.map((pt) => pt.x))),
  );
  const height = headerHeight + panels.length * panelHeight + 8;
  const parts = [
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${width} ${height}" width="${width}" height="${height}" font-family="Segoe UI, Helvetica, Arial, sans-serif">`,
    `<rect width="${width}" height="${height}" fill="#ffffff"/>`,
    `<text x="20" y="24" font-size="16" font-weight="700" fill="#111827">${escapeXml(title)}</text>`,
    ...header.map(
      (line, i) =>
        `<text x="20" y="${44 + i * 17}" font-size="12" fill="#374151">${escapeXml(line)}</text>`,
    ),
  ];
  panels.forEach((p, i) => {
    parts.push(
      panel({ ...p, x: 0, y: headerHeight + i * panelHeight, width, height: panelHeight, xMax }),
    );
  });
  parts.push("</svg>");
  return parts.join("\n");
}

/**
 * Grouped bar chart. groups: [{ label, bars: [{ name, color, value }] }]
 * target: optional { value, label } drawn as a dashed line.
 */
export function renderBars({
  title,
  subtitle = "",
  yLabel = "",
  groups,
  target,
  width = 960,
  height = 360,
}) {
  const left = 70;
  const right = 20;
  const top = 64;
  const bottom = 64;
  const plotW = width - left - right;
  const plotH = height - top - bottom;
  const maxValue = niceMax(
    Math.max(target?.value ?? 0, ...groups.flatMap((g) => g.bars.map((b) => b.value))),
  );
  const sy = (v) => top + plotH - (v / maxValue) * plotH;
  const out = [
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${width} ${height}" width="${width}" height="${height}" font-family="Segoe UI, Helvetica, Arial, sans-serif">`,
    `<rect width="${width}" height="${height}" fill="#ffffff"/>`,
    `<text x="20" y="24" font-size="16" font-weight="700" fill="#111827">${escapeXml(title)}</text>`,
    `<text x="20" y="44" font-size="12" fill="#374151">${escapeXml(subtitle)}</text>`,
    `<text x="14" y="${top + plotH / 2}" font-size="11" fill="#6b7280" transform="rotate(-90 14 ${top + plotH / 2})" text-anchor="middle">${escapeXml(yLabel)}</text>`,
  ];
  for (let i = 0; i <= 4; i++) {
    const value = (maxValue / 4) * i;
    out.push(
      `<line x1="${left}" y1="${sy(value)}" x2="${left + plotW}" y2="${sy(value)}" stroke="#e5e7eb"/>`,
    );
    out.push(
      `<text x="${left - 6}" y="${sy(value) + 4}" font-size="10" text-anchor="end" fill="#6b7280">${compact(value)}</text>`,
    );
  }
  const groupW = plotW / groups.length;
  const names = new Map();
  groups.forEach((group, gi) => {
    const barW = Math.min(46, (groupW * 0.8) / group.bars.length);
    const start = left + gi * groupW + (groupW - barW * group.bars.length) / 2;
    group.bars.forEach((bar, bi) => {
      names.set(bar.name, bar.color);
      const x = start + bi * barW;
      const y = sy(bar.value);
      out.push(
        `<rect x="${x.toFixed(1)}" y="${y.toFixed(1)}" width="${(barW - 3).toFixed(1)}" height="${(top + plotH - y).toFixed(1)}" fill="${bar.color}"/>`,
      );
      out.push(
        `<text x="${(x + (barW - 3) / 2).toFixed(1)}" y="${(y - 4).toFixed(1)}" font-size="10" text-anchor="middle" fill="#111827">${compact(bar.value)}</text>`,
      );
    });
    out.push(
      `<text x="${(left + gi * groupW + groupW / 2).toFixed(1)}" y="${top + plotH + 18}" font-size="12" text-anchor="middle" fill="#111827">${escapeXml(group.label)}</text>`,
    );
  });
  if (target) {
    out.push(
      `<line x1="${left}" y1="${sy(target.value)}" x2="${left + plotW}" y2="${sy(target.value)}" stroke="#dc2626" stroke-width="1.5" stroke-dasharray="6 4"/>`,
    );
    out.push(
      `<text x="${left + 6}" y="${sy(target.value) - 5}" font-size="11" text-anchor="start" fill="#dc2626">${escapeXml(target.label)}</text>`,
    );
  }
  let legendX = left;
  for (const [name, color] of names) {
    out.push(`<rect x="${legendX}" y="${height - 22}" width="12" height="12" fill="${color}"/>`);
    out.push(
      `<text x="${legendX + 17}" y="${height - 12}" font-size="11" fill="#374151">${escapeXml(name)}</text>`,
    );
    legendX += 30 + name.length * 6.4;
  }
  out.push("</svg>");
  return out.join("\n");
}
