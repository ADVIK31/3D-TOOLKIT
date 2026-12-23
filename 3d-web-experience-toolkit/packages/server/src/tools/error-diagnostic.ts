import * as path from 'node:path';
import * as fs from 'node:fs';
import { createRedactor, defineTool, resolveInside, resolveProjectRoot } from '@3dx/core';

interface Input {
  errorMessage: string;
  stackTrace: string;
  projectRoot: string;
}

interface Rule {
  id: string;
  errorClass: string;
  test: RegExp;
  fix: string;
  confidence: 'high' | 'medium' | 'low';
  docs?: string;
}

const R3F_DOCS = 'https://r3f.docs.pmnd.rs/';
const THREE_DOCS = 'https://threejs.org/docs/';
const GSAP_DOCS = 'https://gsap.com/docs/v3/';
const REACT_DOCS = 'https://react.dev/';

/** Ordered from most to least specific: the first match wins. */
export const RULES: Rule[] = [
  { id: 'webgl-context-lost', errorClass: 'WebGL context lost', test: /context[_ ]lost|CONTEXT_LOST_WEBGL/i, confidence: 'high', docs: THREE_DOCS, fix: 'The GPU dropped the context. Reduce texture/render-target sizes, dispose geometries, materials and textures when unmounting, cap dpr (e.g. dpr={[1, 1.5]}), avoid creating several renderers, and handle "webglcontextlost"/"webglcontextrestored" on the canvas.' },
  { id: 'webgl-create', errorClass: 'WebGL unavailable', test: /(error creating webgl context|could not create a webgl context|webgl is not supported|WebGL context could not be created)/i, confidence: 'high', docs: THREE_DOCS, fix: 'The browser could not create a WebGL context (blocked GPU, headless without a GL backend, or too many live contexts). Provide a non-3D fallback; in headless tests launch Chromium with software GL (--use-angle=swiftshader --enable-unsafe-swiftshader).' },
  { id: 'three-shader', errorClass: 'ThreeJS shader', test: /(THREE\.WebGLProgram|shader error|VALIDATE_STATUS false|ERROR: \d+:\d+)/i, confidence: 'high', docs: THREE_DOCS, fix: 'A shader failed to compile or link. Read the first "ERROR: 0:<line>" entry, check uniform/varying names and types in your ShaderMaterial or onBeforeCompile patch, and verify the GLSL version matches the renderer.' },
  { id: 'three-nan', errorClass: 'ThreeJS WebGL', test: /(computed radius is NaN|position.*NaN|NaN.*(position|bounding))/i, confidence: 'high', docs: THREE_DOCS, fix: 'Your mesh geometry is invalid (NaN vertices). Check the data feeding the position attribute, avoid division by zero when generating vertices, then call geometry.computeBoundingSphere() and computeVertexNormals().' },
  { id: 'three-divzero', errorClass: 'ThreeJS WebGL', test: /division by zero|near.*plane.*(zero|0)/i, confidence: 'low', docs: THREE_DOCS, fix: 'Check the camera near plane is greater than 0, meshes do not have a zero scale, and your geometry is valid (geometry.computeVertexNormals()).' },
  { id: 'three-multiple', errorClass: 'Duplicate Three.js', test: /multiple instances of three/i, confidence: 'high', docs: THREE_DOCS, fix: 'Two copies of three are bundled. Run "npm ls three", align versions (use overrides/resolutions), and add resolve.dedupe: ["three"] in Vite (or an alias in webpack).' },
  { id: 'gltf-html', errorClass: 'Asset loading', test: /(unexpected token '?<'?.*JSON|<!DOCTYPE.*is not valid JSON)/i, confidence: 'high', fix: 'The loader received an HTML page (usually a 404 or SPA fallback) instead of the model/JSON. Check the asset URL, place static files in the served public directory, and verify the response status in the network panel.' },
  { id: 'cors-texture', errorClass: 'CORS', test: /(cross-origin|CORS|Access-Control-Allow-Origin|tainted canvas)/i, confidence: 'high', fix: 'The asset is cross-origin without permission. Serve textures/models from the same origin or add Access-Control-Allow-Origin on the asset host (and set crossOrigin="anonymous" on the loader/image).' },
  { id: 'texture-nodata', errorClass: 'ThreeJS texture', test: /(texture marked for update but no image data|texImage2D: no (canvas|image|video)|couldn't load texture)/i, confidence: 'high', docs: THREE_DOCS, fix: 'The texture was used before its image loaded, or the file failed to load. Load with useTexture/useLoader inside <Suspense>, verify the path, and only set needsUpdate after image data exists.' },
  { id: 'r3f-outside-canvas', errorClass: 'React Three Fiber', test: /hooks can only be used within the canvas/i, confidence: 'high', docs: R3F_DOCS, fix: 'useThree/useFrame/useLoader must be called by a component rendered inside <Canvas>. Move the logic into a child component of <Canvas>.' },
  { id: 'r3f-react-mismatch', errorClass: 'React Three Fiber version mismatch', test: /(ReactCurrentOwner|ReactCurrentBatchConfig|reading 'S'\)|__SECRET_INTERNALS)/i, confidence: 'high', docs: R3F_DOCS, fix: 'The @react-three/fiber major does not match your React major: fiber 8 pairs with React 18, fiber 9 with React 19. Align them (and drei) and reinstall.' },
  { id: 'r3f-unknown-element', errorClass: 'React Three Fiber', test: /(is not part of the THREE namespace|R3F: .* is not part of)/i, confidence: 'high', docs: R3F_DOCS, fix: 'A lowercase JSX tag has no matching THREE class. Check the spelling, or register custom classes with extend({ MyClass }).' },
  { id: 'react-hook', errorClass: 'React hooks', test: /invalid hook call/i, confidence: 'high', docs: REACT_DOCS + 'warnings/invalid-hook-call-warning', fix: 'Check that hooks are only called at the top level of components/custom hooks, and that only one copy of react and react-dom is installed ("npm ls react").' },
  { id: 'react-depth', errorClass: 'React render loop', test: /(maximum update depth exceeded|too many re-renders)/i, confidence: 'high', docs: REACT_DOCS, fix: 'State is being set during render or in an effect with unstable dependencies. Do not call setState inside useFrame for per-frame values; mutate refs instead.' },
  { id: 'react-child', errorClass: 'React render', test: /objects are not valid as a react child/i, confidence: 'high', docs: REACT_DOCS, fix: 'You are rendering a plain object (e.g. a THREE object or a Promise) as JSX. Render a primitive field, or use <primitive object={...} /> inside <Canvas>.' },
  { id: 'ssr', errorClass: 'Server-side rendering', test: /\b(window|document|navigator|self|localStorage) is not defined/i, confidence: 'high', fix: 'Browser-only code ran on the server. Move it into useEffect, or load the 3D component client-side only (Next.js: "use client" plus dynamic(..., { ssr: false })).' },
  { id: 'hydration', errorClass: 'Hydration mismatch', test: /(hydration failed|text content does not match|did not match.*server)/i, confidence: 'medium', docs: REACT_DOCS, fix: 'Server and client markup differ. Avoid random values/Date/window checks during render; render 3D content only after mount.' },
  { id: 'gsap-target', errorClass: 'GSAP target', test: /(gsap target .* not found|target (null|undefined) not found)/i, confidence: 'high', docs: GSAP_DOCS, fix: 'The element/ref did not exist when the tween was created. Create tweens in useEffect/useLayoutEffect, guard refs, and scope selectors with gsap.context(fn, scopeRef).' },
  { id: 'gsap-plugin', errorClass: 'GSAP plugin', test: /(invalid property scrolltrigger|missing plugin\? gsap\.registerPlugin)/i, confidence: 'high', docs: GSAP_DOCS, fix: 'Register the plugin once before using it: gsap.registerPlugin(ScrollTrigger).' },
  { id: 'module', errorClass: 'Module resolution', test: /(module not found|can't resolve|failed to resolve import|cannot find module|does not provide an export named)/i, confidence: 'high', docs: THREE_DOCS, fix: 'Check the package is installed and the specifier is right. For three add-ons use "three/addons/..." (or "three/examples/jsm/...") with the file extension, and match the export name to your installed version.' },
  { id: 'null-transform', errorClass: 'Uninitialised ref', test: /cannot (read|set) propert(y|ies) of (null|undefined) \((reading|setting) '(position|rotation|scale|material|geometry|current|x|y|z)'\)/i, confidence: 'medium', docs: R3F_DOCS, fix: 'A ref or object was not ready. Guard with "if (!ref.current) return;" inside useFrame/useEffect, and make sure the ref is attached to the mesh that is actually rendered.' },
  { id: 'null-generic', errorClass: 'TypeError: null/undefined access', test: /cannot (read|set) propert(y|ies) of (null|undefined)|undefined is not an object|null is not an object/i, confidence: 'medium', fix: 'Something is null/undefined at access time. Inspect the top application frame, check async data has loaded (Suspense or a guard), and use optional chaining where absence is valid.' },
  { id: 'not-function', errorClass: 'TypeError: not a function', test: /is not a function/i, confidence: 'medium', fix: 'Verify the import (default vs named), the installed library version (APIs may have been renamed), and that the value is the object you expect.' },
  { id: 'reference', errorClass: 'ReferenceError', test: /\b\w+ is not defined|cannot access '.*' before initialization/i, confidence: 'medium', fix: 'A variable is used before it exists: add the missing import/declaration or reorder the code (watch for circular imports).' },
  { id: 'network', errorClass: 'Network', test: /(failed to fetch|networkerror|ERR_(CONNECTION|NAME|BLOCKED)|net::ERR|mixed content|404 \(not found\))/i, confidence: 'medium', fix: 'A request failed. Check the URL, that the server is running, HTTPS/mixed-content rules, ad blockers, and CORS headers.' },
  { id: 'csp', errorClass: 'Content Security Policy', test: /(refused to (load|execute|connect)|content security policy)/i, confidence: 'high', fix: 'The page CSP blocked a resource. Add the exact origin to the relevant directive (script-src, connect-src, img-src, worker-src for loader workers).' },
  { id: 'memory', errorClass: 'Memory', test: /(out of memory|allocation failed|invalid array length|array buffer allocation)/i, confidence: 'medium', fix: 'Memory limit hit. Reduce geometry/texture sizes, dispose unused GPU resources, and check loops that allocate per frame.' },
];

interface Frame {
  file: string;
  line: number;
  column: number;
  raw: string;
}

export function parseFrames(stack: string): Frame[] {
  const frames: Frame[] = [];
  for (const raw of stack.split('\n').slice(0, 200)) {
    const m = /(?:at\s+.*?\(|at\s+|@)?((?:[a-z][a-z0-9+.-]*:\/\/)?[^\s()@]+?):(\d+):(\d+)\)?\s*$/i.exec(raw.trim());
    if (m) frames.push({ file: m[1]!, line: Number(m[2]), column: Number(m[3]), raw: raw.trim() });
  }
  return frames;
}

/** Reads a few lines around a stack frame, only if the file really is inside projectRoot. */
function snippetFor(frame: Frame, root: string): string | null {
  let p = frame.file.replace(/[?#].*$/, '');
  const url = /^[a-z][a-z0-9+.-]*:\/\/[^/]*(\/.*)$/i.exec(p);
  if (url) p = url[1]!.replace(/^\/+/, '').replace(/^@fs\//, '/');
  try {
    const abs = resolveInside(root, p, { mustExist: true });
    if (!fs.statSync(abs).isFile() || fs.statSync(abs).size > 1024 * 1024) return null;
    if (/(^|\/)\.env|\.pem$|\.key$/i.test(path.basename(abs))) return null;
    const lines = fs.readFileSync(abs, 'utf8').split(/\r?\n/);
    const from = Math.max(0, frame.line - 4);
    return lines
      .slice(from, frame.line + 2)
      .map((l, i) => `${from + i + 1 === frame.line ? '>' : ' '} ${from + i + 1} | ${l.slice(0, 200)}`)
      .join('\n');
  } catch {
    return null;
  }
}

export const errorDiagnosticTool = defineTool<Input, Record<string, unknown>>({
  name: 'error_diagnostic',
  title: 'Error Diagnostic',
  description:
    'Classifies a build/runtime error (Three.js, R3F, React, GSAP, WebGL, generic JS) with a pattern table, gathers the top application stack frame and a small code snippet from projectRoot, and suggests a fix. ' +
    'No machine learning or external calls. Does NOT modify code, and unknown errors are reported as "could not classify".',
  inputSchema: {
    type: 'object',
    properties: {
      errorMessage: { type: 'string', maxLength: 20_000 },
      stackTrace: { type: 'string', maxLength: 100_000 },
      projectRoot: { type: 'string' },
    },
    required: ['errorMessage', 'stackTrace', 'projectRoot'],
    additionalProperties: false,
  },
  outputSchema: {
    type: 'object',
    properties: {
      errorClass: { type: 'string' },
      context: { type: 'string' },
      suggestedFix: { type: 'string' },
      confidence: { enum: ['high', 'medium', 'low', 'none'] },
      matchedRule: { type: 'string' },
      docs: { type: 'string' },
      inferred: { type: 'boolean' },
    },
    required: ['errorClass', 'suggestedFix'],
    additionalProperties: false,
  },
  annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  deterministic: true,
  dependencies: [],
  writes: false,
  async handler(input, ctx) {
    const root = resolveProjectRoot(input.projectRoot, ctx.config);
    const redactor = createRedactor();
    const message = redactor.redactString(input.errorMessage);
    const stack = redactor.redactString(input.stackTrace);
    const rule = RULES.find((r) => r.test.test(message)) ?? RULES.find((r) => r.test.test(stack));

    const frames = parseFrames(input.stackTrace);
    const app = frames.find((f) => !/node_modules|node:internal|<anonymous>/.test(f.file));
    const parts: string[] = [];
    if (app) {
      parts.push(`Top application frame: ${redactor.redactString(`${app.file}:${app.line}:${app.column}`)}`);
      const snippet = snippetFor(app, root);
      if (snippet) parts.push(redactor.redactString(snippet));
    } else if (frames.length) parts.push('All parsed stack frames are inside dependencies.');
    else parts.push('No parseable stack frames were supplied.');

    return {
      errorClass: rule?.errorClass ?? 'Unclassified',
      context: parts.join('\n'),
      suggestedFix: rule?.fix ?? `Could not classify this error. Message: ${message.slice(0, 500)}`,
      confidence: rule?.confidence ?? 'none',
      ...(rule ? { matchedRule: rule.id } : {}),
      ...(rule?.docs ? { docs: rule.docs } : {}),
      inferred: true,
    };
  },
});
