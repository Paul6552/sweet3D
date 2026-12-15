import type { MultiPolygon } from 'polygon-clipping'
import {
  BufferGeometry,
  type Camera,
  Color,
  DataTexture,
  DataUtils,
  DoubleSide,
  Float32BufferAttribute,
  Group,
  HalfFloatType,
  InstancedBufferAttribute,
  InstancedMesh,
  Matrix4,
  Mesh,
  MeshStandardMaterial,
  LinearFilter,
  Quaternion,
  RedFormat,
  RGFormat,
  ShaderChunk,
  Uint32BufferAttribute,
  UnsignedByteType,
  Vector3,
  Vector4,
  type Texture,
  type WebGLProgramParametersWithUniforms,
} from 'three'
import { pieceCorners, pointInPolygon, wallPolygon, type Point } from '../model/geometry'
import type { Home, Surface } from '../model/home'
import { visibleLevels } from '../model/levels'
import { slopeReach, terrainHeightAt, type TerrainFace, type TerrainPatch } from '../model/terrain'
import { LAWN_GLSL } from './groundShader'
import type { PhotoStandIn } from './photoRender'
import type { GrassProfile } from './quality'

/**
 * 3D grass on the default lawn. Each ring of blades is one InstancedMesh whose blades lie at random
 * in a square of side `period`; the vertex shader moves every blade to its copy nearest the camera,
 * so the blades stay in place in the world while the camera moves and only wrap around far away,
 * where they have faded out. Rings further out reach twice as far with a quarter of the density.
 * Where grass grows and how high the terrain lies comes from a baked mask and height map (see
 * Grass.tsx). Photos get a static copy of the blades the camera sees (see photoGrassMesh), built on
 * the CPU with the same math as the shader.
 *
 * World frame: x = plan x, z = plan y, y up, all in cm.
 */

/** Height of an average blade in cm. */
const BLADE_HEIGHT = 10
/** Width of an average blade at its root in cm; wider than real blades, as there are far fewer. */
const BLADE_WIDTH = 2.2
/** How far the tip leans back, relative to the height. */
const BLADE_CURVE = 0.3
/** Largest tilt of a blade in radians. */
const MAX_TILT = 0.4
/** The ground lies 0.5 cm below the terrain heights (see Ground). */
const GROUND_OFFSET = -0.5
/** Brightness of a blade at its root and its tip, and the tint of the tip (warmer, slightly yellow). */
const BASE_SHADE = 0.35
const TIP_SHADE = 1.15
const TIP_WARM = [1.1, 1.06, 0.8]
/** Wind direction in the world (x, z) and the mean bend of a blade relative to its height. */
const WIND: [number, number] = [0.944, 0.33]
const WIND_STRENGTH = 0.2
/** Rooms, walls and flat furniture at most this far above the terrain take the grass away (cm). */
const HOUSE_CLEARANCE = 100
/** Furniture up to this height lying on the terrain (decks, paths, pools) takes the grass away (cm). */
const FLAT_PIECE = 30
/** Margin in cm around the house and the terrain areas covered by the mask. */
const REGION_MARGIN = 100
/** Wanted size of a texel of the height map in cm, and the largest size of the map. */
const HEIGHT_CELL = 20
const HEIGHT_MAX = 320
/** Smallest texel of the mask in cm. */
const MASK_CELL = 2
/** Most room floors with a lawn texture that get grass; further ones are treated as other rooms. */
export const MAX_GRASS_FLOORS = 32
/** Room floors lie this far above their level in the 3D view (see HomeScene), the terrain this far below. */
const FLOOR_LIFT = 0.5 - GROUND_OFFSET
/** Widest aspect ratio of a photo (see PHOTO_SIZES) and the margin around its view. */
const PHOTO_ASPECT = 16 / 9
const PHOTO_MARGIN = 1.15

export function isDefaultSurface(surface: Surface | null | undefined): boolean {
  return !surface || (surface.color == null && !surface.texture)
}

/**
 * Catalog ids of lawn textures: "Rasen" of the default catalog and "Gras" of the contributed
 * textures of Sweet Home 3D, found in imported projects. Kept by .sh3d import and export.
 */
const LAWN_TEXTURES = new Set(['eTeks#grass', 'Puybaret#grass2'])

/** A lawn texture chosen as a surface: grass grows there like on the default lawn. */
export function isLawnTexture(surface: Surface | null | undefined): boolean {
  return LAWN_TEXTURES.has(surface?.texture?.catalogId ?? '')
}

/**
 * Whether grass grows on a terrain patch: with its own surface if that is the lawn texture,
 * otherwise if the ground is a lawn ({@code groundLawn}: default lawn or lawn texture).
 */
export function isLawnPatch(patch: Pick<TerrainPatch, 'surface'>, groundLawn: boolean): boolean {
  return isDefaultSurface(patch.surface) ? groundLawn : isLawnTexture(patch.surface)
}

// ---------------------------------------------------------------------------------------------
// Rings and blades

export interface GrassRing {
  /** Distance in cm at which the last blades of the ring disappear. */
  radius: number
  /** Side in cm of the square the blades repeat in. */
  period: number
  count: number
}

export function grassRings(profile: GrassProfile): GrassRing[] {
  return Array.from({ length: profile.rings }, (_, k) => {
    const radius = profile.radius * 2 ** k
    const period = 2 * radius
    return { radius, period, count: Math.round((profile.density / 4 ** k) * (period / 100) ** 2) }
  })
}

