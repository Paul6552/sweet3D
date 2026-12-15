import Box from '@mui/material/Box'
import Button from '@mui/material/Button'
import Dialog from '@mui/material/Dialog'
import DialogActions from '@mui/material/DialogActions'
import DialogContent from '@mui/material/DialogContent'
import DialogTitle from '@mui/material/DialogTitle'
import Divider from '@mui/material/Divider'
import Typography from '@mui/material/Typography'
import { useEffect, useMemo, useState } from 'react'
import { useTranslation } from 'react-i18next'
import type { HomeCommand } from '../model/commands'
import { dimensionLength } from '../model/geometry'
import type { DimensionLine, HomePiece, Room, TerrainArea, Wall } from '../model/home'
import { defaultRampAngle, isRamp } from '../model/terrain'
import { useRoofFields } from './RoofFields'
import { canRepeatModel, naturalElementWidth } from '../model/furniture'
import { modelAspect } from '../view3d/modelLoader'
import { executeCommand, useEditorStore } from '../store/editorStore'
import { collectChanges, DEFAULT_SURFACE, degrees, useCheckField, useNumberField, useSelectField, useSurfaceField, useTextField, show, wide } from './fields'
import { Grid } from './layout'
import { useLabelFields } from './labelFields'

function usePieceFields(pieces: HomePiece[]) {
  const { t } = useTranslation()
  const positive = { min: 0, exclusiveMin: true }
  const main = [
    useNumberField(pieces, 'X', (p) => p.x, (c, v) => (c.x = v!)),
    useNumberField(pieces, 'Y', (p) => p.y, (c, v) => (c.y = v!)),
    useNumberField(pieces, t('dialogs.elevation'), (p) => p.elevation, (c, v) => (c.elevation = v!), { min: 0 }),
    useNumberField(pieces, t('dialogs.angle'), (p) => p.angle, (c, v) => (c.angle = v!), degrees),
    useNumberField(pieces, t('furniture.width'), (p) => p.width, (c, v) => (c.width = v!), positive),
    useNumberField(pieces, t('furniture.depth'), (p) => p.depth, (c, v) => (c.depth = v!), positive),
    useNumberField(pieces, t('furniture.height'), (p) => p.height, (c, v) => (c.height = v!), positive),
    useCheckField(pieces, t('furniture.visible'), (p) => p.visible, (c, v) => (c.visible = v)),
  ]
  // Models are cached by the 3D view, so the proportions are known long before the dialog is applied
  const [aspects, setAspects] = useState<Record<string, number | null>>({})
  useEffect(() => {
    let cancelled = false
    void Promise.all(pieces.map(async (p) => [p.id, p.model ? await modelAspect(p.model, p.modelRotation).catch(() => null) : null] as const)).then(
      (entries) => !cancelled && setAspects(Object.fromEntries(entries)),
    )
    return () => {
      cancelled = true
    }
  }, [pieces])
  // The element width comes from the model, as the piece may be stretched already; c.height is a change from this dialog
  const repeat = useCheckField(pieces, t('furniture.repeatModel'), (p) => !!p.modelRepeatWidth, (c, v, p) => {
    c.modelRepeatWidth = v ? (p.modelRepeatWidth ?? naturalElementWidth(c.height ?? p.height, aspects[p.id], p.width)) : null
  })
  const name = useTextField(pieces, t('furniture.name'), (p) => p.name, (c, v) => (c.name = v), { required: true })
  const surface = useSurfaceField(
    pieces,
    t('dialogs.surface.piece'),
    (p) => ({ color: p.color, texture: p.texture ?? null }),
    (c, s) => {
      c.color = s.color
      c.texture = s.texture
    },
  )
  const node = (
    <Grid>
      <Box sx={{ gridColumn: '1 / -1' }}>{name.node}</Box>
      {show(main)}
      {pieces.every(canRepeatModel) && <Box sx={{ gridColumn: '1 / -1' }}>{repeat.node}</Box>}
      <Box sx={{ gridColumn: '1 / -1' }}>{surface.node}</Box>
    </Grid>
  )
  return { fields: [name, ...main, repeat, surface], node }
}

function useWallFields(walls: Wall[]) {
  const { t } = useTranslation()
  const wallHeight = useEditorStore((s) => s.home!.wallHeight)
  const main = [
    useNumberField(walls, t('dialogs.thickness'), (w) => w.thickness, (c, v) => (c.thickness = v!), { min: 0, exclusiveMin: true }),
    useNumberField(walls, t('furniture.height'), (w) => w.height, (c, v) => (c.height = v), {
      nullable: true,
      min: 0,
      exclusiveMin: true,
      placeholder: String(wallHeight),
    }),
  ]
  const toRoof = useCheckField(walls, t('roof.toRoof'), (w) => w.toRoof ?? false, (c, v) => (c.toRoof = v))
  const sides = [
    useSurfaceField(walls, t('dialogs.surface.leftSide'), (w) => w.leftSide ?? DEFAULT_SURFACE, (c, s) => (c.leftSide = s)),
    useSurfaceField(walls, t('dialogs.surface.rightSide'), (w) => w.rightSide ?? DEFAULT_SURFACE, (c, s) => (c.rightSide = s)),
  ]
  const node = (
    <Grid>
      {show(main)}
      {toRoof.node}
      {wide(sides)}
    </Grid>
  )
  return { fields: [...main, toRoof, ...sides], node }
}

