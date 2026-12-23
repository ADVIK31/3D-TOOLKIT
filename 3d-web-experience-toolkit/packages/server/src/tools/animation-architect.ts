import { ToolkitError, defineTool, resolveProjectRoot } from '@3dx/core';
import { SAFE_PATH, assertSafeSelector, toCamel, toPascal } from '../lib/util.js';

type Trigger = 'load' | 'hover' | 'click' | 'scroll' | 'timeline';
type Lib = 'motion' | 'gsap';

interface Target {
  id: string;
  type: 'css' | 'three' | 'motion';
  selector?: string;
}
interface Action {
  targetId: string;
  property: string;
  to?: number | string;
  from?: number | string;
  duration?: number;
  delay?: number;
  ease?: string;
  trigger?: Trigger;
  repeat?: number;
  yoyo?: boolean;
  library?: Lib;
}
interface Input {
  targets: Target[];
  actions?: Action[];
  projectRoot: string;
  reducedMotion?: 'respect' | 'ignore';
}

interface Planned extends Action {
  target: Target;
  lib: Lib;
  trig: Trigger;
  end: number | string;
}

const q = (s: string): string => JSON.stringify(s);
const TRANSFORM = /^(x|y|z|scale[XYZ]?|rotate[XYZ]?|rotation|skew[XY]?|transform)$/;

function lit(v: number | string): string {
  if (typeof v === 'string') return q(v);
  if (Math.abs(v - Math.PI) < 1e-9) return 'Math.PI';
  return String(Math.round(v * 100000) / 100000);
}

function motionEase(e: string | undefined): string {
  if (!e) return 'easeInOut';
  const gsapStyle = /^(\w+)\.(in|out|inOut)$/.exec(e);
  if (gsapStyle) return { in: 'easeIn', out: 'easeOut', inOut: 'easeInOut' }[gsapStyle[2] as 'in' | 'out' | 'inOut'];
  if (e === 'none') return 'linear';
  return e;
}

function gsapEase(e: string | undefined): string {
  if (!e) return 'power2.inOut';
  return ({ linear: 'none', easeIn: 'power2.in', easeOut: 'power2.out', easeInOut: 'power2.inOut', circIn: 'circ.in', circOut: 'circ.out', circInOut: 'circ.inOut', backIn: 'back.in', backOut: 'back.out', backInOut: 'back.inOut' } as Record<string, string>)[e] ?? e;
}

/** Where a property lives on a three.js object: "rotation.x" -> (ref.current.rotation, "x"). */
function threeSlot(ref: string, property: string): { obj: string; key: string } {
  const parts = property.split('.');
  const key = parts.pop()!;
  return { obj: ['node', ...parts].join('.').replace(/^node/, ref), key };
}

function defaultEnd(a: Action, t: Target): number | string {
  if (/^rotat/i.test(a.property)) return t.type === 'three' ? Math.PI : 360;
  if (/scale/i.test(a.property)) return 1.2;
  if (/opacity/i.test(a.property)) return 1;
  return t.type === 'three' ? 1 : 100;
}

const reduceLine = `const reduceMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches;`;

