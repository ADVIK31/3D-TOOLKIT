import { contrastRatio, defineTool, deltaE, parseColor, resolveProjectRoot, rgbToHsl, toHex } from '@3dx/core';

interface Input {
  observedColors: string[];
  observedFonts?: string[];
  projectRoot: string;
}

interface Cluster {
  hex: string;
  members: string[];
  count: number;
  h: number;
  s: number;
  l: number;
}

const RATIOS = [1.125, 1.2, 1.25, 1.333, 1.414, 1.5, 1.618];
const rgb = (hex: string) => parseColor(hex)!;

function cluster(colors: string[], warnings: string[]): Cluster[] {
  const freq = new Map<string, number>();
  for (const raw of colors) {
    const c = parseColor(raw);
    if (!c) {
      warnings.push(`Unrecognised colour ignored: ${raw.slice(0, 30)}`);
      continue;
    }
    if (c.a === 0) continue;
    const hex = toHex(c);
    freq.set(hex, (freq.get(hex) ?? 0) + 1);
  }
  const clusters: Cluster[] = [];
  for (const [hex, n] of [...freq.entries()].sort((a, b) => b[1] - a[1])) {
    const match = clusters.find((cl) => deltaE(rgb(cl.hex), rgb(hex)) <= 10);
    if (match) {
      match.members.push(hex);
      match.count += n;
    } else clusters.push({ hex, members: [hex], count: n, ...rgbToHsl(rgb(hex)) });
  }
  return clusters.sort((a, b) => b.count - a.count);
}

