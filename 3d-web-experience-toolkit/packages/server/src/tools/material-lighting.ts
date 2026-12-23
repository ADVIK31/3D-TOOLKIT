import { defineTool, parseColor, resolveProjectRoot, rgbToHsl, toHex } from '@3dx/core';
import { toPascal } from '../lib/util.js';

interface Input {
  prompt?: string;
  colorHints?: string[];
  projectRoot: string;
}

const COLOR_WORDS: Record<string, string> = {
  red: '#e53935', orange: '#ff8a00', amber: '#ffb300', yellow: '#fdd835', green: '#43a047', teal: '#009688',
  cyan: '#00bcd4', blue: '#1e88e5', navy: '#1a237e', purple: '#8e24aa', violet: '#7c4dff', pink: '#ec407a',
  magenta: '#d81b60', white: '#f5f5f5', black: '#111111', gray: '#9e9e9e', grey: '#9e9e9e', brown: '#6d4c41',
  gold: '#ffc24d', silver: '#c8ccd0', copper: '#b87333', bronze: '#a97142', chrome: '#e5e7ea',
};
const METAL_COLORS = new Set(['gold', 'silver', 'copper', 'bronze', 'chrome']);

interface Surface {
  label: string;
  words: RegExp;
  tag: 'meshStandardMaterial' | 'meshPhysicalMaterial' | 'meshBasicMaterial';
  props: Record<string, number | boolean>;
}

const SURFACES: Surface[] = [
  { label: 'Glass', words: /\b(glass|crystal|transparent)\b/, tag: 'meshPhysicalMaterial', props: { transmission: 1, thickness: 0.5, roughness: 0.02, ior: 1.5 } },
  { label: 'Chrome', words: /\b(chrome|mirror)\b/, tag: 'meshStandardMaterial', props: { metalness: 1, roughness: 0.05 } },
  { label: 'BrushedMetal', words: /\bbrushed\b/, tag: 'meshStandardMaterial', props: { metalness: 1, roughness: 0.5 } },
  { label: 'Metal', words: /\b(metal|metallic|gold|golden|silver|copper|bronze|steel|alumin(i)?um)\b/, tag: 'meshStandardMaterial', props: { metalness: 1, roughness: 0.35 } },
  { label: 'Rubber', words: /\brubber\b/, tag: 'meshStandardMaterial', props: { metalness: 0, roughness: 0.95 } },
  { label: 'Matte', words: /\b(matte|clay|chalk)\b/, tag: 'meshStandardMaterial', props: { metalness: 0, roughness: 0.9 } },
  { label: 'Plastic', words: /\bplastic\b/, tag: 'meshStandardMaterial', props: { metalness: 0, roughness: 0.4 } },
  { label: 'Ceramic', words: /\b(ceramic|porcelain)\b/, tag: 'meshPhysicalMaterial', props: { metalness: 0, roughness: 0.15, clearcoat: 1 } },
  { label: 'Fabric', words: /\b(fabric|cloth|velvet)\b/, tag: 'meshPhysicalMaterial', props: { metalness: 0, roughness: 1, sheen: 1 } },
  { label: 'Wood', words: /\bwood(en)?\b/, tag: 'meshStandardMaterial', props: { metalness: 0, roughness: 0.7 } },
  { label: 'Wireframe', words: /\bwireframe\b/, tag: 'meshBasicMaterial', props: { wireframe: true } },
  { label: 'Glow', words: /\b(glow(ing)?|emissive|neon)\b/, tag: 'meshStandardMaterial', props: { emissiveIntensity: 2, roughness: 0.5 } },
];

interface Mood {
  words: RegExp;
  environment: string;
  lights: string[];
}

const MOODS: Mood[] = [
  { words: /\b(sunset|golden hour|warm|dusk)\b/, environment: 'sunset', lights: ['<ambientLight color="#ffd2a1" intensity={0.4} />', '<directionalLight color="#ff9a4d" intensity={2} position={[-5, 2, 3]} />'] },
  { words: /\b(dawn|sunrise|morning)\b/, environment: 'dawn', lights: ['<ambientLight color="#ffe3e3" intensity={0.5} />', '<directionalLight color="#ffc3a0" intensity={1.5} position={[5, 2, 4]} />'] },
  { words: /\b(night|moon(lit|light)?|midnight)\b/, environment: 'night', lights: ['<ambientLight color="#2a3a66" intensity={0.3} />', '<directionalLight color="#8fa8ff" intensity={0.8} position={[3, 6, -2]} />'] },
  { words: /\b(neon|cyber(punk)?|synthwave)\b/, environment: 'city', lights: ['<ambientLight intensity={0.15} />', '<pointLight color="#ff2bd6" intensity={30} position={[-3, 2, 2]} />', '<pointLight color="#00e5ff" intensity={30} position={[3, 1, 2]} />'] },
  { words: /\b(dramatic|moody|cinematic)\b/, environment: 'warehouse', lights: ['<ambientLight intensity={0.1} />', '<spotLight intensity={60} angle={0.35} penumbra={0.6} position={[4, 6, 3]} castShadow />'] },
  { words: /\b(studio|product|showroom)\b/, environment: 'studio', lights: ['<directionalLight intensity={1.8} position={[4, 4, 4]} />', '<directionalLight intensity={0.6} position={[-4, 2, 3]} />', '<directionalLight intensity={1.2} position={[0, 3, -5]} />'] },
  { words: /\b(forest|nature)\b/, environment: 'forest', lights: ['<hemisphereLight color="#d9ffd9" groundColor="#3a2e1f" intensity={0.8} />', '<directionalLight intensity={1} position={[2, 6, 3]} />'] },
  { words: /\b(cool|cold|icy|overcast)\b/, environment: 'dawn', lights: ['<hemisphereLight color="#dbe9ff" groundColor="#28303d" intensity={0.8} />', '<directionalLight color="#bcd4ff" intensity={1.2} position={[4, 5, 2]} />'] },
];

