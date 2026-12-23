import { ToolkitError, defineTool, resolveProjectRoot } from '@3dx/core';
import { tryImport } from '../lib/browser.js';
import { loadImageInput } from '../lib/image.js';
import { heavyObjects, type SceneSpec, type Vec3 } from '../lib/scene-spec.js';
import { round } from '../lib/util.js';

interface Viewport {
  width: number;
  height: number;
  name?: string;
}
interface Input {
  sceneSpec: SceneSpec;
  screenshots: string[];
  viewports: Viewport[];
  projectRoot: string;
}

type DeviceClass = 'mobile' | 'tablet' | 'desktop';
const classify = (w: number): DeviceClass => (w < 600 ? 'mobile' : w < 1024 ? 'tablet' : 'desktop');

/** Share of pixels that differ clearly from the most common colour: a rough "how much of the frame has content". */
export function contentFraction(rgb: Buffer): number {
  const bins = new Map<number, number>();
  for (let i = 0; i < rgb.length; i += 3) {
    const key = ((rgb[i]! >> 4) << 8) | ((rgb[i + 1]! >> 4) << 4) | (rgb[i + 2]! >> 4);
    bins.set(key, (bins.get(key) ?? 0) + 1);
  }
  const top = [...bins.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] ?? 0;
  const bg = [((top >> 8) & 15) * 16 + 8, ((top >> 4) & 15) * 16 + 8, (top & 15) * 16 + 8];
  let other = 0;
  for (let i = 0; i < rgb.length; i += 3) {
    if (Math.hypot(rgb[i]! - bg[0]!, rgb[i + 1]! - bg[1]!, rgb[i + 2]! - bg[2]!) > 30) other++;
  }
  return other / (rgb.length / 3);
}

export function adapt(spec: SceneSpec, viewports: Viewport[], content: Array<number | null>): { recommendations: string[]; plan: Array<Record<string, unknown>> } {
  const recs: string[] = [];
  const plan: Array<Record<string, unknown>> = [];
  const widest = viewports.reduce((a, b) => (b.width > a.width ? b : a), viewports[0]!);
  const narrow = viewports.map((v, i) => ({ v, i, cls: classify(v.width) })).filter((x) => x.cls !== 'desktop');
  if (narrow.length === 0) {
    return { recommendations: ['Consider adding a narrow viewport (e.g. 390x844) so small-screen behaviour can be assessed.'], plan };
  }
  const objects = Array.isArray(spec.objects) ? spec.objects : [];
  const heavy = heavyObjects({ ...spec, objects });
  const shadows = spec.shadows === true || objects.some((o) => o.castShadow || o.receiveShadow) || (spec.lights ?? []).some((l) => l.castShadow);
  const names = (list: typeof objects): string => list.slice(0, 5).map((o, i) => o.id ?? `${o.type} #${i + 1}`).join(', ') + (list.length > 5 ? ', …' : '');
  const wideIdx = viewports.indexOf(widest);

  for (const { v, i, cls } of narrow) {
    const label = v.name ?? `${cls} (${v.width}x${v.height})`;
    const bp = cls === 'mobile' ? 600 : 1024;
    const mine: string[] = [];
    if (heavy.length) mine.push(`Consider hiding heavy objects on viewports narrower than ${bp}px (${names(heavy)}), or swapping in lighter variants.`);
    const models = objects.filter((o) => o.type === 'model' && o.model);
    if (models.length) {
      const first = models[0]!.model!;
      mine.push(`Consider a smaller model for ${cls}: load a low-poly variant (e.g. ${first.replace(/(\.(glb|gltf))$/i, '-low$1')}) on screens <${bp}px.`);
    }
    for (const p of objects.filter((o) => o.type === 'particles')) {
      const count = p.count ?? 1000;
      mine.push(`Consider reducing particles${p.id ? ` "${p.id}"` : ''} from ${count} to about ${Math.round(count * (cls === 'mobile' ? 0.3 : 0.6))} on ${cls}.`);
    }
    if (shadows) mine.push(cls === 'mobile' ? 'Consider disabling shadows on mobile for performance (<Canvas shadows={!isMobile}>).' : 'Consider a smaller shadow map on tablet (shadow-mapSize={[512, 512]}).');
    mine.push(`Consider capping pixel ratio on ${cls}: <Canvas dpr={[1, ${cls === 'mobile' ? 1.5 : 2}]}>.`);
    if (objects.length > 20) mine.push('Consider instancing or merging repeated meshes before shipping to small devices.');

    const aspect = v.width / v.height;
    const factor = widest.width / widest.height / aspect;
    if (factor > 1.3 && (spec.camera?.type ?? 'perspective') === 'perspective') {
      const pos: Vec3 = spec.camera?.position ?? [0, 2, 6];
      const d = Math.hypot(...pos);
      const fov = spec.camera?.fov ?? 50;
      const k = Math.min(factor, 2);
      const newFov = (2 * Math.atan(Math.tan((fov * Math.PI) / 360) * k) * 180) / Math.PI;
      mine.push(`Consider widening framing for ${label} (aspect ${round(aspect)} vs ${round(widest.width / widest.height)}): move the camera from distance ${round(d, 1)} to about ${round(d * k, 1)}, or raise fov from ${fov} to about ${Math.min(90, Math.round(newFov))}.`);
    }
    const here = content[i];
    const ref = content[wideIdx];
    if (here !== null && here !== undefined) {
      if (here < 0.01) mine.push(`Consider checking that the canvas renders at ${label}: the screenshot is almost a single colour.`);
      else if (ref && here < ref * 0.5) mine.push(`Consider scaling up the subject and text on ${label}: content covers ${Math.round(here * 100)}% of the frame vs ${Math.round(ref * 100)}% on the widest viewport.`);
    }
    plan.push({ viewport: label, class: cls, actions: mine });
    recs.push(...mine);
  }
  return { recommendations: [...new Set(recs)], plan };
}