function parseFont(entry: string): { family: string; sizes: number[] } {
  const sizes: number[] = [];
  const rest = entry.replace(/(\d+(?:\.\d+)?)\s*(px|rem|pt)\b/gi, (_m, n: string, unit: string) => {
    const v = parseFloat(n) * (unit.toLowerCase() === 'rem' ? 16 : unit.toLowerCase() === 'pt' ? 4 / 3 : 1);
    if (v >= 6 && v <= 400) sizes.push(Math.round(v * 100) / 100);
    return ' ';
  });
  const family = rest.split(',')[0]!.replace(/["']/g, '').replace(/\b([1-9]00|bold|normal|italic|regular|medium|semibold)\b/gi, ' ').replace(/[/|]/g, ' ').replace(/\s+/g, ' ').trim();
  return { family, sizes };
}

export function buildTokens(observedColors: string[], observedFonts: string[]) {
  const warnings: string[] = [];
  const clusters = cluster(observedColors, warnings);
  const fonts = observedFonts.map(parseFont);
  if (clusters.length === 0) {
    warnings.push('No usable observed colours were supplied; provide hints (e.g. from reference_analyzer or screenshot_analyzer).');
    return { colorRoles: {}, typeScale: {}, spacingScale: {}, components: {}, consistencyWarnings: warnings, observed: { colors: [], fonts: [] } };
  }

  for (const cl of clusters) {
    if (cl.members.length > 1) warnings.push(`Multiple near-identical colours (${cl.members.join(', ')}); consolidate to one token (${cl.hex}).`);
  }

  const isNeutral = (c: Cluster): boolean => c.s < 0.15 || c.l > 0.95 || c.l < 0.08;
  const neutrals = clusters.filter(isNeutral);
  const chromatic = clusters.filter((c) => !isNeutral(c));
  const dark = neutrals.length > 0 && neutrals[0]!.l < 0.4;
  const byLight = [...neutrals].sort((a, b) => a.l - b.l);
  const darkest = byLight[0];
  const lightest = byLight[byLight.length - 1];
  let background = (dark ? darkest : lightest)?.hex;
  let text = (dark ? lightest : darkest)?.hex;
  const suggestedRoles: string[] = [];
  if (!background || (!dark && rgb(background).r < 128)) {
    background = '#ffffff';
    suggestedRoles.push('background');
  }
  if (!text || text === background || contrastRatio(rgb(text), rgb(background)) < 3) {
    text = contrastRatio(rgb('#111111'), rgb(background)) >= contrastRatio(rgb('#f5f5f5'), rgb(background)) ? '#111111' : '#f5f5f5';
    suggestedRoles.push('text');
  }
  const mix = (a: string, b: string, t: number): string => {
    const x = rgb(a), y = rgb(b);
    return toHex({ r: x.r + (y.r - x.r) * t, g: x.g + (y.g - x.g) * t, b: x.b + (y.b - x.b) * t });
  };
  const colorRoles: Record<string, string> = { background, text, surface: mix(background, text, 0.04), border: mix(background, text, 0.15) };
  suggestedRoles.push('surface', 'border');
  const [primary, secondary, accent] = chromatic;
  colorRoles.primary = primary?.hex ?? text;
  if (!primary) suggestedRoles.push('primary');
  if (secondary) colorRoles.secondary = secondary.hex;
  if (accent) colorRoles.accent = accent.hex;

  if (chromatic.length > 5) warnings.push(`${chromatic.length} distinct chromatic colours observed; most systems need 2-4.`);
  const textRatio = contrastRatio(rgb(colorRoles.text!), rgb(background));
  if (textRatio < 4.5) warnings.push(`Text/background contrast is ${textRatio.toFixed(2)}:1, below WCAG AA (4.5:1).`);
  const primaryRatio = contrastRatio(rgb(colorRoles.primary), rgb(background));
  if (primaryRatio < 3) warnings.push(`Primary colour has ${primaryRatio.toFixed(2)}:1 contrast on the background; below 3:1 for UI components.`);

  const families = [...new Set(fonts.map((f) => f.family).filter(Boolean))];
  if (families.length > 2) warnings.push(`${families.length} font families observed (${families.join(', ')}); consider limiting to two.`);
  const sizes = [...new Set(fonts.flatMap((f) => f.sizes))].sort((a, b) => a - b);
  const base = sizes.filter((s) => s >= 14 && s <= 18).sort((a, b) => Math.abs(a - 16) - Math.abs(b - 16))[0] ?? 16;
  const above = sizes.filter((s) => s >= base);
  const steps = above.slice(1).map((s, i) => s / above[i]!).filter((r) => r > 1.05 && r < 2).sort((a, b) => a - b);
  const median = steps.length ? steps[Math.floor(steps.length / 2)]! : 1.25;
  const ratio = RATIOS.reduce((best, r) => (Math.abs(r - median) < Math.abs(best - median) ? r : best), RATIOS[0]!);
  const px = (step: number): string => `${Math.round(base * ratio ** step)}px`;
  const typeScale: Record<string, unknown> = {
    base: `${base}px`, ratio,
    small: px(-1), body: px(0), h6: px(0), h5: px(1), h4: px(2), h3: px(3), h2: px(4), h1: px(5),
  };
  const headingFamily = [...fonts].filter((f) => f.family && f.sizes.length).sort((a, b) => Math.max(...b.sizes) - Math.max(...a.sizes))[0]?.family ?? families[0];
  if (headingFamily) typeScale.fontFamilies = { heading: headingFamily, body: families.find((f) => f !== headingFamily) ?? headingFamily };
  const scaleValues = [-1, 0, 1, 2, 3, 4, 5].map((s) => base * ratio ** s);
  for (const s of sizes) {
    const nearest = scaleValues.reduce((b, v) => (Math.abs(v - s) < Math.abs(b - s) ? v : b), scaleValues[0]!);
    if (Math.abs(nearest - s) / s > 0.08) warnings.push(`Observed font size ${s}px is off the suggested scale (nearest step ${Math.round(nearest)}px).`);
  }

  const spacingScale = { unit: 4, xs: '4px', sm: '8px', md: '16px', lg: '24px', xl: '32px', '2xl': '48px', '3xl': '64px' };
  const onPrimary = contrastRatio(rgb('#ffffff'), rgb(colorRoles.primary)) >= contrastRatio(rgb('#000000'), rgb(colorRoles.primary)) ? '#ffffff' : '#000000';
  const components = {
    button: { background: 'colorRoles.primary', color: onPrimary, paddingBlock: 'spacingScale.sm', paddingInline: 'spacingScale.md', borderRadius: '8px', fontSize: 'typeScale.body' },
    card: { background: 'colorRoles.surface', border: '1px solid colorRoles.border', padding: 'spacingScale.lg', borderRadius: '12px' },
  };

  return {
    colorRoles,
    typeScale,
    spacingScale,
    components,
    consistencyWarnings: warnings,
    observed: {
      colors: clusters.map((c) => ({ hex: c.hex, members: c.members, count: c.count })),
      fonts: families.map((family) => ({ family, sizes: [...new Set(fonts.filter((f) => f.family === family).flatMap((f) => f.sizes))] })),
    },
    provenance: {
      observed: 'measured from your input',
      colorRoles: `inferred: role assignment is heuristic${suggestedRoles.length ? `; suggested (not observed): ${suggestedRoles.join(', ')}` : ''}`,
      typeScale: 'suggested',
      spacingScale: 'suggested',
      components: 'suggested',
    },
  };
}

export const designIntelligenceTool = defineTool<Input, Record<string, unknown>>({
  name: 'design_intelligence',
  title: 'Design Intelligence',
  description:
    'Clusters observed colours and fonts into design tokens (colour roles, type scale, spacing, button/card specs) and reports inconsistencies (near-duplicate colours, weak contrast, off-scale sizes). ' +
    'Observed values are listed under "observed"; everything else is an inferred or suggested recommendation. Does NOT judge brand intent or visual quality.',
  inputSchema: {
    type: 'object',
    properties: {
      observedColors: { type: 'array', items: { type: 'string', maxLength: 64 }, maxItems: 2000 },
      observedFonts: { type: 'array', items: { type: 'string', maxLength: 200 }, maxItems: 500, description: 'Font family names, optionally with sizes, e.g. "Inter 32px".' },
      projectRoot: { type: 'string' },
    },
    required: ['observedColors', 'projectRoot'],
    additionalProperties: false,
  },
  outputSchema: {
    type: 'object',
    properties: {
      colorRoles: { type: 'object' },
      typeScale: { type: 'object' },
      spacingScale: { type: 'object' },
      components: { type: 'object' },
      consistencyWarnings: { type: 'array', items: { type: 'string' } },
      observed: { type: 'object' },
      provenance: { type: 'object' },
    },
    required: ['colorRoles', 'typeScale', 'spacingScale'],
    additionalProperties: false,
  },
  annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  deterministic: true,
  dependencies: [],
  writes: false,
  async handler(input, ctx) {
    resolveProjectRoot(input.projectRoot, ctx.config);
    return buildTokens(input.observedColors, input.observedFonts ?? []);
  },
});
