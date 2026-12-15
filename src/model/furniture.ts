import type { CatalogPiece } from '../api/catalog'
import { newId, type HomePiece } from './home'

/** Upper limit of model copies per piece, so a tiny element width cannot flood the scene with meshes. */
export const MAX_MODEL_REPEATS = 100

/**
 * Number of model elements along the width of a piece. The elements share the width evenly, so
 * each one differs from {@code modelRepeatWidth} by the remainder only.
 */
export function modelRepeatCount(piece: Pick<HomePiece, 'width' | 'modelRepeatWidth'>): number {
  const element = piece.modelRepeatWidth
  if (!element || element <= 0) return 1
  return Math.min(MAX_MODEL_REPEATS, Math.max(1, Math.round(piece.width / element)))
}

/**
 * Element width that keeps the proportions of the model at the given height, independent of how far
 * the piece is stretched already. {@code aspect} is model width / model height; without a usable
 * one (model not loaded, flat model) the current width is the best guess.
 */
export function naturalElementWidth(height: number, aspect: number | null | undefined, fallback: number): number {
  const width = height * (aspect ?? 0)
  return Number.isFinite(width) && width > 0 ? Math.round(width * 10) / 10 : fallback
}

/** Openings, light sources and cut-outs apply to the whole piece, so these pieces cannot repeat. */
export function canRepeatModel(piece: HomePiece): boolean {
  return !piece.doorOrWindow && !piece.light && !piece.staircaseCutOutShape && !piece.pitch
}

/** Erzeugt ein Möbel im Projekt aus einem Katalogeintrag, zentriert auf (x, y). */
export function pieceFromCatalog(piece: CatalogPiece, x: number, y: number): HomePiece {
  return {
    id: newId('piece'),
    catalogId: piece.id,
    name: piece.name,
    x,
    y,
    elevation: piece.elevation,
    angle: 0,
    width: piece.width,
    depth: piece.depth,
    height: piece.height,
    visible: true,
    model: piece.model,
    modelRotation: piece.modelRotation,
    icon: piece.icon,
    planIcon: piece.planIcon,
    doorOrWindow: piece.doorOrWindow !== null,
    doorOrWindowInfo: piece.doorOrWindow && {
      wallThickness: piece.doorOrWindow.wallThickness,
      wallDistance: piece.doorOrWindow.wallDistance,
      widthDepthDeformable: piece.doorOrWindow.widthDepthDeformable,
      // Sweet Home 3D liefert die Flügel bereits relativ zu Breite bzw. Tiefe
      sashes: piece.doorOrWindow.sashes,
    },
    color: piece.color,
    light: piece.light ?? null,
    staircaseCutOutShape: piece.staircaseCutOutShape,
    ...(piece.libraryId && { libraryId: piece.libraryId }),
    level: null,
  }
}