/** Distance in cm up to which grass is visible. */
export function grassReach(profile: GrassProfile): number {
  return profile.radius * 2 ** (profile.rings - 1)
}

/** Small deterministic random generator (mulberry32), so a ring looks the same every time. */
function seededRandom(seed: number): () => number {
  let a = seed >>> 0
  return () => {
    a = (a + 0x6d2b79f5) >>> 0
    let t = a
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

/**
 * One blade, height 1 and width 1 at the root: tapering to a single tip and leaning back (−z).
 * position.y is the height along the blade (0 at the root, 1 at the tip); the shader relies on it.
 * The normals face forward and tilt sideways at the edges, like a slightly folded blade.
 */
export function grassBladeGeometry(segments: number): BufferGeometry {
  const positions: number[] = []
  const normals: number[] = []
  const indices: number[] = []
  const normal = (x: number, t: number) => {
    const n = new Vector3(x, 2 * BLADE_CURVE * t, 1).normalize()
    normals.push(n.x, n.y, n.z)
  }
  for (let k = 0; k < segments; k++) {
    const t = k / segments
    const half = 0.5 * (1 - t ** 1.6)
    const z = -BLADE_CURVE * t * t
    positions.push(-half, t, z, half, t, z)
    normal(-0.4, t)
    normal(0.4, t)
  }
  positions.push(0, 1, -BLADE_CURVE)
  normal(0, 1)
  for (let k = 0; k < segments - 1; k++) {
    const a = 2 * k
    indices.push(a, a + 1, a + 3, a, a + 3, a + 2)
  }
  const last = 2 * (segments - 1)
  indices.push(last, last + 1, 2 * segments)
  const geometry = new BufferGeometry()
  geometry.setAttribute('position', new Float32BufferAttribute(positions, 3))
  geometry.setAttribute('normal', new Float32BufferAttribute(normals, 3))
  geometry.setIndex(indices)
  return geometry
}

/** Color variation of a blade, multiplied with the lawn color: mostly green, some darker, a few dry. */
function bladeColor(random: () => number, color: Color): Color {
  const kind = random()
  if (kind < 0.06) return color.setRGB(1.2 + 0.15 * random(), 1.05 + 0.1 * random(), 0.55 + 0.15 * random())
  if (kind < 0.2) return color.setRGB(0.68 + 0.08 * random(), 0.82 + 0.08 * random(), 0.6 + 0.1 * random())
  const value = 0.85 + 0.3 * random()
  return color.setRGB(value * (0.9 + 0.14 * random()), value, value * (0.86 + 0.18 * random()))
}

const UP = new Vector3(0, 1, 0)

/**
 * The blades of a ring: in instanceMatrix the root in [0, period)² with y = 0, a random rotation
 * around y, a small tilt and the size; per instance color via setColorAt; in `grassSeed` two random
 * numbers for the distance fade and the edge of the mask.
 */
export function createGrassRing(ring: GrassRing, index: number, segments: number, material: MeshStandardMaterial): InstancedMesh<BufferGeometry, MeshStandardMaterial> {
  const random = seededRandom(index * 7919 + 17)
  const geometry = grassBladeGeometry(segments)
  const mesh = new InstancedMesh(geometry, material, ring.count)
  const seeds = new Float32Array(ring.count * 2)
  const matrix = new Matrix4()
  const position = new Vector3()
  const rotation = new Quaternion()
  const tilt = new Quaternion()
  const axis = new Vector3()
  const scale = new Vector3()
  const color = new Color()
  for (let i = 0; i < ring.count; i++) {
    position.set(random() * ring.period, 0, random() * ring.period)
    rotation.setFromAxisAngle(UP, random() * 2 * Math.PI)
    const angle = random() * 2 * Math.PI
    axis.set(Math.cos(angle), 0, Math.sin(angle))
    rotation.premultiply(tilt.setFromAxisAngle(axis, random() ** 2 * MAX_TILT))
    const height = BLADE_HEIGHT * (0.6 + 0.8 * random())
    scale.set(BLADE_WIDTH * (0.7 + 0.6 * random()), height, height)
    mesh.setMatrixAt(i, matrix.compose(position, rotation, scale))
    mesh.setColorAt(i, bladeColor(random, color))
    seeds[2 * i] = random()
    seeds[2 * i + 1] = random()
  }
  geometry.setAttribute('grassSeed', new InstancedBufferAttribute(seeds, 2))
  // The shader places the blades; neither the bounds nor raycasting of the instances apply
  mesh.frustumCulled = false
  mesh.raycast = () => {}
  mesh.receiveShadow = true
  // Photos get a static copy instead, see photoGrassMesh
  mesh.userData.photo = false
  return mesh
}

// ---------------------------------------------------------------------------------------------
// Where grass grows

/** Terrain and house as the 3D view has them (see TerrainScene in Environment.tsx). */
export interface GrassTerrain {
  home: Pick<Home, 'terrain' | 'rooms' | 'walls' | 'levels' | 'selectedLevel' | 'furniture'>
  patches: TerrainPatch[]
  faces: TerrainFace[]
}

/** Rectangle of the plan (cm) covered by the mask and the height map, with their sizes in texels. */
export interface GrassRegion {
  minX: number
  minY: number
  sizeX: number
  sizeY: number
  mask: [number, number]
  heights: [number, number]
}

/** Values over a {@link GrassRegion}, row by row from minY, texel centers like a texture. */
export interface GrassGrid {
  width: number
  height: number
  data: ArrayLike<number>
}

export interface GrassField {
  region: GrassRegion
  /** 0 to 255: where grass grows. */
  mask: GrassGrid
  /** Mask outside the region (0 to 1): 1 where the ground is a lawn, else 0. */
  outside: number
  /** Terrain height in cm. Outside the region 0. */
  heights: GrassGrid
  /**
   * Per texel of the mask, without filtering: 0 on the terrain, k on the k-th room floor with a
   * lawn texture, where the blades stand at {@code floorHeights[k - 1]} instead.
   */
  floors: Uint8Array
  floorHeights: number[]
  /** Highest point grass stands on. */
  top: number
}

/** Room floor with a lawn texture: grass grows on it at its height, in place of the terrain below. */
export interface GrassFloor {
  points: Point[]
  /** Height in cm, like a terrain height (the blades start {@link GROUND_OFFSET} lower). */
  height: number
}

/** Lawn floors of the rooms shown in the 3D view (the selected level and those below). */
function lawnRooms(home: GrassTerrain['home']) {
  const shown = new Map(visibleLevels(home).map((level) => [level?.id ?? null, level?.elevation ?? 0]))
  return home.rooms
    .filter((r) => r.floorVisible && r.points.length >= 3 && shown.has(r.level) && isLawnTexture(r.floor))
    .slice(0, MAX_GRASS_FLOORS)
    .map((room) => ({ room, height: shown.get(room.level)! + FLOOR_LIFT }))
}

export function grassFloors(home: GrassTerrain['home']): GrassFloor[] {
  return lawnRooms(home).map(({ room, height }) => ({ points: room.points, height }))
}

/** What takes the grass away or carries it (see {@link grassCuts}) and the terrain areas with their slopes, plus a margin. */
export function grassRegion(terrain: GrassTerrain, maskSize: number): GrassRegion {
  const { home } = terrain
  const { rooms, solids } = grassCuts(home)
  const points: Point[] = [...rooms, ...solids, ...grassFloors(home).map((f) => f.points)].flat()
  home.terrain.forEach((area, i) => {
    const reach = slopeReach(home.terrain, i)
    for (const [x, y] of area.points) points.push([x - reach, y - reach], [x + reach, y + reach])
  })
  if (points.length === 0) points.push([-500, -500], [500, 500])
  const minX = Math.min(...points.map((p) => p[0])) - REGION_MARGIN
  const minY = Math.min(...points.map((p) => p[1])) - REGION_MARGIN
  const width = Math.max(...points.map((p) => p[0])) + REGION_MARGIN - minX
  const depth = Math.max(...points.map((p) => p[1])) + REGION_MARGIN - minY
  const cell = Math.max(MASK_CELL, Math.max(width, depth) / maskSize)
  const mask: [number, number] = [Math.ceil(width / cell), Math.ceil(depth / cell)]
  const heightCell = Math.max(HEIGHT_CELL, Math.max(width, depth) / HEIGHT_MAX)
  return {
    minX,
    minY,
    sizeX: mask[0] * cell,
    sizeY: mask[1] * cell,
    mask,
    heights: [Math.max(2, Math.ceil(width / heightCell)), Math.max(2, Math.ceil(depth / heightCell))],
  }
}

/** Outlines that take the grass away, see {@link grassCuts}. */
export interface GrassCuts {
  /** Rooms without lawn: lawn floors are drawn over them. */
  rooms: Point[][]
  /** Walls and flat furniture: drawn over lawn floors too. */
  solids: Point[][]
}

/**
 * Outlines that take the grass away: rooms and walls whose level lies at most
 * {@link HOUSE_CLEARANCE} above the terrain (floors would show the blades, balconies higher up keep
 * the grass below them) and flat furniture lying on the terrain; on levels with lawn floors also
 * the walls and flat furniture standing on them. Lawn floors themselves are no cuts.
 */
export function grassCuts(home: GrassTerrain['home']): GrassCuts {
  const elevation = (level: string | null) => home.levels.find((l) => l.id === level)?.elevation ?? 0
  const nearTerrain = (level: string | null, points: Point[], clearance: number) =>
    elevation(level) <= Math.max(...points.map((p) => terrainHeightAt(home.terrain, p))) + clearance
  const lawn = lawnRooms(home)
  const lawnIds = new Set(lawn.map(({ room }) => room.id))
  const lawnLevels = new Set(lawn.map(({ room }) => room.level))
  const wallsById = new Map(home.walls.map((w) => [w.id, w]))
  const rooms = home.rooms.filter((r) => r.points.length >= 3 && !lawnIds.has(r.id) && nearTerrain(r.level, r.points, HOUSE_CLEARANCE)).map((r) => r.points)
  const walls = home.walls
    .map((w) => ({ wall: w, polygon: wallPolygon(w, wallsById) }))
    .filter(({ wall, polygon }) => lawnLevels.has(wall.level) || nearTerrain(wall.level, polygon, HOUSE_CLEARANCE))
  const pieces = home.furniture.filter(
    (p) =>
      p.visible &&
      !p.doorOrWindow &&
      !p.roofId &&
      p.height <= FLAT_PIECE &&
      ((lawnLevels.has(p.level) && p.elevation <= FLAT_PIECE) || nearTerrain(p.level, [[p.x, p.y]], FLAT_PIECE - p.elevation)),
  )
  return { rooms, solids: [...walls.map((w) => w.polygon), ...pieces.map((p) => pieceCorners(p))] }
}

/** Which lawn floor (1-based, 0 for none) each texel center of the mask lies on; later floors win. */
export function grassFloorIndex(floors: GrassFloor[], region: GrassRegion): Uint8Array {
  const [width, height] = region.mask
  const index = new Uint8Array(width * height)
  const cellX = region.sizeX / width
  const cellY = region.sizeY / height
  floors.forEach(({ points }, k) => {
    const xs = points.map((p) => p[0])
    const ys = points.map((p) => p[1])
    const i0 = Math.max(0, Math.floor((Math.min(...xs) - region.minX) / cellX))
    const i1 = Math.min(width - 1, Math.ceil((Math.max(...xs) - region.minX) / cellX))
    const j0 = Math.max(0, Math.floor((Math.min(...ys) - region.minY) / cellY))
    const j1 = Math.min(height - 1, Math.ceil((Math.max(...ys) - region.minY) / cellY))
    for (let j = j0; j <= j1; j++) {
      const y = region.minY + (j + 0.5) * cellY
      for (let i = i0; i <= i1; i++) if (pointInPolygon([region.minX + (i + 0.5) * cellX, y], points)) index[j * width + i] = k + 1
    }
  })
  return index
}

/**
 * Everything the mask and the height map depend on, so they are only baked again when it changes:
 * moving a chair or a lamp leaves the grass alone.
 */
export function grassFieldKey(terrain: GrassTerrain, groundLawn: boolean): string {
  return JSON.stringify({
    terrain: terrain.home.terrain,
    patches: terrain.patches.map((p) => [p.polygons, isLawnPatch(p, groundLawn)]),
    faces: terrain.faces.map((f) => [f.a, f.b]),
    cuts: grassCuts(terrain.home),
    floors: grassFloors(terrain.home),
  })
}

/**
 * What the mask is drawn from, in this order: lawn patches, patches with their own surface, rooms,
 * lawn floors, walls and flat furniture, terrain faces.
 */
export interface GrassMaskShapes {
  lawn: MultiPolygon[]
  bare: MultiPolygon[]
  cuts: GrassCuts
  floors: GrassFloor[]
  /** Vertical faces: no grass along them, as the height map smooths the step over a few texels. */
  edges: [Point, Point][]
  /** Width in cm of the strip without grass along the faces. */
  edgeWidth: number
}

export function grassMaskShapes(terrain: GrassTerrain, region: GrassRegion, groundLawn: boolean): GrassMaskShapes {
  return {
    lawn: terrain.patches.filter((p) => isLawnPatch(p, groundLawn)).map((p) => p.polygons),
    bare: terrain.patches.filter((p) => !isLawnPatch(p, groundLawn)).map((p) => p.polygons),
    cuts: grassCuts(terrain.home),
    floors: grassFloors(terrain.home),
    edges: terrain.faces.map((f) => [f.a, f.b]),
    edgeWidth: 2.5 * Math.max(region.sizeX / region.heights[0], region.sizeY / region.heights[1]),
  }
}

/** Terrain heights at the texel centers of the height map. */
export function grassHeights(home: GrassTerrain['home'], region: GrassRegion): Float32Array {
  const [width, height] = region.heights
  const data = new Float32Array(width * height)
  if (!home.terrain.some((a) => !a.drape && a.points.length >= 3)) return data
  for (let j = 0; j < height; j++) {
    const y = region.minY + ((j + 0.5) * region.sizeY) / height
    for (let i = 0; i < width; i++) data[j * width + i] = terrainHeightAt(home.terrain, [region.minX + ((i + 0.5) * region.sizeX) / width, y])
  }
  return data
}

/** Bilinear lookup like a linearly filtered texture with clamp to edge. */
function sampleGrid(grid: GrassGrid, u: number, v: number): number {
  const x = Math.min(Math.max(u * grid.width - 0.5, 0), grid.width - 1)
  const y = Math.min(Math.max(v * grid.height - 0.5, 0), grid.height - 1)
  const x0 = Math.floor(x)
  const y0 = Math.floor(y)
  const x1 = Math.min(x0 + 1, grid.width - 1)
  const y1 = Math.min(y0 + 1, grid.height - 1)
  const fx = x - x0
  const fy = y - y0
  const at = (i: number, j: number) => grid.data[j * grid.width + i]
  return (at(x0, y0) * (1 - fx) + at(x1, y0) * fx) * (1 - fy) + (at(x0, y1) * (1 - fx) + at(x1, y1) * fx) * fy
}

/** Mask (0 to 1) and the height the blades stand on at a plan point, as the shader reads them. */
export function grassFieldAt(field: GrassField, x: number, y: number): { mask: number; height: number } {
  const { region, mask } = field
  const u = (x - region.minX) / region.sizeX
  const v = (y - region.minY) / region.sizeY
  if (u < 0 || v < 0 || u > 1 || v > 1) return { mask: field.outside, height: 0 }
  // Nearest texel, like texelFetch
  const i = Math.min(Math.floor(u * mask.width), mask.width - 1)
  const j = Math.min(Math.floor(v * mask.height), mask.height - 1)
  const floor = Math.min(field.floors[j * mask.width + i], MAX_GRASS_FLOORS)
  return { mask: sampleGrid(mask, u, v) / 255, height: floor > 0 ? field.floorHeights[floor - 1] : sampleGrid(field.heights, u, v) }
}

// ---------------------------------------------------------------------------------------------
// Shader

/** Uniforms shared by all rings; the ring's own ones are added per material. */
export interface GrassUniforms {
  grassTime: { value: number }
  grassCamera: { value: Vector3 }
  grassMask: { value: Texture | null }
  /** Mask outside the region, see {@link GrassField.outside}. */
  grassOutside: { value: number }
  grassHeight: { value: Texture | null }
  /** Heights of the lawn floors, see {@link GrassField.floors}. */
  grassFloors: { value: Float32Array }
  /** minX, minY of the region and 1 / its size. */
  grassRegion: { value: Vector4 }
  /** Reach of the innermost ring: blades further away get wider. */
  grassInner: { value: number }
  grassTranslucency: { value: number }
}

export function grassUniforms(): GrassUniforms {
  return {
    grassTime: { value: 0 },
    grassCamera: { value: new Vector3() },
    grassMask: { value: null },
    grassOutside: { value: 1 },
    grassHeight: { value: null },
    grassFloors: { value: new Float32Array(MAX_GRASS_FLOORS) },
    grassRegion: { value: new Vector4(0, 0, 1, 1) },
    grassInner: { value: 500 },
    grassTranslucency: { value: 0 },
  }
}

const f = (v: number) => v.toFixed(4)

const VERTEX_PREFIX = /* glsl */ `
uniform float grassTime;
uniform vec3 grassCamera;
uniform sampler2D grassMask;
uniform float grassOutside;
uniform sampler2D grassHeight;
uniform float grassFloors[${MAX_GRASS_FLOORS}];
uniform vec4 grassRegion;
uniform float grassInner;
uniform float grassPeriod;
uniform float grassRadius;
attribute vec2 grassSeed;
${LAWN_GLSL}
`

/**
 * Blade into the world: copy nearest the camera, onto the terrain, shrunk towards its root where the
 * mask ends or the ring fades out, bent by the wind (the root stays, the tip moves most). The same
 * steps as {@link photoGrassMesh}.
 */
const VERTEX_BODY = /* glsl */ `
vec3 grassRoot = instanceMatrix[3].xyz;
vec2 grassBase = grassRoot.xz + grassPeriod * floor((grassCamera.xz - grassRoot.xz) / grassPeriod + 0.5);
vec2 grassUv = (grassBase - grassRegion.xy) * grassRegion.zw;
bool grassInside = grassUv.x >= 0.0 && grassUv.y >= 0.0 && grassUv.x <= 1.0 && grassUv.y <= 1.0;
float grassMaskValue = grassInside ? textureLod(grassMask, grassUv, 0.0).r : grassOutside;
float grassGround = 0.0;
if (grassInside) {
  // Lawn floor of the texel, unfiltered: blades stand on it instead of the terrain
  ivec2 grassMaskSize = textureSize(grassMask, 0);
  ivec2 grassTexel = min(ivec2(grassUv * vec2(grassMaskSize)), grassMaskSize - 1);
  int grassFloor = min(int(texelFetch(grassMask, grassTexel, 0).g * 255.0 + 0.5), ${MAX_GRASS_FLOORS});
  grassGround = grassFloor > 0 ? grassFloors[grassFloor - 1] : textureLod(grassHeight, grassUv, 0.0).r;
}
grassGround += ${f(GROUND_OFFSET)};
vec3 grassAnchor = vec3(grassBase.x, grassGround, grassBase.y);
float grassDistance = distance(grassAnchor, grassCamera);
float grassEnd = grassRadius * (0.55 + 0.45 * grassSeed.x);
float grassSize = clamp((grassEnd - grassDistance) / (0.12 * grassRadius), 0.0, 1.0)
  * clamp((grassMaskValue - 0.3 - 0.4 * grassSeed.y) / 0.15, 0.0, 1.0);
// Frame of the ground shader (plan x, -plan y), for the same patches as the painted lawn
vec2 grassPlan = vec2(grassBase.x, -grassBase.y);
float grassTall = 0.75 + 0.5 * groundNoise(grassPlan * 0.004 + 5.3);
float grassWiden = min(1.0 + max(grassDistance - grassInner, 0.0) / grassInner * 0.5, 3.0);
float grassT = position.y;
vec3 grassBlade = mat3(instanceMatrix) * (transformed * vec3(grassWiden, grassTall, grassTall));
float grassLength = length(instanceMatrix[1].xyz) * grassTall;
const vec2 grassWind = vec2(${f(WIND[0])}, ${f(WIND[1])});
float grassGust = groundNoise(grassBase * 0.0025 - grassWind * grassTime * 0.6);
float grassBend = ${f(WIND_STRENGTH)} * (0.3 + grassGust) + 0.06 * sin(grassTime * 1.9 + dot(grassBase, grassWind) * 0.015 + grassSeed.x * 6.283);
float grassFlutter = 0.04 * sin(grassTime * 4.7 + grassSeed.y * 40.0);
vec2 grassSway = grassWind * grassBend + vec2(-grassWind.y, grassWind.x) * grassFlutter;
float grassWeight = grassT * grassT * grassLength;
vec3 grassPos = grassAnchor + (grassBlade + vec3(grassSway.x, -0.4 * dot(grassSway, grassSway), grassSway.y) * grassWeight) * grassSize;
#ifdef USE_INSTANCING_COLOR
  // Dark at the root, rich to slightly warm green towards the tip
  vColor.rgb *= mix(${f(BASE_SHADE)}, ${f(TIP_SHADE)}, grassT) * mix(vec3(1.0), vec3(${TIP_WARM.map(f).join(', ')}), grassT * grassT) * lawnPatches(grassPlan, 1.0);
#endif
`

/**
 * Normals mostly upwards: a lawn is lit like a surface, not like many thin cards. Turned by the
 * rotation of the blade only; with its size (narrow but tall) the rounding would point sideways.
 */
const NORMAL = /* glsl */ `
mat3 grassRotation = mat3( normalize( instanceMatrix[ 0 ].xyz ), normalize( instanceMatrix[ 1 ].xyz ), normalize( instanceMatrix[ 2 ].xyz ) );
vec3 transformedNormal = normalMatrix * normalize( normalize( grassRotation * objectNormal ) + vec3( 0.0, 1.5, 0.0 ) );
`

const FRAGMENT_LIGHT = /* glsl */ `
#include <lights_physical_pars_fragment>
uniform float grassTranslucency;
// Sunlight shining through blades lit from behind
void RE_Direct_Grass( const in IncidentLight directLight, const in vec3 geometryPosition, const in vec3 geometryNormal, const in vec3 geometryViewDir, const in vec3 geometryClearcoatNormal, const in PhysicalMaterial material, inout ReflectedLight reflectedLight ) {
  RE_Direct_Physical( directLight, geometryPosition, geometryNormal, geometryViewDir, geometryClearcoatNormal, material, reflectedLight );
  float back = pow( saturate( dot( geometryViewDir, - directLight.direction ) ), 4.0 );
  reflectedLight.directDiffuse += directLight.color * BRDF_Lambert( material.diffuseContribution ) * back * grassTranslucency;
}
#undef RE_Direct
#define RE_Direct RE_Direct_Grass
`

export function patchGrassShader(shader: WebGLProgramParametersWithUniforms, uniforms: object): void {
  Object.assign(shader.uniforms, uniforms)
  shader.vertexShader =
    VERTEX_PREFIX +
    shader.vertexShader
      .replace('#include <defaultnormal_vertex>', NORMAL)
      .replace('#include <begin_vertex>', `#include <begin_vertex>\n${VERTEX_BODY}`)
      .replace('#include <project_vertex>', 'vec4 mvPosition = viewMatrix * vec4( grassPos, 1.0 );\ngl_Position = projectionMatrix * mvPosition;')
      .replace('#include <worldpos_vertex>', 'vec4 worldPosition = vec4( grassPos, 1.0 );')
  shader.fragmentShader = shader.fragmentShader
    // Both sides of a blade keep the upward normal
    .replace('#include <normal_fragment_begin>', ShaderChunk.normal_fragment_begin.replace('normal *= faceDirection;', ''))
    .replace('#include <lights_physical_pars_fragment>', FRAGMENT_LIGHT)
}

/** Material of a ring; all rings share one program and the {@link GrassUniforms}. */
export function grassMaterial(uniforms: GrassUniforms, ring: GrassRing): MeshStandardMaterial {
  const material = new MeshStandardMaterial({ roughness: 0.75, side: DoubleSide })
  const own = { grassPeriod: { value: ring.period }, grassRadius: { value: ring.radius } }
  material.onBeforeCompile = (shader) => patchGrassShader(shader, { ...uniforms, ...own })
  material.customProgramCacheKey = () => 'grass'
  return material
}

// ---------------------------------------------------------------------------------------------
// Photos: the same blades as static geometry

const fract = (v: number) => v - Math.floor(v)

/** groundHash of LAWN_GLSL. */
function groundHash(x: number, y: number): number {
  let px = fract(x * 0.1031)
  let py = fract(y * 0.1031)
  let pz = fract(x * 0.1031)
  const d = px * (py + 33.33) + py * (pz + 33.33) + pz * (px + 33.33)
  px += d
  py += d
  pz += d
  return fract((px + py) * pz)
}

/** groundNoise of LAWN_GLSL. */
function groundNoise(x: number, y: number): number {
  const ix = Math.floor(x)
  const iy = Math.floor(y)
  const fx = x - ix
  const fy = y - iy
  const ux = fx * fx * (3 - 2 * fx)
  const uy = fy * fy * (3 - 2 * fy)
  const a = groundHash(ix, iy) + (groundHash(ix + 1, iy) - groundHash(ix, iy)) * ux
  const b = groundHash(ix, iy + 1) + (groundHash(ix + 1, iy + 1) - groundHash(ix, iy + 1)) * ux
  return a + (b - a) * uy
}

const smoothstep = (a: number, b: number, x: number) => {
  const t = Math.min(Math.max((x - a) / (b - a), 0), 1)
  return t * t * (3 - 2 * t)
}

/** lawnPatches of LAWN_GLSL with variation 1. */
function lawnPatches(x: number, y: number): [number, number, number] {
  const mx = x * 0.01
  const my = y * 0.01
  const bright = groundNoise(mx * 0.23, my * 0.23) * 0.55 + groundNoise(mx * 0.06 + 3.1, my * 0.06 + 3.1) * 0.3 + groundNoise(mx * 0.9 + 7.7, my * 0.9 + 7.7) * 0.15
  const dry = smoothstep(0.55, 0.9, groundNoise(mx * 0.11 + 11.3, my * 0.11 + 11.3))
  const shade = 0.84 + (1.12 - 0.84) * bright
  return [(1 + 0.08 * dry) * shade, (1 + 0.03 * dry) * shade, (1 - 0.2 * dry) * shade]
}

/** Camera of a photo: position, viewing direction and vertical field of view in degrees. */
export interface PhotoGrassCamera {
  position: Vector3
  direction: Vector3
  fov: number
}

export interface PhotoGrassInput {
  rings: { ring: GrassRing; mesh: InstancedMesh }[]
  field: GrassField
  /** Reach of the innermost ring. */
  inner: number
  time: number
  color: Color
}

/**
 * Static copy of the blades the photo camera sees, wind frozen at {@code time}, as one mesh with
 * vertex colors. Each blade gets a back side of its own with an upward normal of that side, as the
 * path tracer turns the normal of a face seen from behind.
 */
export function photoGrassMesh({ rings, field, inner, time, color }: PhotoGrassInput, camera: PhotoGrassCamera): Mesh | null {
  const tanHalf = Math.tan((camera.fov * Math.PI) / 360) * Math.hypot(1, PHOTO_ASPECT) * PHOTO_MARGIN
  const cosCone = Math.cos(Math.atan(tanHalf))
  const cam = camera.position
  const dir = camera.direction.clone().normalize()
  const positions: number[] = []
  const normals: number[] = []
  const colors: number[] = []
  const indices: number[] = []
  const n = new Vector3()
  for (const { ring, mesh } of rings) {
    const m = mesh.instanceMatrix.array
    const tints = mesh.instanceColor?.array
    const seeds = mesh.geometry.getAttribute('grassSeed').array
    const bladePositions = mesh.geometry.getAttribute('position').array
    const bladeNormals = mesh.geometry.getAttribute('normal').array
    const bladeIndex = mesh.geometry.index!.array
    const vertices = bladePositions.length / 3
    for (let i = 0; i < mesh.count; i++) {
      const o = 16 * i
      const baseX = m[o + 12] + ring.period * Math.floor((cam.x - m[o + 12]) / ring.period + 0.5)
      const baseZ = m[o + 14] + ring.period * Math.floor((cam.z - m[o + 14]) / ring.period + 0.5)
      const { mask, height } = grassFieldAt(field, baseX, baseZ)
      const anchorY = height + GROUND_OFFSET
      const distance = Math.hypot(baseX - cam.x, anchorY - cam.y, baseZ - cam.z)
      const seedA = seeds[2 * i]
      const seedB = seeds[2 * i + 1]
      const end = ring.radius * (0.55 + 0.45 * seedA)
      const size = Math.min(Math.max((end - distance) / (0.12 * ring.radius), 0), 1) * Math.min(Math.max((mask - 0.3 - 0.4 * seedB) / 0.15, 0), 1)
      if (size <= 0) continue
      // Inside the view (towards the middle of the blade); blades right at the camera always
      const toX = baseX - cam.x
      const toY = anchorY + BLADE_HEIGHT / 2 - cam.y
      const toZ = baseZ - cam.z
      const length = Math.hypot(toX, toY, toZ)
      if (length > 50 && (toX * dir.x + toY * dir.y + toZ * dir.z) / length < cosCone) continue

      const planX = baseX
      const planY = -baseZ
      const tall = 0.75 + 0.5 * groundNoise(planX * 0.004 + 5.3, planY * 0.004 + 5.3)
      const widen = Math.min(1 + (Math.max(distance - inner, 0) / inner) * 0.5, 3)
      const c0 = [m[o], m[o + 1], m[o + 2]]
      const c1 = [m[o + 4], m[o + 5], m[o + 6]]
      const c2 = [m[o + 8], m[o + 9], m[o + 10]]
      const l0 = Math.hypot(c0[0], c0[1], c0[2])
      const l1 = Math.hypot(c1[0], c1[1], c1[2])
      const l2 = Math.hypot(c2[0], c2[1], c2[2])
      const bladeLength = l1 * tall
      const gust = groundNoise(baseX * 0.0025 - WIND[0] * time * 0.6, baseZ * 0.0025 - WIND[1] * time * 0.6)
      const bend = WIND_STRENGTH * (0.3 + gust) + 0.06 * Math.sin(time * 1.9 + (baseX * WIND[0] + baseZ * WIND[1]) * 0.015 + seedA * 6.283)
      const flutter = 0.04 * Math.sin(time * 4.7 + seedB * 40)
      const swayX = WIND[0] * bend - WIND[1] * flutter
      const swayZ = WIND[1] * bend + WIND[0] * flutter
      const swayY = -0.4 * (swayX * swayX + swayZ * swayZ)
      const patches = lawnPatches(planX, planY)
      const tint = tints ? [tints[3 * i], tints[3 * i + 1], tints[3 * i + 2]] : [1, 1, 1]

      for (const side of [1, -1]) {
        const first = positions.length / 3
        for (let v = 0; v < vertices; v++) {
          const px = bladePositions[3 * v] * widen
          const t = bladePositions[3 * v + 1]
          const py = t * tall
          const pz = bladePositions[3 * v + 2] * tall
          const weight = t * t * bladeLength
          positions.push(
            baseX + (c0[0] * px + c1[0] * py + c2[0] * pz + swayX * weight) * size,
            anchorY + (c0[1] * px + c1[1] * py + c2[1] * pz + swayY * weight) * size,
            baseZ + (c0[2] * px + c1[2] * py + c2[2] * pz + swayZ * weight) * size,
          )
          // As the shader: turned by the rotation of the blade, then tilted upwards
          const nx = (bladeNormals[3 * v] * side) / l0
          const ny = bladeNormals[3 * v + 1] / l1
          const nz = (bladeNormals[3 * v + 2] * side) / l2
          n.set(c0[0] * nx + c1[0] * ny + c2[0] * nz, c0[1] * nx + c1[1] * ny + c2[1] * nz, c0[2] * nx + c1[2] * ny + c2[2] * nz).normalize()
          n.y += 1.5
          n.normalize()
          normals.push(n.x, n.y, n.z)
          const shade = BASE_SHADE + (TIP_SHADE - BASE_SHADE) * t
          const warm = t * t
          for (let c = 0; c < 3; c++) colors.push(tint[c] * shade * (1 + (TIP_WARM[c] - 1) * warm) * patches[c])
        }
        for (let k = 0; k < bladeIndex.length; k += 3) {
          const [a, b, c] = [bladeIndex[k], bladeIndex[k + 1], bladeIndex[k + 2]]
          if (side > 0) indices.push(first + a, first + b, first + c)
          else indices.push(first + a, first + c, first + b)
        }
      }
    }
  }
  if (indices.length === 0) return null
  const geometry = new BufferGeometry()
  geometry.setAttribute('position', new Float32BufferAttribute(positions, 3))
  geometry.setAttribute('normal', new Float32BufferAttribute(normals, 3))
  geometry.setAttribute('color', new Float32BufferAttribute(colors, 3))
  geometry.setIndex(new Uint32BufferAttribute(indices, 1))
  return new Mesh(geometry, new MeshStandardMaterial({ color, roughness: 0.75, vertexColors: true }))
}

// ---------------------------------------------------------------------------------------------
// Scene object

function fieldTextures(field: GrassField): [DataTexture, DataTexture] {
  // Mask in red, filtered; the lawn floor index in green, read unfiltered
  const pairs = new Uint8Array(2 * field.floors.length)
  for (let i = 0; i < field.floors.length; i++) {
    pairs[2 * i] = field.mask.data[i]
    pairs[2 * i + 1] = field.floors[i]
  }
  const mask = new DataTexture(pairs, field.mask.width, field.mask.height, RGFormat, UnsignedByteType)
  const halves = new Uint16Array(field.heights.data.length)
  for (let i = 0; i < halves.length; i++) halves[i] = DataUtils.toHalfFloat(field.heights.data[i])
  const heights = new DataTexture(halves, field.heights.width, field.heights.height, RedFormat, HalfFloatType)
  for (const texture of [mask, heights]) {
    texture.magFilter = texture.minFilter = LinearFilter
    texture.unpackAlignment = 1
    texture.needsUpdate = true
  }
  return [mask, heights]
}

/** The rings of one quality profile with their shared uniforms, as one group for the scene. */
export class GrassLayer {
  readonly group = new Group()
  private readonly uniforms = grassUniforms()
  private readonly rings: { ring: GrassRing; mesh: InstancedMesh<BufferGeometry, MeshStandardMaterial> }[]
  private readonly position = new Vector3()
  private readonly profile: GrassProfile
  private field: GrassField | null = null
  private color = new Color()

  constructor(profile: GrassProfile) {
    this.profile = profile
    this.uniforms.grassInner.value = profile.radius
    this.uniforms.grassTranslucency.value = profile.translucency
    this.rings = grassRings(profile).map((ring, k) => ({ ring, mesh: createGrassRing(ring, k, profile.segments, grassMaterial(this.uniforms, ring)) }))
    this.group.add(...this.rings.map((r) => r.mesh))
    // Not visible before the first field
    this.group.visible = false
    const standIn: PhotoStandIn = (camera) => this.photoMesh(camera)
    this.group.userData.photoStandIn = standIn
  }

  /** Where the grass grows; replaces the textures of the previous field. */
  setField(field: GrassField): void {
    this.disposeTextures()
    const [mask, heights] = fieldTextures(field)
    const { region } = field
    this.uniforms.grassMask.value = mask
    this.uniforms.grassOutside.value = field.outside
    this.uniforms.grassHeight.value = heights
    this.uniforms.grassFloors.value.fill(0).set(field.floorHeights.slice(0, MAX_GRASS_FLOORS))
    this.uniforms.grassRegion.value.set(region.minX, region.minY, 1 / region.sizeX, 1 / region.sizeY)
    this.field = field
    this.group.visible = true
  }

  setColor(color: Color): void {
    this.color.copy(color)
    for (const { mesh } of this.rings) mesh.material.color.copy(color)
  }

  /** Per frame: wind time and camera; rings out of reach of a camera high above are skipped. */
  update(camera: Camera, time: number): void {
    // Kept small, so the wind does not lose float precision after hours
    this.uniforms.grassTime.value = time % 7200
    camera.getWorldPosition(this.position)
    this.uniforms.grassCamera.value.copy(this.position)
    const above = this.position.y - (this.field?.top ?? 0)
    for (const { ring, mesh } of this.rings) mesh.visible = above < ring.radius
  }

  private photoMesh(camera: Camera): Mesh | null {
    if (!this.field || !this.group.visible) return null
    const fov = 'fov' in camera ? (camera.fov as number) : 50
    const input = { rings: this.rings, field: this.field, inner: this.profile.radius, time: this.uniforms.grassTime.value, color: this.color.clone() }
    return photoGrassMesh(input, { position: camera.getWorldPosition(new Vector3()), direction: camera.getWorldDirection(new Vector3()), fov })
  }

  private disposeTextures(): void {
    this.uniforms.grassMask.value?.dispose()
    this.uniforms.grassHeight.value?.dispose()
  }

  dispose(): void {
    this.disposeTextures()
    for (const { mesh } of this.rings) {
      mesh.geometry.dispose()
      mesh.material.dispose()
      mesh.dispose()
    }
  }
}
