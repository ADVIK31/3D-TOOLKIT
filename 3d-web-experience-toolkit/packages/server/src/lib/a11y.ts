/** In-page accessibility heuristics (self-contained: serialised by Playwright). Complements, not replaces, axe-core. */
export function a11yAudit(): { issues: Array<{ rule: string; severity: 'serious' | 'moderate'; count: number; examples: string[] }>; contrastUnknown: number } {
  const found = new Map<string, { severity: 'serious' | 'moderate'; count: number; examples: string[] }>();
  const describe = (el: Element): string =>
    (el.tagName.toLowerCase() + (el.id ? `#${el.id}` : '') + Array.from(el.classList).slice(0, 2).map((c) => `.${c}`).join('')).slice(0, 80);
  const add = (rule: string, severity: 'serious' | 'moderate', example: string): void => {
    const e = found.get(rule) ?? { severity, count: 0, examples: [] };
    e.count++;
    if (e.examples.length < 5) e.examples.push(example);
    found.set(rule, e);
  };
  const visible = (el: Element): boolean => {
    const r = el.getBoundingClientRect();
    const cs = getComputedStyle(el);
    return r.width > 0 && r.height > 0 && cs.visibility !== 'hidden' && cs.display !== 'none';
  };
  const named = (el: Element): boolean =>
    !!(el.textContent?.trim() || el.getAttribute('aria-label')?.trim() || el.getAttribute('aria-labelledby') || el.getAttribute('title')?.trim() ||
      el.querySelector('img[alt]:not([alt=""]), svg title') || (el as HTMLInputElement).value);

  if (!document.documentElement.lang) add('html-missing-lang', 'serious', 'html');
  if (!document.title.trim()) add('document-missing-title', 'serious', 'head');
  document.querySelectorAll('img:not([alt])').forEach((i) => add('image-missing-alt', 'serious', describe(i)));
  document.querySelectorAll('button, a[href], [role="button"], [role="link"]').forEach((el) => {
    if (visible(el) && !named(el)) add('control-missing-name', 'serious', describe(el));
  });
  document.querySelectorAll('input:not([type="hidden"]):not([type="submit"]):not([type="button"]), select, textarea').forEach((el) => {
    const i = el as HTMLInputElement;
    if (visible(el) && !(i.labels?.length || el.getAttribute('aria-label') || el.getAttribute('aria-labelledby') || el.getAttribute('title'))) add('form-control-missing-label', 'serious', describe(el));
  });
  const levels = Array.from(document.querySelectorAll('h1,h2,h3,h4,h5,h6')).map((h) => Number(h.tagName[1]));
  const h1s = levels.filter((l) => l === 1).length;
  if (h1s === 0) add('page-missing-h1', 'moderate', 'body');
  if (h1s > 1) add('multiple-h1', 'moderate', 'h1');
  levels.forEach((l, i) => {
    if (i > 0 && l - levels[i - 1]! > 1) add('heading-level-skipped', 'moderate', `h${levels[i - 1]} -> h${l}`);
  });
  const ids = new Set<string>();
  document.querySelectorAll('[id]').forEach((el) => {
    if (ids.has(el.id)) add('duplicate-id', 'moderate', `#${el.id}`);
    ids.add(el.id);
  });
  document.querySelectorAll('canvas').forEach((c) => {
    if (visible(c) && !c.getAttribute('aria-label') && !c.textContent?.trim() && c.getAttribute('aria-hidden') !== 'true' && !c.closest('[aria-label], [aria-hidden="true"]'))
      add('canvas-without-text-alternative', 'moderate', describe(c));
  });

  // contrast of text nodes against the nearest solid ancestor background
  const parse = (s: string): [number, number, number, number] | null => {
    const m = s.match(/^rgba?\(\s*([\d.]+)[,\s]+([\d.]+)[,\s]+([\d.]+)(?:[,\s/]+([\d.]+))?/);
    return m ? [Number(m[1]), Number(m[2]), Number(m[3]), m[4] === undefined ? 1 : Number(m[4])] : null;
  };
  const lum = (c: number[]): number => {
    const f = (v: number): number => (v / 255 <= 0.03928 ? v / 255 / 12.92 : Math.pow((v / 255 + 0.055) / 1.055, 2.4));
    return 0.2126 * f(c[0]!) + 0.7152 * f(c[1]!) + 0.0722 * f(c[2]!);
  };
  let contrastUnknown = 0;
  let checked = 0;
  for (const el of Array.from(document.body.querySelectorAll('*'))) {
    if (checked >= 300) break;
    if (!Array.from(el.childNodes).some((n) => n.nodeType === 3 && n.textContent?.trim()) || !visible(el)) continue;
    checked++;
    const cs = getComputedStyle(el);
    const fg = parse(cs.color);
    let bg: [number, number, number, number] | null = null;
    let cur: Element | null = el;
    let unknown = false;
    while (cur) {
      const s = getComputedStyle(cur);
      if (s.backgroundImage !== 'none') { unknown = true; break; }
      const c = parse(s.backgroundColor);
      if (c && c[3] >= 0.95) { bg = c; break; }
      if (c && c[3] > 0) { unknown = true; break; }
      cur = cur.parentElement;
    }
    if (unknown || !fg || fg[3] < 0.95) { contrastUnknown++; continue; }
    const b = bg ?? [255, 255, 255, 1];
    const [hi, lo] = [lum(fg), lum(b)].sort((x, y) => y - x);
    const ratio = (hi! + 0.05) / (lo! + 0.05);
    const size = parseFloat(cs.fontSize);
    const large = size >= 24 || (size >= 18.66 && Number(cs.fontWeight) >= 700);
    if (ratio < (large ? 3 : 4.5)) add('low-contrast-text', 'serious', `${describe(el)} (${ratio.toFixed(2)}:1)`);
  }
  return { issues: [...found.entries()].map(([rule, v]) => ({ rule, ...v })), contrastUnknown };
}

/** Moves the sequential-focus starting point back to the top, so the tab walk does not depend on earlier actions. */
export function resetFocus(): void {
  const body = document.body;
  const previous = body.getAttribute('tabindex');
  body.setAttribute('tabindex', '-1');
  body.focus();
  if (previous === null) body.removeAttribute('tabindex');
  else body.setAttribute('tabindex', previous);
}

export function activeElementDescriptor(): string | null {
  const el = document.activeElement;
  if (!el || el === document.body) return null;
  return (el.tagName.toLowerCase() + (el.id ? `#${el.id}` : '') + ' ' + (el.getAttribute('aria-label') ?? el.textContent ?? '').trim().slice(0, 40)).trim();
}
