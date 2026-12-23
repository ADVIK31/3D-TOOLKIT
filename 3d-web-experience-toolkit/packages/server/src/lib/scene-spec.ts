import type { JsonSchema } from '@3dx/core';

export type Vec3 = [number, number, number];

export interface LightSpec {
  type: 'ambient' | 'directional' | 'point' | 'spot' | 'hemisphere';
  color?: string;
  groundColor?: string;
  intensity?: number;
  position?: Vec3;
  castShadow?: boolean;
}

export interface ObjectSpec {
  id?: string;
  type: 'box' | 'sphere' | 'plane' | 'cylinder' | 'cone' | 'torus' | 'model' | 'particles';
  position?: Vec3;
  rotation?: Vec3;
  scale?: number | Vec3;
  size?: number | number[];
  color?: string;
  material?: string | { type?: string; color?: string; metalness?: number; roughness?: number; opacity?: number; emissive?: string; wireframe?: boolean };
  metalness?: number;
  roughness?: number;
  opacity?: number;
  castShadow?: boolean;
  receiveShadow?: boolean;
  /** model: path/URL of a .glb/.gltf */
  model?: string;
  /** particles: number of points, cube edge length, point size */
  count?: number;
  spread?: number;
  pointSize?: number;
  /** Hint for responsive tooling: decorative objects may be dropped on small screens. */
  priority?: 'essential' | 'decorative';
}

export interface SceneSpec {
  name?: string;
  background?: string;
  camera?: { type?: 'perspective' | 'orthographic'; position?: Vec3; fov?: number; near?: number; far?: number; zoom?: number; lookAt?: Vec3 };
  controls?: 'orbit' | 'none';
  environment?: string;
  fog?: { color: string; near: number; far: number };
  shadows?: boolean;
  lights?: LightSpec[];
  objects?: ObjectSpec[];
}

const vec3: JsonSchema = { type: 'array', items: { type: 'number', minimum: -1e6, maximum: 1e6 }, minItems: 3, maxItems: 3 };
const color: JsonSchema = { type: 'string', maxLength: 64 };
const unit: JsonSchema = { type: 'number', minimum: 0, maximum: 1 };

export const SCENE_SPEC_SCHEMA: JsonSchema = {
  type: 'object',
  description: 'High-level scene description. See docs/tool-schemas.md for a full example.',
  properties: {
    name: { type: 'string', maxLength: 64 },
    background: color,
    camera: {
      type: 'object',
      properties: {
        type: { enum: ['perspective', 'orthographic'] },
        position: vec3,
        fov: { type: 'number', minimum: 1, maximum: 179 },
        near: { type: 'number', minimum: 0.0001, maximum: 1e6 },
        far: { type: 'number', minimum: 0.001, maximum: 1e7 },
        zoom: { type: 'number', minimum: 0.001, maximum: 1e5 },
        lookAt: vec3,
      },
      additionalProperties: false,
    },
    controls: { enum: ['orbit', 'none'] },
    environment: { type: 'string', maxLength: 32 },
    fog: {
      type: 'object',
      properties: { color, near: { type: 'number', minimum: 0 }, far: { type: 'number', minimum: 0 } },
      required: ['color', 'near', 'far'],
      additionalProperties: false,
    },
    shadows: { type: 'boolean' },
    lights: {
      type: 'array',
      maxItems: 32,
      items: {
        type: 'object',
        properties: {
          type: { enum: ['ambient', 'directional', 'point', 'spot', 'hemisphere'] },
          color,
          groundColor: color,
          intensity: { type: 'number', minimum: 0, maximum: 1000 },
          position: vec3,
          castShadow: { type: 'boolean' },
        },
        required: ['type'],
        additionalProperties: false,
      },
    },
    objects: {
      type: 'array',
      maxItems: 500,
      items: {
        type: 'object',
        properties: {
          id: { type: 'string', maxLength: 64 },
          type: { enum: ['box', 'sphere', 'plane', 'cylinder', 'cone', 'torus', 'model', 'particles'] },
          position: vec3,
          rotation: vec3,
          scale: { type: ['number', 'array'], items: { type: 'number' }, minItems: 3, maxItems: 3 },
          size: { type: ['number', 'array'], items: { type: 'number', minimum: 0 }, minItems: 1, maxItems: 3 },
          color,
          material: { type: ['string', 'object'] },
          metalness: unit,
          roughness: unit,
          opacity: unit,
          castShadow: { type: 'boolean' },
          receiveShadow: { type: 'boolean' },
          model: { type: 'string', maxLength: 500 },
          count: { type: 'integer', minimum: 1, maximum: 50000 },
          spread: { type: 'number', minimum: 0, maximum: 1e5 },
          pointSize: { type: 'number', minimum: 0, maximum: 1000 },
          priority: { enum: ['essential', 'decorative'] },
        },
        required: ['type'],
        additionalProperties: false,
      },
    },
  },
  additionalProperties: false,
};

/** Objects likely to be expensive on small screens (used by the responsive adapter and the scene generator's notes). */
export function heavyObjects(spec: SceneSpec): ObjectSpec[] {
  const objs = spec.objects ?? [];
  return objs.filter((o) => o.type === 'particles' || o.type === 'model' || o.priority === 'decorative' || (o.count ?? 0) > 2000);
}