function useRoomFields(rooms: Room[]) {
  const { t } = useTranslation()
  const name = useTextField(rooms, t('furniture.name'), (r) => r.name, (c, v) => (c.name = v.trim() || null))
  const checks = [
    useCheckField(rooms, t('dialogs.floorVisible'), (r) => r.floorVisible, (c, v) => (c.floorVisible = v)),
    useCheckField(rooms, t('dialogs.ceilingVisible'), (r) => r.ceilingVisible, (c, v) => (c.ceilingVisible = v)),
  ]
  const surfaces = [
    useSurfaceField(rooms, t('dialogs.surface.floor'), (r) => r.floor ?? DEFAULT_SURFACE, (c, s) => (c.floor = s)),
    useSurfaceField(rooms, t('dialogs.surface.ceiling'), (r) => r.ceiling ?? DEFAULT_SURFACE, (c, s) => (c.ceiling = s)),
  ]
  const node = (
    <Grid>
      <Box sx={{ gridColumn: '1 / -1' }}>{name.node}</Box>
      {show(checks)}
      {wide(surfaces)}
    </Grid>
  )
  return { fields: [name, ...checks, ...surfaces], node }
}

function useDimensionFields(lines: DimensionLine[]) {
  const { t } = useTranslation()
  const fields = [
    useNumberField(lines, t('dialogs.length'), dimensionLength, (c, length, line) => {
      // Wie in Sweet Home 3D bleibt der Anfang, das Ende rückt auf der Linie
      const scale = length! / (dimensionLength(line) || 1)
      c.xEnd = line.xStart + (line.xEnd - line.xStart) * scale
      c.yEnd = line.yStart + (line.yEnd - line.yStart) * scale
    }, { min: 0, exclusiveMin: true }),
    useNumberField(lines, t('dialogs.offset'), (d) => d.offset, (c, v) => (c.offset = v!)),
  ]
  return { fields, node: <Grid>{show(fields)}</Grid> }
}

/** No level: the area keeps its own height. */
const NO_LEVEL = ''

function useTerrainFields(areas: TerrainArea[]) {
  const { t } = useTranslation()
  const allLevels = useEditorStore((s) => s.home!.levels)
  const levels = useMemo(() => allLevels.filter((l) => !l.roof), [allLevels])
  const name = useTextField(areas, t('furniture.name'), (a) => a.name, (c, v) => (c.name = v.trim() || null))
  const shape = useSelectField(
    areas,
    t('terrain.shape'),
    [
      { value: 'flat' as const, label: t('terrain.shapes.flat') },
      { value: 'ramp' as const, label: t('terrain.shapes.ramp') },
      { value: 'drape' as const, label: t('terrain.shapes.drape') },
    ],
    (a) => (a.drape ? 'drape' : isRamp(a) ? 'ramp' : 'flat'),
    (c, v, area) => {
      c.drape = v === 'drape'
      c.rampAngle = v === 'ramp' ? (area.rampAngle ?? defaultRampAngle(area.points)) : null
      if (v === 'drape') c.followLevel = null
    },
  )
  const ramp = shape.value === 'ramp'
  const drape = shape.value === 'drape'
  // Applied in this order: a typed height stops following a level, a chosen level sets the height
  const elevation = useNumberField(areas, t(ramp ? 'terrain.elevationTop' : 'terrain.elevation'), (a) => a.elevation, (c, v) => {
    c.elevation = v!
    c.followLevel = null
  })
  const follow = useSelectField(
    areas,
    t('terrain.followLevel'),
    [{ value: NO_LEVEL, label: t('terrain.noLevel') }, ...levels.map((l) => ({ value: l.id, label: `${l.name} (${Math.round(l.elevation)} cm)` }))],
    (a) => a.followLevel ?? NO_LEVEL,
    (c, v) => {
      c.followLevel = v === NO_LEVEL ? null : v
      const level = levels.find((l) => l.id === v)
      if (level) c.elevation = level.elevation
    },
  )
  const rampLow = useNumberField(areas, t('terrain.rampLow'), (a) => a.rampLow ?? 0, (c, v) => (c.rampLow = v!))
  const edge = useSelectField(
    areas,
    t('terrain.edge'),
    [
      { value: 'wall' as const, label: t('terrain.edges.wall') },
      { value: 'slope' as const, label: t('terrain.edges.slope') },
    ],
    (a) => a.edge,
    (c, v) => (c.edge = v),
  )
  const slopeAngle = useNumberField(areas, t('terrain.slopeAngle'), (a) => a.slopeAngle, (c, v) => (c.slopeAngle = v!), { ...degrees, min: 0, exclusiveMin: true })
  const surfaces = [
    useSurfaceField(areas, t('terrain.surface'), (a) => a.surface ?? DEFAULT_SURFACE, (c, s) => (c.surface = s)),
    useSurfaceField(areas, t('terrain.edgeSurface'), (a) => a.edgeSurface ?? DEFAULT_SURFACE, (c, s) => (c.edgeSurface = s)),
  ]
  const main = drape ? [shape] : [shape, elevation, ...(ramp ? [rampLow] : []), follow, edge, slopeAngle]
  const shown = drape ? surfaces.slice(0, 1) : surfaces
  const node = (
    <Grid>
      <Box sx={{ gridColumn: '1 / -1' }}>{name.node}</Box>
      {show(main)}
      <Typography variant="body2" color="text.secondary" sx={{ gridColumn: '1 / -1' }}>
        {t(drape ? 'terrain.drapeHint' : ramp ? 'terrain.rampHint' : 'terrain.hint')}
      </Typography>
      {wide(shown)}
    </Grid>
  )
  return { fields: [name, ...main, ...shown], node }
}

