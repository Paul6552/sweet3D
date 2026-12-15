import { useFrame } from '@react-three/fiber'
import { MathUtils, type Vector3 } from 'three'
import { indoorLightAt } from './indoorLight'
import type { Daylight } from './sky'

/** Höchste Belichtung: das Auge gleicht auch sehr dunkle Räume nicht ganz aus. */
export const MAX_EXPOSURE = 12
/** Helligkeit eines Raums nach der Anpassung im Verhältnis zum Freien: innen bleibt etwas dunkler. */
const INDOOR_KEY = 0.8
/** Zeitkonstante der Anpassung in Sekunden. */
const ADAPTATION_TIME = 0.8

/** Bestrahlungsstärke einer waagrechten Fläche im Freien durch den Himmel bei Umgebungsstärke 1 (siehe Sky). */
let skyIrradiance = 1
let exposure = 1
/** Daylight of the 3D view, for {@link adaptedExposure}. */
let currentLight: Daylight | null = null
const skyListeners = new Set<() => void>()

export function setSkyIrradiance(value: number) {
  skyIrradiance = value
  skyListeners.forEach((listener) => listener())
}

/** Meldet, wenn das Himmelslicht neu gemessen wurde; gibt die Abmeldung zurück. */
export function onSkyIrradiance(listener: () => void): () => void {
  skyListeners.add(listener)
  return () => skyListeners.delete(listener)
}

/** Himmelslicht auf eine waagrechte Fläche im Freien bei diesem Tageslicht. */
export function outdoorIrradiance(light: Daylight): number {
  return skyIrradiance * light.environmentIntensity
}

/**
 * Anpassung des Auges an einen überdachten Raum: so viel heller, wie der Raum (Anteil {@code sky}
 * des Himmelslichts und zurückgeworfenes Licht {@code fill}) dunkler ist als das Freie
 * ({@code outside}), zwischen 1 und {@link MAX_EXPOSURE}.
 */
export function adaptationFor(sky: number, fill: number, outside: number): number {
  return MathUtils.clamp((INDOOR_KEY * outside) / Math.max(1e-6, sky * outside + fill), 1, MAX_EXPOSURE)
}

/**
 * Exposure of an eye fully adapted at {@code position}: to the room if that is a roofed one, 1 outdoors.
 * Independent of the current state of the 3D view, so photos can use it.
 */
export function adaptedExposure(position: Vector3): number {
  const inside = indoorLightAt(position)
  return inside && currentLight ? adaptationFor(inside.sky, inside.fill, outdoorIrradiance(currentLight)) : 1
}

/**
 * Augenanpassung: Steht die Kamera in einem überdachten Raum, wird die Belichtung an den Raum
 * angepasst (siehe {@link adaptationFor}); im Freien ist sie 1. Der Wechsel geschieht weich wie beim Auge.
 */
export function EyeAdaptation({ light, enabled }: { light: Daylight; enabled: boolean }) {
  useFrame(({ gl, camera }, delta) => {
    currentLight = light
    const target = enabled ? adaptedExposure(camera.position) : 1
    exposure += (target - exposure) * (1 - Math.exp(-Math.min(delta, 1) / ADAPTATION_TIME))
    gl.toneMappingExposure = exposure
  })
  return null
}