const NEUTRAL_LIGHTS = ['<hemisphereLight color="#ffffff" groundColor="#444444" intensity={0.8} />', '<directionalLight intensity={1.2} position={[5, 5, 5]} />'];

function jsx(surface: Surface | undefined, color: string): string {
  const tag = surface?.tag ?? 'meshStandardMaterial';
  const props = surface?.props ?? { metalness: 0.1, roughness: 0.5 };
  const attrs = [`color="${color}"`];
  if (surface?.label === 'Glow') attrs.push(`emissive="${color}"`);
  for (const [k, v] of Object.entries(props)) attrs.push(v === true ? k : `${k}={${v}}`);
  return `<${tag} ${attrs.join(' ')} />`;
}

export function suggestMaterials(prompt: string, colorHints: string[]) {
  const text = prompt.toLowerCase().slice(0, 2000);
  const notes: string[] = [];
  const hints: string[] = [];
  for (const h of colorHints) {
    const c = parseColor(h);
    if (c) hints.push(toHex(c));
    else notes.push(`Ignored unrecognised colour hint: ${h.slice(0, 30)}`);
  }
  const words = Object.keys(COLOR_WORDS).filter((w) => new RegExp(`\\b${w}(en)?\\b`).test(text));
  const surface = SURFACES.find((s) => s.words.test(text));
  const colors: Array<{ label: string; hex: string }> = [
    ...hints.map((hex, i) => ({ label: i === 0 ? 'Primary' : `Accent${i}`, hex })),
    ...words.map((w) => ({ label: toPascal(w), hex: COLOR_WORDS[w]! })),
  ];
  if (colors.length === 0) {
    const metal = words.find((w) => METAL_COLORS.has(w));
    colors.push({ label: 'Neutral', hex: metal ? COLOR_WORDS[metal]! : '#cccccc' });
  }

  let mood = MOODS.find((m) => m.words.test(text));
  if (!mood && hints.length) {
    const { h, s } = rgbToHsl(parseColor(hints[0]!)!);
    if (s > 0.3) {
      mood = h < 60 || h > 320 ? MOODS[0] : h > 180 && h < 260 ? MOODS[7] : undefined;
      if (mood) notes.push('Lighting temperature inferred from the first colour hint.');
    }
  }
  if (!surface && !mood && words.length === 0 && hints.length === 0) {
    notes.push('The prompt did not contain recognised material, colour or mood words; returning a neutral default.');
  }
  if (surface?.label === 'Wood' || surface?.label === 'Fabric') notes.push(`${surface.label} needs texture maps (color/normal/roughness) to read convincingly.`);
  if (surface?.label === 'Glass' || (surface?.props.metalness ?? 0) === 1) notes.push('Metal and transmissive materials need an environment map to show reflections.');

  const seen = new Set<string>();
  const materials = colors
    .filter((c) => (seen.has(c.hex) ? false : (seen.add(c.hex), true)))
    .slice(0, 4)
    .map((c) => ({ name: `${c.label}${surface?.label ?? 'Standard'}`, threeCode: jsx(surface, c.hex) }));

  return {
    materials,
    lights: mood?.lights ?? NEUTRAL_LIGHTS,
    environment: `<Environment preset="${mood?.environment ?? 'studio'}" />`,
    notes: [...notes, 'Starting values only; verify by rendering. <Environment> comes from @react-three/drei and loads its HDRI from a CDN by default.'],
    inferred: true,
  };
}

export const materialAssistantTool = defineTool<Input, Record<string, unknown>>({
  name: 'material_lighting_assistant',
  title: 'Material & Lighting Assistant',
  description:
    'Rule-based suggestions for Three.js materials, lights and an environment preset from a text prompt and/or colour hints, returned as R3F JSX snippets. ' +
    'Does NOT promise photorealism, render anything, analyse images, or use a model: treat every value as a starting point to verify visually.',
  inputSchema: {
    type: 'object',
    properties: {
      prompt: { type: 'string', maxLength: 2000 },
      colorHints: { type: 'array', items: { type: 'string', maxLength: 40 }, maxItems: 12 },
      projectRoot: { type: 'string' },
    },
    required: ['projectRoot'],
    additionalProperties: false,
  },
  outputSchema: {
    type: 'object',
    properties: {
      materials: { type: 'array', items: { type: 'object', properties: { name: { type: 'string' }, threeCode: { type: 'string' } } } },
      lights: { type: 'array', items: { type: 'string' } },
      environment: { type: 'string' },
      notes: { type: 'array', items: { type: 'string' } },
      inferred: { type: 'boolean' },
    },
    additionalProperties: false,
  },
  annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  deterministic: true,
  dependencies: [],
  writes: false,
  async handler(input, ctx) {
    resolveProjectRoot(input.projectRoot, ctx.config);
    return suggestMaterials(input.prompt ?? '', input.colorHints ?? []);
  },
});
