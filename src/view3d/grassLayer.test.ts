import { Color, Mesh, MeshStandardMaterial, Quaternion, Scene, Vector3 } from 'three'
import { describe, expect, it } from 'vitest'
import type { Point } from '../model/geometry'
import { createEmptyHome, type HomePiece, type Level, type Room, type Surface, type TerrainArea, type Wall } from '../model/home'
import { DEFAULT_SLOPE_ANGLE } from '../model/terrain'
import {
  createGrassRing,
  grassBladeGeometry,
  grassCuts,
  type GrassField,
  grassFieldAt,
  grassFieldKey,
  grassFloorIndex,
  grassFloors,
  grassMaskShapes,
  grassHeights,
  grassMaterial,
  grassReach,
  grassRegion,
  grassRings,
  type GrassTerrain,
  grassUniforms,
  isLawnPatch,
  isLawnTexture,
  photoGrassMesh,
} from './grassLayer'
import { captureSnapshot, restoreSnapshot, storeAssets } from './photoPersist'
import type { GrassProfile } from './quality'

const square = (x: number, y: number, size: number): Point[] => [[x, y], [x + size, y], [x + size, y + size], [x, y + size]]

const PROFILE: GrassProfile = { density: 60, radius: 300, rings: 2, segments: 3, maskSize: 256, translucency: 0 }

function home(): GrassTerrain['home'] {
  const created = createEmptyHome()
  const levels: Level[] = [
    { id: 'eg', name: 'EG', elevation: 0, floorThickness: 12, height: 250, viewable: true },
    { id: 'og', name: 'OG', elevation: 262, floorThickness: 12, height: 250, viewable: true },
  ]
  return { ...created, levels, selectedLevel: 'og' }
}

const room = (id: string, points: Point[], level: string): Room => ({ id, name: null, points, floorVisible: true, ceilingVisible: true, level }) as Room

const wall = (id: string, a: Point, b: Point, level: string): Wall => ({
  id,
  xStart: a[0],
  yStart: a[1],
  xEnd: b[0],
  yEnd: b[1],
  wallAtStart: null,
  wallAtEnd: null,
  thickness: 20,
  height: null,
  level,
})

const piece = (id: string, height: number, extra: Partial<HomePiece> = {}): HomePiece =>
  ({ id, x: 1000, y: 1000, elevation: 0, angle: 0, width: 200, depth: 100, height, visible: true, doorOrWindow: false, level: 'eg', ...extra }) as HomePiece

const area = (points: Point[], elevation: number): TerrainArea => ({ id: 'a', name: null, points, elevation, followLevel: null, edge: 'wall', slopeAngle: DEFAULT_SLOPE_ANGLE })

const texture = (catalogId: string | null): Surface => ({ color: null, texture: { catalogId, name: 'T', image: '/t.jpg', width: 30, height: 30 } })
const RASEN = texture('eTeks#grass')
const PFLASTER = texture('eTeksScopia#pavement_2')

describe('isLawnPatch', () => {
  it('erkennt die Rasen-Texturen am Katalog', () => {
    expect(isLawnTexture(RASEN)).toBe(true)
    expect(isLawnTexture(texture('Puybaret#grass2'))).toBe(true)
    expect(isLawnTexture(PFLASTER)).toBe(false)
    expect(isLawnTexture(texture(null))).toBe(false)
    expect(isLawnTexture({ color: 0xff00ff00, texture: null })).toBe(false)
  })

  it('lässt Gras auf Flächen mit Rasen wachsen und auf Flächen ohne eigene Oberfläche, wenn der Boden Rasen ist', () => {
    expect(isLawnPatch({ surface: null }, true)).toBe(true)
    expect(isLawnPatch({ surface: null }, false)).toBe(false)
    expect(isLawnPatch({ surface: RASEN }, false)).toBe(true)
    expect(isLawnPatch({ surface: PFLASTER }, true)).toBe(false)
  })

  it('zeichnet Geländeflächen mit Rasen in die Maske, auch wenn der Boden kein Rasen ist', () => {
    const h = home()
    const patch = (surface: Surface | null) => ({ surface, polygons: [[square(0, 0, 100)]] }) as unknown as GrassTerrain['patches'][number]
    const terrain: GrassTerrain = { home: h, patches: [patch(null), patch(RASEN), patch(PFLASTER)], faces: [] }
    const region = grassRegion(terrain, 256)
    const onLawn = grassMaskShapes(terrain, region, true)
    expect([onLawn.lawn.length, onLawn.bare.length]).toEqual([2, 1])
    const onColor = grassMaskShapes(terrain, region, false)
    expect([onColor.lawn.length, onColor.bare.length]).toEqual([1, 2])
    expect(grassFieldKey(terrain, true)).not.toBe(grassFieldKey(terrain, false))
  })
})

