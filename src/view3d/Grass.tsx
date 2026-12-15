import { useFrame } from '@react-three/fiber'
import { useEffect, useMemo } from 'react'
import type { MultiPolygon } from 'polygon-clipping'
import type { Color } from 'three'
import type { Point } from '../model/geometry'
import { type GrassField, grassFieldKey, grassFloorIndex, GrassLayer, grassHeights, grassMaskShapes, grassRegion, type GrassTerrain } from './grassLayer'
import type { GrassProfile } from './quality'

/**
 * Where grass grows: the mask drawn with the browser's 2D canvas (lawn white, everything else
 * black), the terrain heights and the lawn floors of rooms.
 */
function bakeGrassField(terrain: GrassTerrain, maskSize: number, groundLawn: boolean): GrassField {
  const region = grassRegion(terrain, maskSize)
  const [width, height] = region.mask
  const canvas = new OffscreenCanvas(width, height)
  const context = canvas.getContext('2d', { willReadFrequently: true })!
  context.fillStyle = '#000'
  context.fillRect(0, 0, width, height)
  // Canvas pixel (i, j) covers the plan from (minX, minY) in steps of one texel
  context.setTransform(width / region.sizeX, 0, 0, height / region.sizeY, (-region.minX * width) / region.sizeX, (-region.minY * height) / region.sizeY)
  const shapes = grassMaskShapes(terrain, region, groundLawn)
  const fill = (rings: Point[][], color: string) => {
    if (rings.length === 0) return
    const path = new Path2D()
    for (const ring of rings) {
      ring.forEach(([x, y], i) => (i === 0 ? path.moveTo(x, y) : path.lineTo(x, y)))
      path.closePath()
    }
    context.fillStyle = color
    context.fill(path, 'evenodd')
  }
  const ringsOf = (polygons: MultiPolygon) => polygons.flatMap((polygon) => polygon as Point[][])
  for (const polygons of shapes.lawn) fill(ringsOf(polygons), '#fff')
  for (const polygons of shapes.bare) fill(ringsOf(polygons), '#000')
  // One by one, as outlines of rooms and walls overlap
  for (const cut of shapes.cuts.rooms) fill([cut], '#000')
  for (const floor of shapes.floors) fill([floor.points], '#fff')
  for (const cut of shapes.cuts.solids) fill([cut], '#000')
  if (shapes.edges.length > 0) {
    const path = new Path2D()
    for (const [a, b] of shapes.edges) {
      path.moveTo(a[0], a[1])
      path.lineTo(b[0], b[1])
    }
    context.strokeStyle = '#000'
    context.lineWidth = shapes.edgeWidth
    context.lineCap = 'round'
    context.stroke(path)
  }
  const pixels = context.getImageData(0, 0, width, height).data
  const mask = new Uint8Array(width * height)
  for (let i = 0; i < mask.length; i++) mask[i] = pixels[4 * i]
  const heights = grassHeights(terrain.home, region)
  const floorHeights = shapes.floors.map((f) => f.height)
  return {
    region,
    mask: { width, height, data: mask },
    outside: groundLawn ? 1 : 0,
    heights: { width: region.heights[0], height: region.heights[1], data: heights },
    floors: grassFloorIndex(shapes.floors, region),
    floorHeights,
    top: heights.reduce((top, h) => Math.max(top, h), Math.max(0, ...floorHeights)),
  }
}

interface GrassProps {
  terrain: GrassTerrain
  profile: GrassProfile
  color: Color
  /** The ground is a lawn (default lawn or lawn texture); otherwise grass only grows on terrain areas with the lawn texture. */
  groundLawn: boolean
}

/**
 * 3D grass on the lawn around the camera, see grassLayer.ts. Receives shadows but casts none: the
 * shadow map is only redrawn when the scene changes, not with the wind.
 */
export function Grass({ terrain, profile, color, groundLawn }: GrassProps) {
  const layer = useMemo(() => new GrassLayer(profile), [profile])
  useEffect(() => () => layer.dispose(), [layer])
  const key = useMemo(() => grassFieldKey(terrain, groundLawn), [terrain, groundLawn])
  // eslint-disable-next-line react-hooks/exhaustive-deps -- only what the key covers counts
  const field = useMemo(() => bakeGrassField(terrain, profile.maskSize, groundLawn), [key, profile.maskSize])
  useEffect(() => layer.setField(field), [layer, field])
  useEffect(() => layer.setColor(color), [layer, color])
  useFrame(({ camera, clock }) => layer.update(camera, clock.elapsedTime))
  return <primitive object={layer.group} />
}
