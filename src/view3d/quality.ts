import { create } from 'zustand'

export type Quality = 'low' | 'medium' | 'high' | 'ultra'
export const QUALITIES: Quality[] = ['low', 'medium', 'high', 'ultra']

/**
 * 3D grass on the default lawn (see grassLayer.ts): rings of blades around the camera, each ring reaching
 * twice as far as the one before with a quarter of its density.
 */
export interface GrassProfile {
  /** Blades per m² of the innermost ring. */
  density: number
  /** Reach of the innermost ring in cm. */
  radius: number
  rings: number
  /** Height segments of a blade. */
  segments: number
  /** Pixels of the mask (where grass grows) along the longer side of the house and terrain. */
  maskSize: number
  /** Light shining through blades lit from behind, 0 = off. */
  translucency: number
}

/** Was eine Qualitätsstufe in der 3D-Ansicht bedeutet. */
export interface QualityProfile {
  /** Bereich der Pixeldichte, den R3F je nach Gerät wählt. */
  dpr: [number, number]
  shadowMapSize: number
  /** Ambient Occlusion (Kontaktschatten in Ecken und unter Möbeln). */
  ao: boolean
  aoHalfRes: boolean
  bloom: boolean
  /** Kantenlänge der Würfelseiten für das Umgebungslicht aus dem Himmel. */
  environmentSize: number
  /** Lichtquellen von Leuchten mit Schatten (jede braucht eine eigene Schattenkarte und Textureinheit). */
  lampShadows: number
  /** 3D grass; null: only the painted lawn. */
  grass: GrassProfile | null
}

export const QUALITY_PROFILES: Record<Quality, QualityProfile> = {
  low: { dpr: [1, 1], shadowMapSize: 1024, ao: false, aoHalfRes: true, bloom: false, environmentSize: 128, lampShadows: 0, grass: null },
  medium: {
    dpr: [1, 1.5],
    shadowMapSize: 2048,
    ao: true,
    aoHalfRes: true,
    bloom: false,
    environmentSize: 256,
    lampShadows: 2,
    grass: { density: 250, radius: 500, rings: 2, segments: 3, maskSize: 1024, translucency: 0 },
  },
  high: {
    dpr: [1, 2],
    shadowMapSize: 4096,
    ao: true,
    aoHalfRes: false,
    bloom: true,
    environmentSize: 256,
    lampShadows: 4,
    grass: { density: 500, radius: 600, rings: 3, segments: 4, maskSize: 2048, translucency: 0 },
  },
  ultra: {
    dpr: [1, 2],
    shadowMapSize: 8192,
    ao: true,
    aoHalfRes: false,
    bloom: true,
    environmentSize: 512,
    lampShadows: 6,
    grass: { density: 750, radius: 600, rings: 4, segments: 4, maskSize: 2048, translucency: 0.5 },
  },
}

const KEY = 'sweet3d.quality'

function initialQuality(): Quality {
  try {
    const value = localStorage.getItem(KEY)
    if (value && (QUALITIES as string[]).includes(value)) return value as Quality
  } catch {
    // Speicher nicht verfügbar
  }
  return 'high'
}

interface QualityState {
  quality: Quality
  setQuality: (quality: Quality) => void
}

/** Darstellungsqualität der 3D-Ansicht, je Browser gemerkt. */
export const useQualityStore = create<QualityState>((set) => ({
  quality: initialQuality(),
  setQuality: (quality) => {
    try {
      localStorage.setItem(KEY, quality)
    } catch {
      // Speicher nicht verfügbar: gilt dann nur in diesem Fenster
    }
    set({ quality })
  },
}))
