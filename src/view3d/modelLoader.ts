import {
  Box3,
  BufferAttribute,
  BufferGeometry,
  DoubleSide,
  Group,
  InstancedMesh,
  LoadingManager,
  type Material,
  Matrix4,
  Mesh,
  MeshLambertMaterial,
  MeshPhongMaterial,
  MeshPhysicalMaterial,
  MeshStandardMaterial,
  ShapeUtils,
  SkinnedMesh,
  TextureLoader,
  Vector2,
  Vector3,
  type Object3D,
} from 'three'
import { ColladaLoader } from 'three/examples/jsm/loaders/ColladaLoader.js'
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js'
import { KMZLoader } from 'three/examples/jsm/loaders/KMZLoader.js'
import { MTLLoader } from 'three/examples/jsm/loaders/MTLLoader.js'
import { OBJLoader } from 'three/examples/jsm/loaders/OBJLoader.js'
import { TDSLoader } from 'three/examples/jsm/loaders/TDSLoader.js'
import { mergeGeometries } from 'three/examples/jsm/utils/BufferGeometryUtils.js'
import { CONTENT_PREFIX, contentKey, isContentRef } from '../model/contents'
import { contentUrl, contentUrlsWithPrefix } from '../storage/contents'
import { type MtlInfo, toPbr } from './materials'
import { patchIndoorLight } from './indoorLight'

type MaterialCreator = ReturnType<MTLLoader['parse']>

let defaultMaterials: Promise<MaterialCreator> | null = null
const models = new Map<string, Promise<Group>>()

/** Standard-Materialien der Katalogmodelle (z. B. „white“), siehe scripts/build-catalog.mjs. */
function loadDefaultMaterials(): Promise<MaterialCreator> {
  defaultMaterials ??= fetch('/catalog/default-materials.mtl')
    .then((r) => r.text())
    .then((text) => {
      const creator = new MTLLoader().parse(text, '')
      creator.preload()
      return creator
    })
  return defaultMaterials
}

export type ModelFormat = 'obj' | 'gltf' | 'glb' | 'dae' | '3ds' | 'kmz'

/**
 * Format eines Modells nach Dateiendung, sonst nach den ersten Bytes (importierte einteilige
 * Modelle haben Schlüssel ohne Dateinamen). Sweet Home 3D kennt OBJ, DAE, 3DS und KMZ.
 */