export function planAnimations(targets: Target[], actions: Action[], respectReduced: boolean) {
  const warnings: string[] = [];
  const byId = new Map<string, Target>();
  for (const t of targets) {
    if (byId.has(t.id)) throw new ToolkitError('INVALID_INPUT', `Duplicate target id: ${t.id}`);
    if (t.selector) assertSafeSelector(t.selector);
    byId.set(t.id, t);
  }

  // ---- ownership: one writer per property ----
  const owned: Array<{ targetId: string; property: string }> = [];
  const transformOwner = new Map<string, Lib>();
  const plan: Planned[] = [];
  actions.forEach((a, i) => {
    const target = byId.get(a.targetId);
    if (!target) return void warnings.push(`actions[${i}]: unknown targetId "${a.targetId}"; skipped.`);
    if (!SAFE_PATH.test(a.property)) return void warnings.push(`actions[${i}]: property "${a.property.slice(0, 40)}" is not a valid property path; skipped.`);
    if (a.ease && !/^[A-Za-z0-9.(), _-]{1,60}$/.test(a.ease)) return void warnings.push(`actions[${i}]: invalid ease; skipped.`);
    const trig = a.trigger ?? 'load';
    let lib: Lib = a.library ?? (trig === 'scroll' || trig === 'timeline' ? 'gsap' : 'motion');
    if (target.type === 'motion' && lib !== 'motion') {
      if (a.library) warnings.push(`actions[${i}]: target "${target.id}" is a motion component; using Motion instead of GSAP.`);
      lib = 'motion';
    }
    const clash = owned.find(
      (o) => o.targetId === a.targetId && (o.property === a.property || o.property.startsWith(a.property + '.') || a.property.startsWith(o.property + '.') || o.property === 'transform' && TRANSFORM.test(a.property) || a.property === 'transform' && TRANSFORM.test(o.property)),
    );
    if (clash) return void warnings.push(`Conflict: "${a.targetId}.${a.property}" is already animated (${clash.property}); one owner per property, so actions[${i}] was skipped.`);
    if (target.type !== 'three' && TRANSFORM.test(a.property)) {
      const owner = transformOwner.get(a.targetId);
      if (owner && owner !== lib) return void warnings.push(`Conflict: ${owner} already owns the CSS transform of "${a.targetId}"; actions[${i}] (${lib}) was skipped.`);
      transformOwner.set(a.targetId, lib);
    }
    let end = a.to;
    if (end === undefined) {
      end = defaultEnd(a, target);
      warnings.push(`actions[${i}]: no "to" value; assumed ${lit(end)} for ${a.property}.`);
    }
    if (target.type === 'three' && typeof end === 'string') return void warnings.push(`actions[${i}]: three.js properties need numeric values; skipped.`);
    owned.push({ targetId: a.targetId, property: a.property });
    plan.push({ ...a, target, lib, trig, end });
  });

  const motionSnippets: string[] = [];
  const gsapSnippets: string[] = [];
  const dur = (a: Action): string => (respectReduced ? `reduceMotion ? 0 : ${lit(a.duration ?? 1)}` : lit(a.duration ?? 1));
  const head = respectReduced ? [`  ${reduceLine}`] : [];
  const selectorOf = (t: Target): string => t.selector ?? `#${t.id}`;
  const refName = (t: Target): string => `${toCamel(t.id)}Ref`;

  // ---- Motion: declarative components ----
  for (const t of targets.filter((x) => x.type === 'motion')) {
    const mine = plan.filter((p) => p.target === t);
    if (!mine.length) continue;
    const slots: Record<Trigger, string> = { load: 'animate', hover: 'whileHover', click: 'whileTap', scroll: 'whileInView', timeline: 'animate' };
    const groups = new Map<string, Planned[]>();
    for (const p of mine) groups.set(slots[p.trig], [...(groups.get(slots[p.trig]) ?? []), p]);
    const attrs: string[] = [];
    const froms = mine.filter((p) => p.from !== undefined);
    if (froms.length) attrs.push(`initial={{ ${froms.map((p) => `${q(p.property)}: ${lit(p.from!)}`).join(', ')} }}`);
    for (const [slot, ps] of groups) {
      const values = ps.map((p) => `${q(p.property)}: ${lit(p.end)}`).join(', ');
      const transitions = ps.map((p) => {
        const extra = [`duration: ${respectReduced ? `reduceMotion ? 0 : ${lit(p.duration ?? 1)}` : lit(p.duration ?? 1)}`, `ease: ${q(motionEase(p.ease))}`];
        if (p.delay) extra.push(`delay: ${lit(p.delay)}`);
        if (p.repeat) extra.push(`repeat: ${respectReduced ? 'reduceMotion ? 0 : ' : ''}${p.repeat < 0 ? 'Infinity' : p.repeat}`);
        if (p.yoyo) extra.push(`repeatType: 'reverse'`);
        return `${q(p.property)}: { ${extra.join(', ')} }`;
      });
      attrs.push(`${slot}={{ ${values}, transition: { ${transitions.join(', ')} } }}`);
    }
    motionSnippets.push(
      [
        `import { motion${respectReduced ? ', useReducedMotion' : ''} } from 'motion/react';`,
        ``,
        `export function ${toPascal(t.id, 'Item')}Motion({ children }: { children?: React.ReactNode }) {`,
        ...(respectReduced ? [`  const reduceMotion = useReducedMotion();`] : []),
        `  return (`,
        `    <motion.div`,
        ...attrs.map((a) => `      ${a}`),
        `    >`,
        `      {children}`,
        `    </motion.div>`,
        `  );`,
        `}`,
      ].join('\n'),
    );
  }

  // ---- Motion: imperative (DOM selectors and three.js objects) ----
  for (const p of plan.filter((x) => x.lib === 'motion' && x.target.type !== 'motion' && x.trig !== 'timeline')) {
    const three = p.target.type === 'three';
    const slot = three ? threeSlot(`${refName(p.target)}.current`, p.property) : null;
    const subject = three ? slot!.obj : q(selectorOf(p.target));
    const key = three ? slot!.key : p.property;
    const values = p.from !== undefined ? `[${lit(p.from)}, ${lit(p.end)}]` : lit(p.end);
    const opts = [`duration: ${dur(p)}`, `ease: ${q(motionEase(p.ease))}`];
    if (p.delay) opts.push(`delay: ${lit(p.delay)}`);
    if (p.repeat) opts.push(`repeat: ${respectReduced ? 'reduceMotion ? 0 : ' : ''}${p.repeat < 0 ? 'Infinity' : p.repeat}`);
    if (p.yoyo) opts.push(`repeatType: 'reverse'`);
    const call = (subj: string): string => `animate(${subj}, { ${q(key)}: ${values} }, { ${opts.join(', ')} })`;
    const guard = three ? [`  if (!${refName(p.target)}.current) return;`] : [];
    const lines: string[] = [`// Motion: ${p.target.id}.${p.property} (${p.trig})`];
    if (three && (p.trig === 'hover' || p.trig === 'click')) {
      const handler = `on${toPascal(p.target.id, 'Item')}${p.trig === 'hover' ? 'Hover' : 'Click'}`;
      lines.push(
        `import { animate, type AnimationPlaybackControls } from 'motion';`,
        `const controlsRef = useRef<AnimationPlaybackControls | null>(null);`,
        `const ${handler} = () => {`,
        ...guard,
        ...head,
        `  controlsRef.current?.stop();`,
        `  controlsRef.current = ${call(subject)};`,
        `};`,
        `useEffect(() => () => controlsRef.current?.stop(), []);`,
        `// <mesh ref={${refName(p.target)}} ${p.trig === 'hover' ? 'onPointerOver' : 'onClick'}={${handler}} />`,
      );
    } else if (p.trig === 'hover' || p.trig === 'click') {
      const fn = p.trig === 'hover' ? 'hover' : 'press';
      lines.push(
        `import { animate, ${fn} } from 'motion';`,
        `useEffect(() => {`,
        ...head,
        `  return ${fn}(${q(selectorOf(p.target))}, (element) => {`,
        `    const controls = ${call('element')};`,
        `    return () => { controls.speed = -1; controls.play(); };`,
        `  });`,
        `}, []);`,
      );
    } else if (p.trig === 'scroll') {
      lines.push(
        `import { animate, scroll } from 'motion';`,
        `useEffect(() => {`,
        ...guard,
        ...head,
        `  const controls = ${call(subject)};`,
        `  const stopScroll = scroll(controls);`,
        `  return () => { stopScroll(); controls.stop(); };`,
        `}, []);`,
      );
    } else {
      lines.push(`import { animate } from 'motion';`, `useEffect(() => {`, ...guard, ...head, `  const controls = ${call(subject)};`, `  return () => controls.stop();`, `}, []);`);
    }
    motionSnippets.push(lines.join('\n'));
  }

  // ---- Motion: explicit timeline sequence ----
  const motionTimeline = plan.filter((x) => x.lib === 'motion' && x.trig === 'timeline' && x.target.type !== 'motion');
  if (motionTimeline.length) {
    const steps = motionTimeline.map((p) => {
      const slot = p.target.type === 'three' ? threeSlot(`${refName(p.target)}.current!`, p.property) : null;
      return `    [${slot ? slot.obj : q(selectorOf(p.target))}, { ${q(slot ? slot.key : p.property)}: ${lit(p.end)} }, { duration: ${dur(p)}, ease: ${q(motionEase(p.ease))} }],`;
    });
    motionSnippets.push(['// Motion sequence', `import { animate } from 'motion';`, `useEffect(() => {`, ...head, `  const controls = animate([`, ...steps, `  ]);`, `  return () => controls.stop();`, `}, []);`].join('\n'));
  }

  // ---- GSAP ----
  const gsapProps = (p: Planned, key: string): string => {
    const k = p.target.type !== 'three' && key === 'rotate' ? 'rotation' : key;
    const parts = [`${q(k)}: ${lit(p.end)}`, `duration: ${dur(p)}`, `ease: ${q(gsapEase(p.ease))}`];
    if (p.delay) parts.push(`delay: ${lit(p.delay)}`);
    if (p.repeat) parts.push(`repeat: ${respectReduced ? 'reduceMotion ? 0 : ' : ''}${p.repeat}`);
    if (p.yoyo) parts.push('yoyo: true');
    return `{ ${parts.join(', ')} }`;
  };
  const gsapCall = (p: Planned, extra = ''): string => {
    const slot = p.target.type === 'three' ? threeSlot(`${refName(p.target)}.current!`, p.property) : null;
    const subject = slot ? slot.obj : q(selectorOf(p.target));
    const key = slot ? slot.key : p.property;
    let vars = gsapProps(p, key);
    if (extra) vars = vars.replace(/ \}$/, `, ${extra} }`);
    if (p.from !== undefined) {
      const k = p.target.type !== 'three' && key === 'rotate' ? 'rotation' : key;
      return `gsap.fromTo(${subject}, { ${q(k)}: ${lit(p.from)} }, ${vars})`;
    }
    return `gsap.to(${subject}, ${vars})`;
  };

  for (const p of plan.filter((x) => x.lib === 'gsap' && x.trig !== 'timeline')) {
    const lines = [`// GSAP: ${p.target.id}.${p.property} (${p.trig})`, `import gsap from 'gsap';`];
    if (p.trig === 'scroll') {
      const trigger = p.target.type === 'three' ? (p.target.selector ?? 'body') : selectorOf(p.target);
      lines.push(
        `import { ScrollTrigger } from 'gsap/ScrollTrigger';`,
        `gsap.registerPlugin(ScrollTrigger);`,
        `useEffect(() => {`,
        ...head,
        `  const ctx = gsap.context(() => {`,
        `    ${gsapCall(p, `scrollTrigger: { trigger: ${q(trigger)}, start: 'top bottom', end: 'bottom top', scrub: ${respectReduced ? '!reduceMotion' : 'true'} }`)};`,
        `  });`,
        `  return () => ctx.revert();`,
        `}, []);`,
      );
    } else if (p.trig === 'hover' || p.trig === 'click') {
      if (p.target.type === 'three') {
        const handler = `on${toPascal(p.target.id, 'Item')}${p.trig === 'hover' ? 'Hover' : 'Click'}`;
        lines.push(`const ${handler} = () => {`, ...head, `  ${gsapCall(p, `overwrite: 'auto'`)};`, `};`, `// <mesh ref={${refName(p.target)}} ${p.trig === 'hover' ? 'onPointerOver' : 'onClick'}={${handler}} />`, `useEffect(() => () => { if (${refName(p.target)}.current) gsap.killTweensOf(${threeSlot(`${refName(p.target)}.current`, p.property).obj}); }, []);`);
      } else {
        const [on, off] = p.trig === 'hover' ? ['mouseenter', 'mouseleave'] : ['click', null];
        lines.push(
          `useEffect(() => {`,
          `  const element = document.querySelector(${q(selectorOf(p.target))});`,
          `  if (!element) return;`,
          ...head,
          `  const tween = ${gsapCall(p, 'paused: true')};`,
          `  const enter = () => ${p.trig === 'click' ? 'tween.restart()' : 'tween.play()'};`,
          ...(off ? [`  const leave = () => tween.reverse();`] : []),
          `  element.addEventListener('${on}', enter);`,
          ...(off ? [`  element.addEventListener('${off}', leave);`] : []),
          `  return () => {`,
          `    element.removeEventListener('${on}', enter);`,
          ...(off ? [`    element.removeEventListener('${off}', leave);`] : []),
          `    tween.revert();`,
          `  };`,
          `}, []);`,
        );
      }
    } else {
      lines.push(`useEffect(() => {`, ...head, `  const ctx = gsap.context(() => {`, `    ${gsapCall(p)};`, `  });`, `  return () => ctx.revert();`, `}, []);`);
    }
    gsapSnippets.push(lines.join('\n'));
  }
  const timeline = plan.filter((x) => x.lib === 'gsap' && x.trig === 'timeline');
  if (timeline.length) {
    const steps = timeline.map((p) => {
      const slot = p.target.type === 'three' ? threeSlot(`${refName(p.target)}.current!`, p.property) : null;
      return `    tl.to(${slot ? slot.obj : q(selectorOf(p.target))}, ${gsapProps(p, slot ? slot.key : p.property)});`;
    });
    gsapSnippets.push(['// GSAP timeline (steps run in the order given)', `import gsap from 'gsap';`, `useEffect(() => {`, ...head, `  const ctx = gsap.context(() => {`, `    const tl = gsap.timeline();`, ...steps.map((s) => '  ' + s), `  });`, `  return () => ctx.revert();`, `}, []);`].join('\n'));
  }

  const notes = [
    'Snippets are suggestions to review and place inside a React component (add useEffect/useRef imports and declare the refs).',
    'Every imperative animation returns a cleanup: keep it, or animations leak across unmounts and hot reloads.',
    'One owner per property: do not let a second library (or a useFrame loop) write a property listed here.',
    respectReduced
      ? 'Reduced motion is respected: durations collapse to 0 and repeats are disabled when prefers-reduced-motion is set.'
      : 'Reduced-motion handling was disabled by request; users who prefer reduced motion will still see full animations.',
  ];
  if (plan.some((p) => p.property.startsWith('material.opacity'))) notes.push('Animating material.opacity requires `transparent` on the material.');
  return { motionSnippets, gsapSnippets, cleanupNotes: notes.join(' '), warnings };
}