export const responsiveAdapterTool = defineTool<Input, Record<string, unknown>>({
  name: 'responsive_3d_adapter',
  title: 'Responsive 3D Adapter',
  description:
    'Compares a sceneSpec and per-viewport screenshots and suggests small-screen adaptations (hide heavy objects, lighter models, fewer particles, shadows off, dpr cap, camera reframing). screenshots[i] corresponds to viewports[i]. ' +
    'Rule-based suggestions only: it does NOT change code, render variants or measure performance (use performance_analyzer_3d for that).',
  inputSchema: {
    type: 'object',
    properties: {
      sceneSpec: { type: 'object' },
      screenshots: { type: 'array', items: { type: 'string' }, maxItems: 10 },
      viewports: {
        type: 'array',
        minItems: 1,
        maxItems: 10,
        items: { type: 'object', properties: { width: { type: 'number', minimum: 100, maximum: 8000 }, height: { type: 'number', minimum: 100, maximum: 8000 }, name: { type: 'string' } }, required: ['width', 'height'] },
      },
      projectRoot: { type: 'string' },
    },
    required: ['sceneSpec', 'screenshots', 'viewports', 'projectRoot'],
    additionalProperties: false,
  },
  outputSchema: {
    type: 'object',
    properties: {
      recommendations: { type: 'array', items: { type: 'string' } },
      plan: { type: 'array', items: { type: 'object' } },
      warnings: { type: 'array', items: { type: 'string' } },
      inferred: { type: 'boolean' },
    },
    required: ['recommendations'],
    additionalProperties: false,
  },
  annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  deterministic: true,
  dependencies: ['sharp (optional, screenshot comparison)'],
  writes: false,
  async handler(input, ctx) {
    const { config } = ctx;
    const root = resolveProjectRoot(input.projectRoot, config);
    if (input.sceneSpec.objects !== undefined && !Array.isArray(input.sceneSpec.objects)) {
      throw new ToolkitError('INVALID_INPUT', 'sceneSpec.objects must be an array');
    }
    const warnings: string[] = [];
    const content: Array<number | null> = [];
    const mod = await tryImport('sharp');
    const sharp = mod?.default ?? mod;
    if (!sharp && input.screenshots.length) warnings.push('sharp is not installed; screenshots were not compared.');
    for (const [i, shot] of input.screenshots.entries()) {
      const buf = await loadImageInput(root, shot, config.limits.maxImageBytes);
      if (!sharp) {
        content.push(null);
        continue;
      }
      try {
        const meta = await sharp(buf, { limitInputPixels: 100_000_000 }).metadata();
        const vp = input.viewports[i];
        if (vp && meta.width && meta.height && Math.abs(meta.width / meta.height - vp.width / vp.height) / (vp.width / vp.height) > 0.25) {
          warnings.push(`screenshots[${i}] (${meta.width}x${meta.height}) does not match the aspect of viewports[${i}].`);
        }
        const raw = await sharp(buf).flatten({ background: '#ffffff' }).removeAlpha().resize(96, 96, { fit: 'fill' }).raw().toBuffer();
        content.push(contentFraction(raw));
      } catch (e) {
        warnings.push(`screenshots[${i}] could not be decoded: ${(e as Error).message}`);
        content.push(null);
      }
    }
    if (input.screenshots.length !== input.viewports.length) warnings.push('screenshots and viewports differ in length; they are matched by index.');
    return { ...adapt(input.sceneSpec, input.viewports, content), ...(warnings.length ? { warnings } : {}), inferred: true };
  },
});