export function modelFormat(ref: string, bytes: Uint8Array): ModelFormat {
  const extension = /\.([a-z0-9]+)$/i.exec(ref)?.[1]?.toLowerCase()
  if (extension === 'gltf' || extension === 'glb' || extension === 'dae' || extension === '3ds' || extension === 'kmz') return extension
  if (extension === 'obj') return 'obj'
  const head = new TextDecoder().decode(bytes.subarray(0, 256))
  if (head.startsWith('glTF')) return 'glb'
  if (bytes[0] === 0x4d && bytes[1] === 0x4d) return '3ds'
  if (bytes[0] === 0x50 && bytes[1] === 0x4b) return 'kmz'
  if (/<COLLADA/i.test(head)) return 'dae'
  if (/^\s*\{/.test(head) && head.includes('"asset"')) return 'gltf'
  return 'obj'
}

/**
 * Lädt ein Modell samt Materialien einmal pro Fenster und liefert es ungeändert, mit
 * physikalisch basierten Materialien (siehe toPbr). {@code ref} ist eine Katalog-URL oder ein
 * Verweis auf importierten Inhalt; dessen Schlüssel sind eindeutig, daher taugt der Verweis auch
 * als Cache-Schlüssel.
 */
function loadModel(ref: string): Promise<Group> {
  let model = models.get(ref)
  if (!model) {
    model = (async () => {
      const resolve = await resolverFor(ref)
      const base = ref.substring(0, ref.lastIndexOf('/') + 1)
      // Texturen und MTL-Dateien relativ zum Modell, bei importierten Modellen aus den Inhalten
      const manager = new LoadingManager()
      manager.setURLModifier(resolve)
      const response = await fetch(resolve(ref))
      if (!response.ok) throw new Error(`${ref}: HTTP ${response.status}`)
      const bytes = new Uint8Array(await response.arrayBuffer())
      const format = modelFormat(ref, bytes)
      const object = await parseModel(format, bytes, base, manager)
      const converted = new Map<Material, Material>()
      const panes = new Map<Material, Material>()
      object.traverse((child) => {
        if (!(child instanceof Mesh)) return
        const info = (child.userData.mtl ?? {}) as Record<string, MtlInfo>
        const pane = isWindowPane(child)
        const convert = (m: Material) => {
          const cache = pane ? panes : converted
          let result = cache.get(m)
          if (!result) {
            result = patchIndoorLight(toPbr(pane ? windowPane(m) : m, info[m.name], (path) => new TextureLoader(manager).load(base + path)))
            result.side = DoubleSide
            cache.set(m, result)
          }
          return result
        }
        if (!child.material) child.material = patchIndoorLight(new MeshStandardMaterial({ color: 0xcccccc, side: DoubleSide }))
        else child.material = Array.isArray(child.material) ? child.material.map(convert) : convert(child.material)
        delete child.userData.mtl
        child.castShadow = castsShadow(child.material)
        child.receiveShadow = true
      })
      return mergeByMaterial(object)
    })()
    // Fehlgeschlagene Ladevorgänge nicht merken, damit z. B. ein später importierter Katalog greift
    model.catch(() => models.delete(ref))
    models.set(ref, model)
  }
  return model
}

/** Deckkraft von Fensterscheiben, deren Material deckend ist (wie „glasstransparent“ in Sweet Home 3D). */
const WINDOW_PANE_OPACITY = 0.25

/**
 * Teil einer Fensterscheibe nach der Namenskonvention von Sweet Home 3D (z. B.
 * „sweethome3d_window_pane_on_hinge_1“). In Collada- und 3DS-Modellen kann der Name auch an einem
 * übergeordneten Knoten stehen.
 */
function isWindowPane(mesh: Object3D): boolean {
  for (let node: Object3D | null = mesh; node; node = node.parent) {
    if (node.name.startsWith('sweethome3d_window_pane')) return true
  }
  return false
}

/**
 * Durchsichtige Kopie eines Scheibenmaterials. Die Katalogmodelle verwenden dafür deckende
 * Materialien (z. B. „flltgrey“); toPbr macht aus dem Ergebnis Glas.
 */
function windowPane(material: Material): Material {
  const pane = material.clone()
  pane.transparent = true
  pane.opacity = Math.min(material.opacity, WINDOW_PANE_OPACITY)
  // glTF-Materialien übernimmt toPbr unverändert
  if (!(material instanceof MeshPhongMaterial || material instanceof MeshLambertMaterial)) {
    pane.depthWrite = false
    if (pane instanceof MeshPhysicalMaterial) pane.userData.glass = true
  }
  return pane
}

/** Glas wirft keinen Schatten, sonst fiele keine Sonne durch die Fenster (die Schattenkarte kennt keine Transparenz). */
function castsShadow(material: Material | Material[]): boolean {
  return (Array.isArray(material) ? material : [material]).some((m) => !m.transparent || m.opacity >= 0.9)
}

/**
 * Fasst alle Teile eines Modells mit gleichem Material zu einem Mesh zusammen. Katalogmodelle
 * bestehen oft aus Dutzenden kleiner Teile, und jedes kostet je Bild einen Zeichenaufruf (mit
 * Schatten zwei). Bei größeren Projekten lastet das schwächere Grafikkarten so aus, dass beim
 * Bewegen der 3D-Ansicht die ganze Seite flackert.
 */
function mergeByMaterial(object: Group): Group {
  object.updateMatrixWorld(true)
  const toModel = object.matrixWorld.clone().invert()
  const parts = new Map<string, { material: Material; geometries: BufferGeometry[]; sources: Mesh[] }>()
  object.traverse((child) => {
    // Animierte Modelle unverändert lassen
    if (!(child instanceof Mesh) || child instanceof SkinnedMesh || child instanceof InstancedMesh) return
    if (Object.keys(child.geometry.morphAttributes).length > 0) return
    const matrix = toModel.clone().multiply(child.matrixWorld)
    const materials: Material[] = Array.isArray(child.material) ? child.material : [child.material]
    const geometry = flatGeometry(child.geometry)
    const groups = Array.isArray(child.material) && geometry.groups.length > 0 ? geometry.groups : [{ start: 0, count: Infinity, materialIndex: 0 }]
    for (const group of groups) {
      const material = materials[group.materialIndex ?? 0]
      if (!material) continue
      const part = sliceGeometry(geometry, group.start, group.count)
      if (!part) continue
      part.applyMatrix4(matrix)
      // Gespiegelte Teile zeichnet three.js sonst mit umgekehrter Vorderseite (falsch beleuchtet)
      if (matrix.determinant() < 0) reverseWinding(part)
      // Nur Teile mit gleichen Attributen lassen sich zusammenfügen
      const attributes = Object.entries(part.attributes)
        .map(([name, a]) => `${name}:${a.itemSize}:${a.normalized}:${a.array.constructor.name}`)
        .sort()
      const key = `${material.uuid}|${attributes.join(',')}`
      let entry = parts.get(key)
      if (!entry) parts.set(key, (entry = { material, geometries: [], sources: [] }))
      entry.geometries.push(part)
      if (!entry.sources.includes(child)) entry.sources.push(child)
    }
  })
  const merged: Mesh[] = []
  for (const { material, geometries } of parts.values()) {
    const geometry = geometries.length === 1 ? geometries[0] : mergeGeometries(geometries)
    // Lässt sich etwas nicht zusammenfügen, bleibt das Modell, wie es ist
    if (!geometry) return object
    const mesh = new Mesh(geometry, material)
    mesh.castShadow = castsShadow(material)
    mesh.receiveShadow = true
    merged.push(mesh)
  }
  for (const { sources } of parts.values()) for (const source of sources) source.removeFromParent()
  if (merged.length > 0) object.add(...merged)
  return object
}

/** Geometrie ohne Index und ohne verschachtelte Attribute, damit sich Teile beliebig zusammenfügen lassen. */
function flatGeometry(source: BufferGeometry): BufferGeometry {
  const geometry = new BufferGeometry()
  const index = source.index
  const count = index ? index.count : (source.getAttribute('position')?.count ?? 0)
  for (const [name, attribute] of Object.entries(source.attributes)) {
    const size = attribute.itemSize
    const ArrayType = attribute.array.constructor as new (length: number) => typeof attribute.array
    const array = new ArrayType(count * size)
    for (let i = 0; i < count; i++) {
      const from = index ? index.getX(i) : i
      for (let c = 0; c < size; c++) array[i * size + c] = attribute.getComponent(from, c)
    }
    geometry.setAttribute(name, new BufferAttribute(array, size, attribute.normalized))
  }
  for (const group of source.groups) geometry.addGroup(group.start, group.count, group.materialIndex)
  return geometry
}

/** Ausschnitt [start, start + count) einer Geometrie ohne Index. */
function sliceGeometry(geometry: BufferGeometry, start: number, count: number): BufferGeometry | null {
  const total = geometry.getAttribute('position')?.count ?? 0
  const end = Math.min(total, start + count)
  if (end <= start) return null
  if (start === 0 && end === total) return geometry.clone()
  const part = new BufferGeometry()
  for (const [name, attribute] of Object.entries(geometry.attributes)) {
    const size = attribute.itemSize
    part.setAttribute(name, new BufferAttribute(attribute.array.slice(start * size, end * size), size, attribute.normalized))
  }
  return part
}

/** Vertauscht in jedem Dreieck die letzten beiden Ecken. */
function reverseWinding(geometry: BufferGeometry) {
  for (const attribute of Object.values(geometry.attributes)) {
    const { array, itemSize } = attribute
    for (let t = 0; t + 2 < attribute.count; t += 3) {
      for (let c = 0; c < itemSize; c++) {
        const a = (t + 1) * itemSize + c
        const b = (t + 2) * itemSize + c
        ;[array[a], array[b]] = [array[b], array[a]]
      }
    }
  }
}

async function parseModel(format: ModelFormat, bytes: Uint8Array, base: string, manager: LoadingManager): Promise<Group> {
  const buffer = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer
  switch (format) {
    case 'gltf':
    case 'glb': {
      const gltf = await new GLTFLoader(manager).parseAsync(buffer, base)
      const group = new Group()
      group.add(gltf.scene)
      return group
    }
    case 'dae': {
      const collada = new ColladaLoader(manager).parse(new TextDecoder().decode(bytes), base)
      if (!collada) throw new Error('Ungültige Collada-Datei')
      const group = new Group()
      group.add(collada.scene)
      return group
    }
    case 'kmz': {
      const group = new Group()
      group.add(new KMZLoader(manager).parse(buffer).scene)
      return group
    }
    case '3ds':
      return new TDSLoader(manager).setResourcePath(base).parse(buffer, base)
    case 'obj':
      return parseObj(new TextDecoder().decode(bytes), base, manager)
  }
}

/** OBJ mit eigener MTL-Datei (mtllib), sonst mit den Standard-Materialien von Sweet Home 3D. */
async function parseObj(text: string, base: string, manager: LoadingManager): Promise<Group> {
  const defaults = await loadDefaultMaterials()
  const library = /^mtllib\s+(.+)$/m.exec(text)?.[1]?.trim()
  let own: MaterialCreator | null = null
  if (library) {
    const loader = new MTLLoader(manager).setPath(base).setResourcePath(base)
    own = await loader.loadAsync(library).catch(() => null)
    own?.preload()
  }
  const materials = {
    create: (name: string) => own?.materials[name] ?? own?.create(name) ?? defaults.create(name),
    preload: () => {},
  } as unknown as MaterialCreator
  const object = new OBJLoader().setMaterials(materials).parse(triangulateConcaveFaces(text))
  // PBR-Erweiterungen der MTL-Datei für toPbr merken
  const info = (own?.materialsInfo ?? {}) as Record<string, MtlInfo>
  object.traverse((child) => {
    if (child instanceof Mesh) child.userData.mtl = info
  })
  return object
}

/**
 * Zerlegt nicht konvexe Flächen einer OBJ-Datei in Dreiecke. Der OBJLoader zerlegt Vielecke als
 * Fächer von der ersten Ecke aus; bei einem U (z. B. Vorderseite eines Türrahmens) füllt das die
 * Öffnung. Konvexe Flächen bleiben, wie sie sind.
 */
export function triangulateConcaveFaces(text: string): string {
  const lines = text.split('\n')
  const vertices: Vector3[] = []
  let changed = false
  for (let n = 0; n < lines.length; n++) {
    const line = lines[n]
    if (line.startsWith('v ')) {
      const [x, y, z] = line.trim().split(/\s+/).slice(1, 4).map(Number)
      vertices.push(new Vector3(x, y, z))
      continue
    }
    if (!line.startsWith('f ')) continue
    const corners = line.trim().split(/\s+/).slice(1)
    if (corners.length < 4) continue
    const points = corners.map((corner) => {
      const index = Number.parseInt(corner, 10)
      return vertices[index < 0 ? vertices.length + index : index - 1]
    })
    if (points.some((p) => !p)) continue
    // Ebene der Fläche (Newell-Normale); projiziert wird auf die beiden übrigen Achsen
    const normal = new Vector3()
    points.forEach((p, i) => {
      const q = points[(i + 1) % points.length]
      normal.x += (p.y - q.y) * (p.z + q.z)
      normal.y += (p.z - q.z) * (p.x + q.x)
      normal.z += (p.x - q.x) * (p.y + q.y)
    })
    const axis = Math.abs(normal.x) > Math.abs(normal.y) ? (Math.abs(normal.x) > Math.abs(normal.z) ? 'x' : 'z') : Math.abs(normal.y) > Math.abs(normal.z) ? 'y' : 'z'
    const contour = points.map((p) => (axis === 'x' ? new Vector2(p.y, p.z) : axis === 'y' ? new Vector2(p.z, p.x) : new Vector2(p.x, p.y)))
    let sign = 0
    let convex = true
    for (let i = 0; i < contour.length && convex; i++) {
      const a = contour[i]
      const b = contour[(i + 1) % contour.length]
      const c = contour[(i + 2) % contour.length]
      const cross = (b.x - a.x) * (c.y - b.y) - (b.y - a.y) * (c.x - b.x)
      if (Math.abs(cross) < 1e-12) continue
      if (sign === 0) sign = Math.sign(cross)
      else if (Math.sign(cross) !== sign) convex = false
    }
    if (convex) continue
    const triangles = ShapeUtils.triangulateShape(contour, [])
    if (triangles.length === 0) continue
    // Umlaufsinn der Fläche beibehalten (bestimmt die Normale)
    const orientation = Math.sign(ShapeUtils.area(contour))
    lines[n] = triangles
      .map(([a, b, c]) => (Math.sign(ShapeUtils.area([contour[a], contour[b], contour[c]])) === orientation ? [a, b, c] : [a, c, b]))
      .map((triangle) => `f ${triangle.map((i) => corners[i]).join(' ')}`)
      .join('\n')
    changed = true
  }
  return changed ? lines.join('\n') : text
}

/**
 * Bildet Verweise auf importierte Inhalte auf Object-URLs ab. Bei mehrteiligen Modellen werden
 * alle Dateien vorab aufgelöst, da der LoadingManager die URLs synchron umschreibt.
 */
async function resolverFor(ref: string): Promise<(url: string) => string> {
  if (!isContentRef(ref)) return (url) => url
  const key = contentKey(ref)
  const slash = key.indexOf('/')
  const urls = new Map<string, string>()
  if (slash < 0) {
    const url = await contentUrl(key)
    if (url) urls.set(ref, url)
  } else {
    for (const [k, url] of await contentUrlsWithPrefix(key.slice(0, slash + 1))) urls.set(CONTENT_PREFIX + k, url)
  }
  if (!urls.has(ref)) throw new Error(`Inhalt ${ref} fehlt`)
  return (url) => urls.get(url) ?? url
}

/**
 * Größe eines Modells in seinen eigenen Einheiten; glTF ist immer in Metern, andere Formate meist
 * in cm (siehe catalog/libraries.ts).
 */
export async function measureModel(ref: string): Promise<{ width: number; height: number; depth: number; meters: boolean }> {
  const size = new Box3().setFromObject(await loadModel(ref)).getSize(new Vector3())
  return { width: size.x, height: size.y, depth: size.z, meters: /\.(gltf|glb)$/i.test(ref) }
}

/** Clone of the model with the model rotation applied, wrapped in a group that can be scaled. */
async function rotatedModel(ref: string, modelRotation: number[][] | null): Promise<Group> {
  const rotated = new Group()
  const clone = (await loadModel(ref)).clone(true)
  if (modelRotation) {
    const [[a, b, c], [d, e, f], [g, h, i]] = modelRotation
    clone.applyMatrix4(new Matrix4().set(a, b, c, 0, d, e, f, 0, g, h, i, 0, 0, 0, 0, 1))
  }
  rotated.add(clone)
  return rotated
}

/** Width / height of the model as it stands in a piece; {@code null} for a model without height. */
export async function modelAspect(ref: string, modelRotation: number[][] | null): Promise<number | null> {
  const extent = new Box3().setFromObject(await rotatedModel(ref, modelRotation)).getSize(new Vector3())
  return extent.y > 0 ? extent.x / extent.y : null
}

/**
 * Modell für ein Möbel wie in Sweet Home 3D (ModelManager): Modellrotation anwenden, dann so
 * skalieren, dass es genau width × height × depth einnimmt, unten mittig am Ursprung.
 * With {@code repeat} > 1 that many copies share the width side by side instead of one stretched model.
 */
export async function loadNormalizedModel(
  ref: string,
  modelRotation: number[][] | null,
  size: { width: number; height: number; depth: number },
  repeat = 1,
): Promise<Object3D> {
  const rotated = await rotatedModel(ref, modelRotation)
  const box = new Box3().setFromObject(rotated)
  const extent = box.getSize(new Vector3())
  const center = box.getCenter(new Vector3())
  const element = size.width / repeat
  const scale = new Vector3(element / (extent.x || 1), size.height / (extent.y || 1), size.depth / (extent.z || 1))
  const normalized = new Group()
  rotated.scale.copy(scale)
  rotated.position.set(-center.x * scale.x, -box.min.y * scale.y, -center.z * scale.z)
  // Plain clones rather than InstancedMesh: the photo snapshot copies meshes without their instances
  for (let i = 0; i < repeat; i++) {
    const copy = i === repeat - 1 ? rotated : rotated.clone(true)
    copy.position.x += (i - (repeat - 1) / 2) * element
    normalized.add(copy)
  }
  return normalized
}