export const animationArchitectTool = defineTool<Input, Record<string, unknown>>({
  name: 'animation_architect',
  title: 'Animation Architect',
  description:
    'Turns targets (CSS selectors, three.js objects, Motion components) and actions into Motion and/or GSAP snippets with cleanup and reduced-motion handling, enforcing one owner per property. ' +
    'Rule-based: it plans and templates code but does NOT run it, verify it in your app, or "write all the animation" for you. Every snippet is a suggestion to review.',
  inputSchema: {
    type: 'object',
    properties: {
      targets: {
        type: 'array',
        minItems: 1,
        maxItems: 100,
        items: {
          type: 'object',
          properties: { id: { type: 'string', pattern: '^[A-Za-z][A-Za-z0-9_-]{0,63}$' }, type: { enum: ['css', 'three', 'motion'] }, selector: { type: 'string', maxLength: 200 } },
          required: ['id', 'type'],
          additionalProperties: false,
        },
      },
      actions: {
        type: 'array',
        maxItems: 200,
        items: {
          type: 'object',
          properties: {
            targetId: { type: 'string' },
            property: { type: 'string', maxLength: 80 },
            to: { type: ['number', 'string'], maxLength: 80 },
            from: { type: ['number', 'string'], maxLength: 80 },
            duration: { type: 'number', minimum: 0, maximum: 600 },
            delay: { type: 'number', minimum: 0, maximum: 600 },
            ease: { type: 'string', maxLength: 60 },
            trigger: { enum: ['load', 'hover', 'click', 'scroll', 'timeline'] },
            repeat: { type: 'integer', minimum: -1, maximum: 1000 },
            yoyo: { type: 'boolean' },
            library: { enum: ['motion', 'gsap'] },
          },
          required: ['targetId', 'property'],
          additionalProperties: false,
        },
      },
      reducedMotion: { enum: ['respect', 'ignore'], description: 'Default "respect".' },
      projectRoot: { type: 'string' },
    },
    required: ['targets', 'projectRoot'],
    additionalProperties: false,
  },
  outputSchema: {
    type: 'object',
    properties: {
      motionSnippets: { type: 'array', items: { type: 'string' } },
      gsapSnippets: { type: 'array', items: { type: 'string' } },
      cleanupNotes: { type: 'string' },
      warnings: { type: 'array', items: { type: 'string' } },
    },
    required: ['motionSnippets'],
    additionalProperties: false,
  },
  annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  deterministic: true,
  dependencies: ['motion / gsap in the target project'],
  writes: false,
  async handler(input, ctx) {
    resolveProjectRoot(input.projectRoot, ctx.config);
    return planAnimations(input.targets, input.actions ?? [], input.reducedMotion !== 'ignore');
  },
});
