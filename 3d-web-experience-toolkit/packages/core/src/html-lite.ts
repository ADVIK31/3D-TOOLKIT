/**
 * A small, tolerant, iterative HTML parser used for *static* analysis when no browser is available.
 * It is deliberately not a spec-compliant parser: it builds a tag tree, ignores comments/doctype and keeps raw-text
 * elements (script/style) opaque. Depth and node count are capped so hostile documents cannot exhaust memory or stack.
 */
export interface HtmlNode {
  tag: string;
  id?: string;
  classes?: string[];
  attrs?: Record<string, string>;
  text?: string;
  children: HtmlNode[];
}

export interface ParsedHtml {
  root: HtmlNode;
  truncated: boolean;
  nodeCount: number;
}

const VOID = new Set(['area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input', 'link', 'meta', 'param', 'source', 'track', 'wbr']);
const RAW = new Set(['script', 'style', 'textarea', 'title']);
const AUTO_CLOSE: Record<string, string[]> = {
  li: ['li'], p: ['p'], option: ['option'], dt: ['dt', 'dd'], dd: ['dt', 'dd'], tr: ['tr', 'td', 'th'], td: ['td', 'th'], th: ['td', 'th'],
};

const ATTR_RE = /([^\s"'<>/=]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;

export function parseHtml(html: string, limits: { maxNodes?: number; maxDepth?: number } = {}): ParsedHtml {
  const maxNodes = limits.maxNodes ?? 5000;
  const maxDepth = limits.maxDepth ?? 64;
  const root: HtmlNode = { tag: '#document', children: [] };
  const stack: HtmlNode[] = [root];
  let nodeCount = 0;
  let truncated = false;
  let i = 0;
  const n = html.length;

  const appendText = (text: string): void => {
    const t = text.replace(/\s+/g, ' ').trim();
    if (!t) return;
    const top = stack[stack.length - 1]!;
    top.text = ((top.text ? top.text + ' ' : '') + t).slice(0, 120);
  };

  while (i < n) {
    const lt = html.indexOf('<', i);
    if (lt < 0) {
      appendText(html.slice(i));
      break;
    }
    if (lt > i) appendText(html.slice(i, lt));
    if (html.startsWith('<!--', lt)) {
      const end = html.indexOf('-->', lt + 4);
      i = end < 0 ? n : end + 3;
      continue;
    }
    if (html.startsWith('<![CDATA[', lt)) {
      const end = html.indexOf(']]>', lt);
      i = end < 0 ? n : end + 3;
      continue;
    }
    if (html[lt + 1] === '!' || html[lt + 1] === '?') {
      const end = html.indexOf('>', lt);
      i = end < 0 ? n : end + 1;
      continue;
    }
    if (html[lt + 1] === '/') {
      const end = html.indexOf('>', lt);
      const name = html.slice(lt + 2, end < 0 ? n : end).trim().toLowerCase();
      for (let d = stack.length - 1; d > 0; d--) {
        if (stack[d]!.tag === name) {
          stack.length = d;
          break;
        }
      }
      i = end < 0 ? n : end + 1;
      continue;
    }
    const nameMatch = /^<([a-zA-Z][^\s/>]*)/.exec(html.slice(lt, lt + 64));
    if (!nameMatch) {
      appendText('<');
      i = lt + 1;
      continue;
    }
    const tag = nameMatch[1]!.toLowerCase();
    // find end of start tag, respecting quotes
    let j = lt + nameMatch[0].length;
    let quote = '';
    while (j < n) {
      const ch = html[j]!;
      if (quote) {
        if (ch === quote) quote = '';
      } else if (ch === '"' || ch === "'") quote = ch;
      else if (ch === '>') break;
      j++;
    }
    const rawAttrs = html.slice(lt + nameMatch[0].length, j);
    const selfClosing = rawAttrs.trimEnd().endsWith('/');
    i = j + 1;

    const closers = AUTO_CLOSE[tag];
    if (closers && closers.includes(stack[stack.length - 1]!.tag)) stack.pop();

    if (nodeCount >= maxNodes) {
      truncated = true;
      if (RAW.has(tag)) {
        const end = html.toLowerCase().indexOf(`</${tag}`, i);
        i = end < 0 ? n : html.indexOf('>', end) + 1 || n;
      }
      continue;
    }
    const node: HtmlNode = { tag, children: [] };
    const attrs: Record<string, string> = {};
    for (const m of rawAttrs.matchAll(ATTR_RE)) {
      const k = m[1]!.toLowerCase();
      if (k === '/') continue;
      attrs[k] = m[2] ?? m[3] ?? m[4] ?? '';
    }
    if (attrs.id) node.id = attrs.id;
    if (attrs.class) node.classes = attrs.class.split(/\s+/).filter(Boolean);
    if (Object.keys(attrs).length) node.attrs = attrs;

    if (stack.length > maxDepth) {
      truncated = true;
    } else {
      stack[stack.length - 1]!.children.push(node);
      nodeCount++;
    }

    if (RAW.has(tag) && !selfClosing) {
      const end = html.toLowerCase().indexOf(`</${tag}`, i);
      const body = html.slice(i, end < 0 ? n : end);
      if (tag === 'title' || tag === 'textarea') node.text = body.replace(/\s+/g, ' ').trim().slice(0, 200);
      else node.text = undefined;
      (node as HtmlNode & { raw?: string }).raw = body;
      i = end < 0 ? n : (html.indexOf('>', end) + 1 || n);
      continue;
    }
    if (!VOID.has(tag) && !selfClosing && stack.length <= maxDepth) stack.push(node);
  }
  return { root, truncated, nodeCount };
}

export function walk(node: HtmlNode, visit: (n: HtmlNode) => void): void {
  const stack: HtmlNode[] = [node];
  while (stack.length) {
    const cur = stack.pop()!;
    visit(cur);
    for (let k = cur.children.length - 1; k >= 0; k--) stack.push(cur.children[k]!);
  }
}

export interface StaticFacts {
  title?: string;
  lang?: string;
  viewport?: string;
  description?: string;
  images: string[];
  scripts: string[];
  stylesheets: string[];
  colors: Record<string, number>;
  fonts: Record<string, number>;
}

const COLOR_RE = /#(?:[0-9a-fA-F]{8}|[0-9a-fA-F]{6}|[0-9a-fA-F]{3,4})\b|\b(?:rgba?|hsla?)\([^)]{3,60}\)/g;

/** Pulls assets, meta tags and literal colours/fonts out of the parsed tree (inline styles and <style> blocks only). */
export function extractStaticFacts(parsed: ParsedHtml): StaticFacts {
  const facts: StaticFacts = { images: [], scripts: [], stylesheets: [], colors: {}, fonts: {} };
  const addCss = (css: string): void => {
    for (const m of css.matchAll(COLOR_RE)) facts.colors[m[0].toLowerCase()] = (facts.colors[m[0].toLowerCase()] ?? 0) + 1;
    for (const m of css.matchAll(/font-family\s*:\s*([^;}]+)/gi)) {
      const fam = m[1]!.trim().replace(/\s*!important/i, '');
      facts.fonts[fam] = (facts.fonts[fam] ?? 0) + 1;
    }
    for (const m of css.matchAll(/url\(\s*['"]?([^'")]+)['"]?\s*\)/gi)) {
      if (!m[1]!.startsWith('data:')) facts.images.push(m[1]!);
    }
  };
  walk(parsed.root, (n) => {
    const a = n.attrs ?? {};
    switch (n.tag) {
      case 'html':
        if (a.lang) facts.lang = a.lang;
        break;
      case 'title':
        if (n.text && !facts.title) facts.title = n.text;
        break;
      case 'meta':
        if (a.name?.toLowerCase() === 'viewport' && a.content) facts.viewport = a.content;
        if (a.name?.toLowerCase() === 'description' && a.content) facts.description = a.content;
        break;
      case 'img':
        if (a.src) facts.images.push(a.src);
        if (a.srcset) for (const part of a.srcset.split(',')) { const u = part.trim().split(/\s+/)[0]; if (u) facts.images.push(u); }
        break;
      case 'source':
        if (a.src) facts.images.push(a.src);
        if (a.srcset) for (const part of a.srcset.split(',')) { const u = part.trim().split(/\s+/)[0]; if (u) facts.images.push(u); }
        break;
      case 'video':
        if (a.poster) facts.images.push(a.poster);
        break;
      case 'script':
        if (a.src) facts.scripts.push(a.src);
        break;
      case 'link':
        if (a.href && /\bstylesheet\b/i.test(a.rel ?? '')) facts.stylesheets.push(a.href);
        else if (a.href && /\bicon\b/i.test(a.rel ?? '')) facts.images.push(a.href);
        break;
      case 'style':
        addCss((n as HtmlNode & { raw?: string }).raw ?? '');
        break;
      default:
    }
    if (a.style) addCss(a.style);
  });
  const uniq = (xs: string[]): string[] => [...new Set(xs)];
  facts.images = uniq(facts.images);
  facts.scripts = uniq(facts.scripts);
  facts.stylesheets = uniq(facts.stylesheets);
  return facts;
}
