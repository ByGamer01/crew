#!/usr/bin/env node
/**
 * crew's UI budget: two things that break quietly.
 *
 *   npm run ui:audit
 *
 * Contrast is measured on the pairs the CSS actually paints (text colour and
 * the background of the same rule), with `var(--token)` resolved first, because
 * the failures are pairings and not tokens. Animation is measured as duration:
 * a transition that lingers and an infinite pulse are what make a small app
 * feel slow, and both are visible in the stylesheet. No browser, no deps.
 *
 * Exits non-zero when either budget is missed, so it can gate a change.
 */
import { readFileSync } from 'node:fs';
import path from 'node:path';

const root = path.resolve(import.meta.dirname, '..');
const file = path.join(root, 'src/web/index.html');
const css = readFileSync(file, 'utf8');

const MIN_CONTRAST = 4.5;
const LARGE_CONTRAST = 3;
const MAX_TRANSITION_MS = 600;
const MAX_ANIMATION_MS = 3000;

function channels(value) {
  const hex = value.trim().match(/^#([0-9a-f]{3}|[0-9a-f]{6})$/i);
  if (hex) {
    const digits = hex[1].length === 3 ? hex[1].split('').map((d) => d + d).join('') : hex[1];
    return [0, 2, 4].map((i) => parseInt(digits.slice(i, i + 2), 16) / 255);
  }
  const rgb = value.trim().match(/^rgba?\(([^)]+)\)$/i);
  if (rgb) {
    const parts = rgb[1].split(/[\s,/]+/).filter(Boolean).map(Number);
    if (parts.length >= 3) return parts.slice(0, 3).map((n) => n / 255);
  }
  return null;
}

function luminance([r, g, b]) {
  const channel = (c) => (c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4);
  return 0.2126 * channel(r) + 0.7152 * channel(g) + 0.0722 * channel(b);
}

function ratio(a, b) {
  const [light, dark] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (light + 0.05) / (dark + 0.05);
}

// --- palette ---------------------------------------------------------------
const palette = new Map();
for (const match of css.matchAll(/--([\w-]+):\s*([^;]+);/g)) {
  if (!channels(match[2])) continue;
  palette.set(match[1], match[2].trim());
}

const resolve = (value) => {
  const variable = value.trim().match(/^var\(--([\w-]+)\)$/);
  return variable ? palette.get(variable[1]) ?? null : value.trim();
};

// --- rules -----------------------------------------------------------------
const failures = [];
const rows = [];
let checked = 0;

for (const rule of css.matchAll(/([^{}]+)\{([^{}]+)\}/g)) {
  const [, selector = '', body = ''] = rule;
  if (selector.trim().startsWith('@') || selector.includes(';')) continue;
  const foreground = body.match(/(?:^|[;\s])color:\s*([^;]+);/);
  const background = body.match(/background(?:-color)?:\s*([^;]+);/);
  if (!foreground || !background) continue;

  const fg = channels(resolve(foreground[1]) ?? '');
  const bg = channels(resolve(background[1]) ?? '');
  if (!fg || !bg) continue;

  const size = Number(body.match(/font-size:\s*([\d.]+)px/)?.[1] ?? 0);
  const bold = /font-weight:\s*(?:bold|[6-9]00)/.test(body);
  const needed = size >= 24 || (bold && size >= 18.66) ? LARGE_CONTRAST : MIN_CONTRAST;
  const measured = ratio(fg, bg);
  checked += 1;
  const label = selector.trim().replace(/\s+/g, ' ').slice(0, 44);
  rows.push({ label, measured, needed });
  if (measured + 0.005 < needed) {
    failures.push(`contrast ${measured.toFixed(2)} < ${needed} in ${label}`);
  }
}

// --- motion ----------------------------------------------------------------
let motionChecked = 0;
for (const match of css.matchAll(/(transitions?|animation):\s*([^;}]+)/g)) {
  const property = match[1];
  const value = match[2];
  const durations = [...value.matchAll(/([\d.]+)(m?s)\b/g)].map(([, n, unit]) =>
    unit === 'ms' ? Number(n) : Number(n) * 1000,
  );
  for (const ms of durations) {
    motionChecked += 1;
    if (property === 'transition' && ms > MAX_TRANSITION_MS) {
      failures.push(`transition ${ms}ms > ${MAX_TRANSITION_MS}ms in "${value.trim()}"`);
    }
    if (property === 'animation' && ms > MAX_ANIMATION_MS) {
      failures.push(`animation ${ms}ms > ${MAX_ANIMATION_MS}ms in "${value.trim()}"`);
    }
  }
  if (value.includes('infinite') && !css.includes('prefers-reduced-motion')) {
    failures.push(`"${value.trim()}" loops forever and nothing honours prefers-reduced-motion`);
  }
}

// --- report ----------------------------------------------------------------
const worst = rows.sort((a, b) => a.measured - b.measured).slice(0, 5);
console.log(`ui audit · ${path.relative(root, file)}`);
console.log(`  palette tokens: ${palette.size}`);
console.log(`  contrast pairs: ${checked}`);
for (const row of worst) {
  console.log(`    ${row.measured.toFixed(2)} (needs ${row.needed})  ${row.label}`);
}
console.log(`  motion values: ${motionChecked}`);

if (failures.length) {
  console.log('\nfailed:');
  for (const failure of failures) console.log(`  - ${failure}`);
  process.exit(1);
}
console.log('\nok: contrast and motion inside budget');
