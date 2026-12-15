import { describe, expect, it } from 'vitest'
import { MAX_MODEL_REPEATS, modelRepeatCount, naturalElementWidth } from './furniture'

describe('modelRepeatCount', () => {
  it('ohne Elementbreite bleibt das Modell einfach', () => {
    expect(modelRepeatCount({ width: 500 })).toBe(1)
    expect(modelRepeatCount({ width: 500, modelRepeatWidth: null })).toBe(1)
    expect(modelRepeatCount({ width: 500, modelRepeatWidth: 0 })).toBe(1)
  })

  it('rundet auf die nächste Anzahl ganzer Elemente', () => {
    expect(modelRepeatCount({ width: 500, modelRepeatWidth: 100 })).toBe(5)
    expect(modelRepeatCount({ width: 530, modelRepeatWidth: 100 })).toBe(5)
    expect(modelRepeatCount({ width: 570, modelRepeatWidth: 100 })).toBe(6)
  })

  it('zeigt immer mindestens ein Element', () => {
    expect(modelRepeatCount({ width: 20, modelRepeatWidth: 100 })).toBe(1)
  })

  it('begrenzt die Anzahl der Elemente', () => {
    expect(modelRepeatCount({ width: 100000, modelRepeatWidth: 1 })).toBe(MAX_MODEL_REPEATS)
  })
})

describe('naturalElementWidth', () => {
  it('leitet die Breite aus den Proportionen des Modells ab, nicht aus der gestreckten Breite', () => {
    expect(naturalElementWidth(104.9, 1.713, 2406)).toBe(179.7)
  })

  it('nimmt ohne brauchbare Proportionen die aktuelle Breite', () => {
    expect(naturalElementWidth(100, null, 85)).toBe(85)
    expect(naturalElementWidth(100, undefined, 85)).toBe(85)
    expect(naturalElementWidth(100, 0, 85)).toBe(85)
    expect(naturalElementWidth(100, Infinity, 85)).toBe(85)
  })
})