describe('grassBladeGeometry', () => {
  it('läuft von der Wurzel bei 0 zu einer einzelnen Spitze bei 1', () => {
    for (const segments of [3, 4]) {
      const geometry = grassBladeGeometry(segments)
      const position = geometry.getAttribute('position')
      expect(position.count).toBe(2 * segments + 1)
      expect(geometry.index!.count / 3).toBe(2 * (segments - 1) + 1)
      const heights = Array.from({ length: position.count }, (_, i) => position.getY(i))
      expect(Math.min(...heights)).toBe(0)
      expect(heights.filter((y) => y === 1)).toHaveLength(1)
      // The tip leans back
      expect(position.getZ(position.count - 1)).toBeLessThan(0)
    }
  })
})

describe('grassRings', () => {
  it('verdoppelt die Reichweite je Ring bei einem Viertel der Dichte', () => {
    const rings = grassRings({ ...PROFILE, rings: 3 })
    expect(rings.map((r) => r.radius)).toEqual([300, 600, 1200])
    expect(rings.map((r) => r.period)).toEqual([600, 1200, 2400])
    // A quarter of the density on four times the area: the same number of blades per ring
    expect(new Set(rings.map((r) => r.count)).size).toBe(1)
    expect(rings[0].count).toBe(Math.round(60 * 36))
    expect(grassReach({ ...PROFILE, rings: 3 })).toBe(1200)
  })

  it('erzeugt jedes Mal dieselben Halme', () => {
    const [ring] = grassRings(PROFILE)
    const material = new MeshStandardMaterial()
    const a = createGrassRing(ring, 0, 3, material)
    const b = createGrassRing(ring, 0, 3, material)
    expect(a.count).toBe(ring.count)
    expect(Array.from(a.instanceMatrix.array)).toEqual(Array.from(b.instanceMatrix.array))
    expect(Array.from(a.instanceColor!.array)).toEqual(Array.from(b.instanceColor!.array))
    // Roots inside the period, on the ground
    for (let i = 0; i < a.count; i++) {
      const [x, y, z] = [a.instanceMatrix.array[16 * i + 12], a.instanceMatrix.array[16 * i + 13], a.instanceMatrix.array[16 * i + 14]]
      expect(x).toBeGreaterThanOrEqual(0)
      expect(x).toBeLessThan(ring.period)
      expect(z).toBeLessThan(ring.period)
      expect(y).toBe(0)
    }
  })
})

describe('grassCuts', () => {
  it('nimmt Räume und Wände am Boden weg, nicht aber Balkone darüber', () => {
    const h = home()
    h.rooms = [room('eg', square(0, 0, 500), 'eg'), room('balkon', square(600, 0, 300), 'og')]
    h.walls = [wall('w', [0, 0], [500, 0], 'eg'), wall('w2', [600, 0], [900, 0], 'og')]
    const cuts = grassCuts(h)
    expect(cuts.rooms).toEqual([square(0, 0, 500)])
    expect(cuts.solids).toHaveLength(1)
  })

  it('nimmt Räume auf einer Terrasse in Höhe des Geschosses darüber weg', () => {
    const h = home()
    h.terrain = [area(square(-100, -100, 800), 262)]
    h.rooms = [room('og', square(0, 0, 500), 'og')]
    expect(grassCuts(h).rooms).toHaveLength(1)
  })

  it('nimmt flache Möbel am Boden weg, nicht aber hohe, schwebende oder Fenster', () => {
    const h = home()
    h.furniture = [piece('deck', 10), piece('baum', 500), piece('hoch', 10, { elevation: 80 }), piece('fenster', 10, { doorOrWindow: true })]
    const { rooms, solids } = grassCuts(h)
    expect(rooms).toHaveLength(0)
    expect(solids).toHaveLength(1)
    expect(solids[0]).toHaveLength(4)
  })
})