/** Eigenschaften der ausgewählten Objekte; bei gemischter Auswahl je Art ein Abschnitt. */
export function ItemDialog({ ids, onClose }: { ids: string[]; onClose: () => void }) {
  const { t } = useTranslation()
  // Stand beim Öffnen; Änderungen anderer Fenster in der Zwischenzeit werden überschrieben
  const [items] = useState(() => {
    const home = useEditorStore.getState().home!
    const selected = new Set(ids)
    const pick = <T extends { id: string }>(list: T[]) => list.filter((i) => selected.has(i.id))
    return {
      furniture: pick(home.furniture),
      walls: pick(home.walls),
      rooms: pick(home.rooms),
      roofs: pick(home.roofs),
      labels: pick(home.labels),
      dimensionLines: pick(home.dimensionLines),
      terrain: pick(home.terrain),
    }
  })
  const pieces = usePieceFields(items.furniture)
  const walls = useWallFields(items.walls)
  const rooms = useRoomFields(items.rooms)
  const roofs = useRoofFields(items.roofs)
  const labels = useLabelFields(items.labels)
  const dimensions = useDimensionFields(items.dimensionLines)
  const terrain = useTerrainFields(items.terrain)

  const sections = [
    { key: 'furniture', items: items.furniture, ...pieces, title: t('dialogs.titles.furniture') },
    { key: 'walls', items: items.walls, ...walls, title: t('dialogs.titles.walls') },
    { key: 'rooms', items: items.rooms, ...rooms, title: t('dialogs.titles.rooms') },
    { key: 'roofs', items: items.roofs, ...roofs, title: t('dialogs.titles.roofs') },
    { key: 'labels', items: items.labels, ...labels, title: t('dialogs.titles.labels') },
    { key: 'dimensionLines', items: items.dimensionLines, ...dimensions, title: t('dialogs.titles.dimensionLines') },
    { key: 'terrain', items: items.terrain, ...terrain, title: t('dialogs.titles.terrain') },
  ].filter((s) => s.items.length > 0)
  const valid = sections.every((s) => s.fields.every((f) => f.valid))

  const save = () => {
    if (!valid) return
    const commands: HomeCommand[] = [
      { type: 'updateFurniture', changes: collectChanges(items.furniture, pieces.fields) },
      { type: 'updateWalls', changes: collectChanges(items.walls, walls.fields) },
      { type: 'updateRooms', changes: collectChanges(items.rooms, rooms.fields) },
      { type: 'updateRoofs', changes: collectChanges(items.roofs, roofs.fields) },
      { type: 'updateLabels', changes: collectChanges(items.labels, labels.fields) },
      { type: 'updateDimensionLines', changes: collectChanges(items.dimensionLines, dimensions.fields) },
      { type: 'updateTerrain', changes: collectChanges(items.terrain, terrain.fields) },
    ]
    const changed = commands.filter((c) => 'changes' in c && c.changes.length > 0)
    if (changed.length > 0) executeCommand(changed.length === 1 ? changed[0] : { type: 'batch', commands: changed })
    onClose()
  }

  if (sections.length === 0) return null
  return (
    <Dialog open onClose={onClose} fullWidth maxWidth="sm">
      <form
        onSubmit={(e) => {
          e.preventDefault()
          save()
        }}
      >
        <DialogTitle>{sections.length === 1 ? `${sections[0].title} (${sections[0].items.length})` : t('dialogs.titles.mixed')}</DialogTitle>
        <DialogContent>
          {sections.map((section, i) => (
            <Box key={section.key} sx={{ pt: 1 }}>
              {sections.length > 1 && (
                <>
                  {i > 0 && <Divider sx={{ mb: 1.5 }} />}
                  <Typography variant="subtitle2" sx={{ mb: 1 }}>
                    {section.title} ({section.items.length})
                  </Typography>
                </>
              )}
              {section.node}
            </Box>
          ))}
        </DialogContent>
        <DialogActions>
          <Button onClick={onClose}>{t('projects.cancel')}</Button>
          <Button type="submit" variant="contained" disabled={!valid}>
            {t('dialogs.ok')}
          </Button>
        </DialogActions>
      </form>
    </Dialog>
  )
}
