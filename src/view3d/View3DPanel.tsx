import CameraAlt from '@mui/icons-material/CameraAlt'
import DirectionsWalk from '@mui/icons-material/DirectionsWalk'
import FitScreen from '@mui/icons-material/FitScreen'
import HighQuality from '@mui/icons-material/HighQuality'
import Landscape from '@mui/icons-material/Landscape'
import ThreeDRotation from '@mui/icons-material/ThreeDRotation'
import Box from '@mui/material/Box'
import IconButton from '@mui/material/IconButton'
import Menu from '@mui/material/Menu'
import MenuItem from '@mui/material/MenuItem'
import ToggleButton from '@mui/material/ToggleButton'
import ToggleButtonGroup from '@mui/material/ToggleButtonGroup'
import Tooltip from '@mui/material/Tooltip'
import Typography from '@mui/material/Typography'
import { useTheme } from '@mui/material/styles'
import { Canvas, useFrame, useThree } from '@react-three/fiber'
import { Bloom, EffectComposer, N8AO, SMAA, ToneMapping } from '@react-three/postprocessing'
import { ToneMappingMode } from 'postprocessing'
import { Component, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { useTranslation } from 'react-i18next'
import { ACESFilmicToneMapping, type Color, type Fog, Object3D, PCFShadowMap, Vector3 } from 'three'
import type { CameraMode, Home } from '../model/home'
import { levelElevation, visibleLevels } from '../model/levels'
import { rawRoofModel } from '../model/roofs'
import { homeBounds } from '../plan/hitTest'
import { openEnvironmentDialog } from '../dialogs/dialogStore'
import { dispatch, useEditorStore } from '../store/editorStore'
import { AerialCamera, ObserverCameraRig, type SceneBounds } from './cameras'
import { AerialGround, Ground, Sky, type TerrainScene } from './Environment'
import { areaBottom, areaTop, terrainFaces, terrainPatches } from '../model/terrain'
import { type Daylight, daylight } from './sky'
import { sunDirection, sunPosition } from './sun'
import { SunPopover } from './SunPopover'
import { CompassHeading, CompassOverlay } from './CompassOverlay'
import { useEditorContext } from '../editor/EditorContext'
import { PanelToolbar } from '../editor/PanelFrame'
import { HomeScene, SHADOW_LAYER } from './HomeScene'
import type { SceneHandle } from './photoRender'
import { openPhotoDialog, setSceneHandle } from './renderQueue'
import { QUALITIES, QUALITY_PROFILES, type QualityProfile, useQualityStore } from './quality'
import { ThumbnailRecorder } from './ThumbnailRecorder'
import { useBrightRoomsStore } from './brightRooms'
import { IndoorLighting } from './indoorLight'
import { EyeAdaptation } from './eyeAdaptation'

/** {@code allLevels}: auch die ausgeblendeten Ebenen darüber (für den Schattenbereich der Sonne). */
function sceneBounds(home: Home, allLevels = false): SceneBounds {
  const b = homeBounds(home) ?? { minX: 0, minY: 0, maxX: 1000, maxY: 1000 }
  // Oberkante der obersten sichtbaren Ebene
  const levels = allLevels && home.levels.length > 0 ? home.levels : visibleLevels(home)
  const visible = new Set(levels.map((l) => l?.id ?? null))
  // Dächer ragen über die Ebenen hinaus
  const roofTops = home.roofs.filter((r) => visible.has(r.level)).map((r) => levelElevation(home, r.level) + rawRoofModel(home, r).ridge)
  // Terrain areas (terraces, rock faces) also cast and receive shadows
  const terrainHeights = (home.terrain ?? []).filter((a) => !a.drape).flatMap((a) => [areaTop(a), areaBottom(a)])
  const top = Math.max(...levels.map((l) => (l ? l.elevation + l.height : home.wallHeight)), ...roofTops, ...terrainHeights)
  // Untergeschosse reichen unter das Gelände
  const bottom = Math.min(0, ...levels.map((l) => l?.elevation ?? 0), ...terrainHeights)
  const center = new Vector3((b.minX + b.maxX) / 2, bottom + (top - bottom) / 3, (b.minY + b.maxY) / 2)
  const radius = Math.max(b.maxX - b.minX, b.maxY - b.minY, top - bottom) / 2 + 100
  return { center, radius }
}

/**
 * Tageslicht: das Umgebungslicht kommt vom Himmel (siehe Sky), dazu eine Sonne mit Schatten.
 * Der Schattenbereich umfasst nur das Projekt, damit die Schatten scharf genug sind.
 */
function Lights({ bounds, profile, light }: { bounds: SceneBounds; profile: QualityProfile; light: Daylight }) {
  const { center, radius } = bounds
  const sun = center.clone().addScaledVector(light.direction, radius * 3)
  const extent = radius * 1.05
  // Das Ziel muss in der Szene liegen (nicht als Kind des Lichts), sonst zeigt die Sonne in eine falsche Richtung
  const target = useMemo(() => new Object3D(), [])
  return (
    <>
      <primitive object={target} position={center} />
      {/* Nur ein Hauch, falls das Umgebungslicht noch berechnet wird */}
      <hemisphereLight args={['#e8f1ff', '#8a7f6a']} intensity={light.hemisphereIntensity} />
      <directionalLight
        // Neue Schattenkarte, wenn sich die Auflösung ändert
        key={profile.shadowMapSize}
        position={sun}
        color={light.sunColor}
        intensity={light.sunIntensity}
        castShadow
        shadow-mapSize={[profile.shadowMapSize, profile.shadowMapSize]}
        shadow-camera-left={-extent}
        shadow-camera-right={extent}
        shadow-camera-top={extent}
        shadow-camera-bottom={-extent}
        shadow-camera-near={radius}
        shadow-camera-far={radius * 5}
        shadow-bias={-0.0002}
        shadow-normalBias={0.6}
        shadow-radius={3}
        target={target}
      />
    </>
  )
}

/** AO und Bloom wie in Spiele-Engines; filmisches Tonemapping (ACES) wie in Unreal. */
function Effects({ profile }: { profile: QualityProfile }) {
  if (!profile.ao && !profile.bloom) return null
  return (
    <EffectComposer multisampling={0}>
      <N8AO aoRadius={60} distanceFalloff={0.6} intensity={1.4} halfRes={profile.aoHalfRes} quality={profile.aoHalfRes ? 'medium' : 'high'} />
      <>{profile.bloom && <Bloom mipmapBlur luminanceThreshold={1} intensity={0.25} />}</>
      <SMAA />
      <ToneMapping mode={ToneMappingMode.ACES_FILMIC} />
    </EffectComposer>
  )
}

/**
 * Dunst ab etwas hinter dem Projekt, gemessen von der Kamera: so bleibt das Projekt aus jeder
 * Entfernung klar und nur der Boden zum Horizont hin verschwimmt.
 */
function Haze({ bounds, color }: { bounds: SceneBounds; color: Color }) {
  const fog = useRef<Fog>(null)
  useFrame(({ camera }) => {
    if (!fog.current) return
    const near = camera.position.distanceTo(bounds.center) + bounds.radius * 2
    fog.current.near = near
    fog.current.far = near + Math.max(bounds.radius * 20, 60000)
  })
  return <fog ref={fog} attach="fog" args={[color, 4000, 60000]} />
}

/**
 * Schatten hängen nur von Sonne und Szene ab, nicht von der Kamera: die Schattenkarte wird nur neu
 * gezeichnet, wenn sich ein Schatten werfendes Teil oder die Sonne ändert (auch wenn ein Modell
 * nachgeladen wird). Das spart beim Bewegen der Ansicht einen ganzen Durchgang durch die Szene.
 */
function ShadowUpdates() {
  const get = useThree((s) => s.get)
  const signature = useRef<number | null>(null)
  useEffect(() => {
    const { shadowMap } = get().gl
    shadowMap.autoUpdate = false
    shadowMap.needsUpdate = true
    // three.js wählt die Schattenwerfer nach den Ebenen der Hauptkamera, nicht der Schattenkamera:
    // nur für die Schattenkarten auch die Teile zeigen, die nur Schatten werfen
    const render = shadowMap.render
    shadowMap.render = function (lights, scene, camera) {
      const mask = camera.layers.mask
      camera.layers.enable(SHADOW_LAYER)
      try {
        render.call(this, lights, scene, camera)
      } finally {
        camera.layers.mask = mask
      }
    }
    return () => {
      shadowMap.render = render
      shadowMap.autoUpdate = true
    }
  }, [get])
  useFrame(({ gl, scene }) => {
    let hash = 0
    scene.traverseVisible((object) => {
      if (!object.castShadow || !('isMesh' in object || 'isLight' in object)) return
      hash = (Math.imul(hash, 31) + object.id) | 0
      for (const value of object.matrixWorld.elements) hash = (Math.imul(hash, 31) + Math.round(value * 1000)) | 0
    })
    if (hash !== signature.current) {
      signature.current = hash
      gl.shadowMap.needsUpdate = true
    }
  })
  return null
}

/** Ohne WebGL (z. B. vom Browser nach Grafikfehlern gesperrt) nur einen Hinweis statt den Editor abstürzen lassen. */
class WebGLBoundary extends Component<{ message: string; children: ReactNode }, { failed: boolean }> {
  state = { failed: false }

  static getDerivedStateFromError() {
    return { failed: true }
  }

  render() {
    if (!this.state.failed) return this.props.children
    return (
      <Typography color="text.secondary" sx={{ p: 3 }}>
        {this.props.message}
      </Typography>
    )
  }
}

/** Offers scene, camera and renderer to the photo queue. */
function SceneRegistry() {
  const scene = useThree((s) => s.scene)
  const camera = useThree((s) => s.camera)
  const gl = useThree((s) => s.gl)
  useEffect(() => {
    const handle: SceneHandle = { scene, camera, gl }
    setSceneHandle(handle)
    return () => setSceneHandle(null)
  }, [scene, camera, gl])
  return null
}

/** 3D-Ansicht mit Luftansicht und virtuellem Besucher (Modus wird mit dem Plan synchronisiert). */
export function View3DPanel() {
  const { t } = useTranslation()
  const theme = useTheme()
  const { projectId } = useEditorContext()
  const home = useEditorStore((s) => s.home)
  const selection = useEditorStore((s) => s.selection)
  const [fitRequest, setFitRequest] = useState(0)
  const [qualityMenu, setQualityMenu] = useState<HTMLElement | null>(null)
  const quality = useQualityStore((s) => s.quality)
  const setQuality = useQualityStore((s) => s.setQuality)
  const profile = QUALITY_PROFILES[quality]
  const brightRooms = useBrightRoomsStore((s) => s.brightRooms)
  const compassRose = useRef<HTMLDivElement>(null)
  // Nur bei Änderungen der Geometrie neu berechnen, nicht bei jeder Kamerabewegung
  const walls = home?.walls
  const furniture = home?.furniture
  const rooms = home?.rooms
  const roofs = home?.roofs
  const wallHeight = home?.wallHeight
  const levels = home?.levels
  const level = home?.selectedLevel
  const terrainAreas = home?.terrain
  const geometry = useMemo(
    () =>
      ({
        walls: walls ?? [],
        furniture: furniture ?? [],
        rooms: rooms ?? [],
        roofs: roofs ?? [],
        // Maßlinien und Texte gibt es in 3D nicht
        dimensionLines: [],
        labels: [],
        wallHeight: wallHeight ?? 250,
        levels: levels ?? [],
        selectedLevel: level ?? null,
        terrain: terrainAreas ?? [],
      }) as unknown as Home,
    [walls, furniture, rooms, roofs, wallHeight, levels, level, terrainAreas],
  )
  const bounds = useMemo(() => sceneBounds(geometry), [geometry])
  const shadowBounds = useMemo(() => sceneBounds(geometry, true), [geometry])
  const terrain = useMemo((): TerrainScene => {
    const patches = terrainPatches(geometry)
    return { home: geometry, patches, faces: terrainFaces(geometry, patches) }
  }, [geometry])
  // Sonnenstand aus Kompass und Uhrzeit; auf etwa ein halbes Grad gerundet, damit das Umgebungslicht
  // beim Ziehen am Zeitregler nicht bei jedem Schritt neu berechnet werden muss
  const compass = home?.compass
  const time = home?.camera.time
  const directionKey = compass && time !== undefined ? sunDirection(compass, sunPosition(time, compass.latitude, compass.longitude)).toArray().map((v) => v.toFixed(2)).join(',') : '0,1,0'
  const light = useMemo(() => daylight(new Vector3(...directionKey.split(',').map(Number)).normalize()), [directionKey])
  if (!home) return null
  const mode = home.camera.mode

  return (
    <Box sx={{ height: '100%', display: 'flex', flexDirection: 'column' }} data-view3d>
      <PanelToolbar>
        <ToggleButtonGroup
          size="small"
          exclusive
          value={mode}
          onChange={(_, value: CameraMode | null) => value && dispatch({ type: 'camera', camera: { mode: value } })}
        >
          <ToggleButton value="aerial" aria-label={t('view3d.aerial')} sx={{ px: 1, py: 0.5 }}>
            <Tooltip title={t('view3d.aerial')}>
              <ThreeDRotation fontSize="small" />
            </Tooltip>
          </ToggleButton>
          <ToggleButton value="observer" aria-label={t('view3d.observer')} sx={{ px: 1, py: 0.5 }}>
            <Tooltip title={t('view3d.observer')}>
              <DirectionsWalk fontSize="small" />
            </Tooltip>
          </ToggleButton>
        </ToggleButtonGroup>
        {mode === 'aerial' && (
          <Tooltip title={t('plan.fit')}>
            <IconButton size="small" onClick={() => setFitRequest((n) => n + 1)} aria-label={t('plan.fit')}>
              <FitScreen fontSize="small" />
            </IconButton>
          </Tooltip>
        )}
        <Tooltip title={t('view3d.quality')}>
          <IconButton size="small" onClick={(e) => setQualityMenu(e.currentTarget)} aria-label={t('view3d.quality')}>
            <HighQuality fontSize="small" />
          </IconButton>
        </Tooltip>
        <Menu anchorEl={qualityMenu} open={!!qualityMenu} onClose={() => setQualityMenu(null)}>
          {QUALITIES.map((q) => (
            <MenuItem
              key={q}
              selected={q === quality}
              onClick={() => {
                setQuality(q)
                setQualityMenu(null)
              }}
            >
              {t(`view3d.qualities.${q}`)}
            </MenuItem>
          ))}
        </Menu>
        <SunPopover home={home} />
        <Tooltip title={t('environment.open')}>
          <IconButton size="small" onClick={openEnvironmentDialog} aria-label={t('environment.open')}>
            <Landscape fontSize="small" />
          </IconButton>
        </Tooltip>
        <Tooltip title={t('photo.title')}>
          <IconButton size="small" onClick={() => openPhotoDialog(null)} aria-label={t('photo.title')}>
            <CameraAlt fontSize="small" />
          </IconButton>
        </Tooltip>
        <Typography variant="caption" color="text.secondary" noWrap sx={{ ml: 1, flex: '1 1 0', minWidth: 0 }}>
          {t(mode === 'aerial' ? 'view3d.aerialHint' : 'view3d.observerHint')}
        </Typography>
      </PanelToolbar>
      <Box sx={{ flex: 1, minHeight: 0, position: 'relative', '& canvas': { outline: 'none' } }}>
        {/* Logarithmische Tiefe: Böden knapp über dem Rasen flackern sonst schon aus mittlerer Entfernung */}
        <WebGLBoundary message={t('view3d.noWebGL')}>
          <Canvas
            shadows={{ enabled: true, type: PCFShadowMap }}
            dpr={profile.dpr}
            gl={{ antialias: true, logarithmicDepthBuffer: true, toneMapping: ACESFilmicToneMapping }}
            onPointerMissed={() => dispatch({ type: 'select', ids: [] })}
          >
            <color attach="background" args={[light.horizon]} />
            <Haze bounds={bounds} color={light.horizon} />
            <Sky environmentSize={profile.environmentSize} daylight={light} />
            <Lights bounds={shadowBounds} profile={profile} light={light} />
            <ShadowUpdates />
            <IndoorLighting home={geometry} light={light} bright={brightRooms} adapt={mode === 'aerial'} />
            <EyeAdaptation light={light} enabled={mode === 'observer' && !brightRooms} />
            {mode === 'aerial' ? <AerialCamera bounds={bounds} fitRequest={fitRequest} /> : <ObserverCameraRig />}
            {/* An aerial image on the ground replaces the lawn, so it gets no grass */}
            <Ground
              terrain={terrain}
              ground={home.environment.ground}
              grass={home.environment.backgroundImage && home.environment.backgroundImageOnGround ? null : profile.grass}
            />
            {home.environment.backgroundImage && home.environment.backgroundImageOnGround && (
              <AerialGround backgroundImage={home.environment.backgroundImage} terrain={terrain} />
            )}
            <HomeScene
              home={home}
              selection={selection}
              selectionColor={theme.palette.primary.main}
              showCeilings={mode === 'observer'}
              brightRooms={brightRooms}
              lampShadows={profile.lampShadows}
            />
            <ThumbnailRecorder projectId={projectId} home={home} />
            <SceneRegistry />
            {home.compass.visible && <CompassHeading target={compassRose} northDirection={home.compass.northDirection} />}
            <Effects profile={profile} />
          </Canvas>
        </WebGLBoundary>
        {home.compass.visible && <CompassOverlay ref={compassRose} />}
      </Box>
    </Box>
  )
}