describe('grassFloors', () => {
  const lawnRoom = (id: string, points: Point[], level: string) => ({ ...room(id, points, level), floor: RASEN })

  it('lässt Gras auf Raumböden mit Rasen in der Höhe des Bodens wachsen statt sie wegzunehmen', () => {
    const h = home()
    h.terrain = [area(square(-1000, -1000, 3000), 250)]
    h.rooms = [lawnRoom('garten', square(0, 0, 200), 'og'), room('wohnen', square(300, 0, 500), 'og')]
    // Floors lie 0.5 cm above their level, the blades start 0.5 cm below the given height
    expect(grassFloors(h)).toEqual([{ points: square(0, 0, 200), height: 263 }])
    expect(grassCuts(h).rooms).toEqual([square(300, 0, 500)])
  })

  it('übergeht Rasenböden auf ausgeblendeten Geschossen und unsichtbare Böden', () => {
    const h = home()
    h.rooms = [lawnRoom('dachgarten', square(0, 0, 200), 'og'), { ...lawnRoom('unsichtbar', square(300, 0, 200), 'eg'), floorVisible: false }]
    expect(grassFloors({ ...h, selectedLevel: 'eg' })).toEqual([])
    expect(grassFloors(h)).toHaveLength(1)
  })

  it('nimmt auf Geschossen mit Rasenboden Wände und flache Möbel weg, auch hoch über dem Gelände', () => {
    const h = home()
    h.rooms = [lawnRoom('dachgarten', square(0, 0, 500), 'og')]
    h.walls = [wall('brüstung', [0, 0], [500, 0], 'og')]
    h.furniture = [piece('liege', 20, { level: 'og', x: 200, y: 200 }), piece('tisch', 75, { level: 'og', x: 300, y: 300 })]
    const { rooms, solids } = grassCuts(h)
    expect(rooms).toEqual([])
    expect(solids).toHaveLength(2)
  })

  it('ordnet jeden Texel dem Rasenboden zu, auf dem seine Mitte liegt', () => {
    const region = { minX: 0, minY: 0, sizeX: 100, sizeY: 100, mask: [10, 10] as [number, number], heights: [2, 2] as [number, number] }
    const index = grassFloorIndex(
      [
        { points: square(0, 0, 50), height: 1 },
        { points: square(40, 0, 20), height: 2 },
      ],
      region,
    )
    const at = (i: number, j: number) => index[j * 10 + i]
    expect(at(0, 0)).toBe(1)
    expect(at(4, 4)).toBe(1)
    // The later floor wins where they overlap
    expect(at(4, 1)).toBe(2)
    expect(at(5, 1)).toBe(2)
    expect(at(5, 4)).toBe(0)
    expect(at(9, 9)).toBe(0)
  })
})

describe('grassFieldKey', () => {
  it('ändert sich mit flachen Möbeln, nicht aber mit hohen', () => {
    const h = home()
    h.furniture = [piece('deck', 10), piece('baum', 500)]
    const key = (furniture: HomePiece[]) => grassFieldKey({ home: { ...h, furniture }, patches: [], faces: [] }, true)
    const before = key(h.furniture)
    expect(key([h.furniture[0], { ...h.furniture[1], x: 3000 }])).toBe(before)
    expect(key([{ ...h.furniture[0], x: 3000 }, h.furniture[1]])).not.toBe(before)
  })
})

describe('grassHeights', () => {
  it('liest die Höhe des Geländes an den Texelmitten', () => {
    const h = home()
    h.terrain = [area(square(0, 0, 1000), 120)]
    const region = grassRegion({ home: h, patches: [], faces: [] }, 256)
    const heights = grassHeights(h, region)
    const [width, height] = region.heights
    expect(heights).toHaveLength(width * height)
    expect(Math.max(...heights)).toBe(120)
    expect(Math.min(...heights)).toBe(0)
  })

  it('ist ohne Geländeflächen überall 0', () => {
    const h = home()
    h.rooms = [room('eg', square(0, 0, 500), 'eg')]
    const region = grassRegion({ home: h, patches: [], faces: [] }, 256)
    expect(grassHeights(h, region).every((v) => v === 0)).toBe(true)
  })
})

/** Region from x −1000 to 1000: no grass left of −500, full grass right of 500, terrain at 30 cm. */
function stubField(): GrassField {
  return {
    region: { minX: -1000, minY: -1000, sizeX: 2000, sizeY: 2000, mask: [2, 1], heights: [1, 1] },
    mask: { width: 2, height: 1, data: new Uint8Array([0, 255]) },
    heights: { width: 1, height: 1, data: new Float32Array([30]) },
    floors: new Uint8Array(2),
    floorHeights: [],
    outside: 1,
    top: 30,
  }
}

describe('grassFieldAt', () => {
  it('liest Maske und Höhe wie eine linear gefilterte Textur, außerhalb Gras auf Höhe 0', () => {
    const field = stubField()
    expect(grassFieldAt(field, -800, 0)).toEqual({ mask: 0, height: 30 })
    expect(grassFieldAt(field, 0, 0).mask).toBeCloseTo(0.5)
    expect(grassFieldAt(field, 800, 0).mask).toBe(1)
    expect(grassFieldAt(field, 5000, 0)).toEqual({ mask: 1, height: 0 })
    // Ground without lawn: no grass outside the region
    expect(grassFieldAt({ ...field, outside: 0 }, 5000, 0)).toEqual({ mask: 0, height: 0 })
  })

  it('stellt die Halme auf einem Rasenboden auf dessen Höhe, ohne Übergang am Rand', () => {
    const field = { ...stubField(), floors: new Uint8Array([0, 1]), floorHeights: [263] }
    expect(grassFieldAt(field, 1, 0).height).toBe(263)
    expect(grassFieldAt(field, 999, 0).height).toBe(263)
    expect(grassFieldAt(field, -1, 0).height).toBe(30)
  })
})

describe('photoGrassMesh', () => {
  const input = () => {
    const uniforms = grassUniforms()
    const rings = grassRings(PROFILE).map((ring, k) => ({ ring, mesh: createGrassRing(ring, k, PROFILE.segments, grassMaterial(uniforms, ring)) }))
    return { rings, field: stubField(), inner: PROFILE.radius, time: 3, color: new Color(0.2, 0.4, 0.1) }
  }

  it('baut die Halme vor der Kamera auf dem Gelände, nur wo die Maske Gras zeigt', () => {
    const camera = { position: new Vector3(0, 170, 0), direction: new Vector3(-1, -0.3, 0), fov: 60 }
    const mesh = photoGrassMesh(input(), camera)!
    expect(mesh).not.toBeNull()
    const position = mesh.geometry.getAttribute('position')
    const xs = Array.from({ length: position.count }, (_, i) => position.getX(i))
    const ys = Array.from({ length: position.count }, (_, i) => position.getY(i))
    // Masked out left of −500; a blade reaches at most a few cm beyond its root
    expect(Math.min(...xs)).toBeGreaterThan(-540)
    // In front of the camera (looking towards −x), apart from blades right at it
    expect(Math.max(...xs)).toBeLessThan(60)
    // Roots on the terrain (30 cm, the ground lies 0.5 cm lower); the root edges of tilted blades dip in a little
    expect(Math.abs(Math.min(...ys) - 29.5)).toBeLessThan(1)
    expect(mesh.geometry.getAttribute('color').count).toBe(position.count)
    expect((mesh.material as MeshStandardMaterial).vertexColors).toBe(true)
  })

  it('übersteht das Speichern eines wartenden Fotos', async () => {
    const camera = { position: new Vector3(0, 170, 0), direction: new Vector3(-1, -0.3, 0), fov: 60 }
    const grass = photoGrassMesh(input(), camera)!
    const scene = new Scene()
    scene.add(grass)
    const snapshot = {
      scene,
      sunDirection: new Vector3(0, 1, 0),
      environmentIntensity: 1,
      camera: { position: camera.position, quaternion: new Quaternion(), fov: 60, near: 1, far: 1000 },
      exposure: 1,
      indoor: null,
      dispose: () => {},
    }
    const blobs = new Map<string, Blob>()
    const captured = captureSnapshot(snapshot)
    await storeAssets(captured, {
      keys: () => Promise.resolve([...blobs.keys()]),
      putAll: (assets) => Promise.resolve(assets.forEach(([hash, blob]) => blobs.set(hash, blob))),
    })
    const restored = await restoreSnapshot(structuredClone(captured.manifest), (hash) => Promise.resolve(blobs.get(hash)))
    const mesh = restored.scene.children.find((child) => child instanceof Mesh) as Mesh
    expect(Array.from(mesh.geometry.getAttribute('color').array)).toEqual(Array.from(grass.geometry.getAttribute('color').array))
    expect(mesh.geometry.index!.count).toBe(grass.geometry.index!.count)
    expect((mesh.material as MeshStandardMaterial).vertexColors).toBe(true)
  })

  it('liefert nichts, wenn die Kamera in den Himmel schaut', () => {
    const camera = { position: new Vector3(0, 170, 0), direction: new Vector3(0, 1, 0), fov: 40 }
    expect(photoGrassMesh(input(), camera)).toBeNull()
  })
})
