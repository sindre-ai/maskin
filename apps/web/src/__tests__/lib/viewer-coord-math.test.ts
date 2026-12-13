import {
	ZOOM_MAX,
	ZOOM_MIN,
	clampZoom,
	computeFit,
	computeFitWidth,
	docToStage,
	settleFit,
	settleSize,
	stageToDoc,
	zoomAt,
	zoomStep,
} from '@/lib/viewer-coord-math'
import { MOCKUP_VIEWPORT_PRESETS } from '@/lib/viewer-detect'
import { describe, expect, it } from 'vitest'

const ROUND_TRIP_TOLERANCE_PX = 0.5

function pseudoRandom(seed: number): () => number {
	let s = seed >>> 0
	return () => {
		s = (s * 1664525 + 1013904223) >>> 0
		return s / 0xffffffff
	}
}

describe('viewer-coord-math', () => {
	describe('clampZoom', () => {
		it('clamps below the min', () => {
			expect(clampZoom(0.01)).toBe(ZOOM_MIN)
			expect(clampZoom(-4)).toBe(ZOOM_MIN)
		})

		it('clamps above the max', () => {
			expect(clampZoom(10)).toBe(ZOOM_MAX)
			expect(clampZoom(Number.POSITIVE_INFINITY)).toBe(ZOOM_MAX)
		})

		it('passes through values in range', () => {
			expect(clampZoom(1)).toBe(1)
			expect(clampZoom(2.5)).toBeCloseTo(2.5, 6)
		})

		it('replaces NaN with the min', () => {
			expect(clampZoom(Number.NaN)).toBe(ZOOM_MIN)
		})
	})

	describe('settling the fit', () => {
		const slide = { w: 1920, h: 1080 }

		it('keeps the same stage size object for a change under 1px', () => {
			const prev = { w: 1200, h: 800 }
			expect(settleSize(prev, { w: 1200.4, h: 799.6 })).toBe(prev)
			expect(settleSize(prev, { w: 1185, h: 800 })).toEqual({ w: 1185, h: 800 })
		})

		it('does not change the fit zoom when the stage moves by under 1px', () => {
			const stage = { w: 1200, h: 800 }
			const k = computeFit(slide, stage)
			const wobbled = settleSize(stage, { w: 1200.5, h: 800.5 })
			expect(settleFit(k, computeFit(slide, wobbled))).toBe(k)
		})

		it('ignores a fit change under 1 percent and follows a larger one', () => {
			expect(settleFit(0.8, 0.8 * 1.005)).toBe(0.8)
			expect(settleFit(0.8, 0.8 * 0.995)).toBe(0.8)
			expect(settleFit(0.8, 1)).toBe(1)
		})
	})

	describe('computeFitWidth', () => {
		it('fits the document width to the viewport width, however tall the document is', () => {
			// Tall doc: the whole-document fit would be 500/3000, the width fit ignores height.
			expect(computeFitWidth({ w: 800, h: 3000 }, { w: 1000, h: 500 })).toBeCloseTo(1000 / 800, 6)
			expect(computeFit({ w: 800, h: 3000 }, { w: 1000, h: 500 })).toBeLessThan(0.2)
		})

		it('shrinks a document wider than the viewport', () => {
			expect(computeFitWidth({ w: 1920, h: 1080 }, { w: 960, h: 960 })).toBeCloseTo(0.5, 6)
		})

		it('clamps to the zoom limits', () => {
			expect(computeFitWidth({ w: 10, h: 10 }, { w: 1000, h: 1000 })).toBe(ZOOM_MAX)
			expect(computeFitWidth({ w: 10_000, h: 10 }, { w: 50, h: 50 })).toBe(ZOOM_MIN)
		})

		it('returns the min zoom on degenerate inputs', () => {
			expect(computeFitWidth({ w: 0, h: 100 }, { w: 100, h: 100 })).toBe(ZOOM_MIN)
			expect(computeFitWidth({ w: 100, h: 100 }, { w: 0, h: 100 })).toBe(ZOOM_MIN)
		})
	})

	describe('computeFit', () => {
		it('picks the min of the width and height ratios (letterbox)', () => {
			// Wide doc in a square viewport: width ratio dominates.
			expect(computeFit({ w: 1920, h: 1080 }, { w: 960, h: 960 })).toBeCloseTo(960 / 1920, 6)
			// Tall doc in a square viewport: height ratio dominates.
			expect(computeFit({ w: 800, h: 2000 }, { w: 1000, h: 1000 })).toBeCloseTo(1000 / 2000, 6)
		})

		it('never exceeds the [ZOOM_MIN, ZOOM_MAX] range', () => {
			// Would fit at k = 100 without a clamp.
			expect(computeFit({ w: 10, h: 10 }, { w: 1000, h: 1000 })).toBe(ZOOM_MAX)
			// Would fit at k = 0.005 without a clamp.
			expect(computeFit({ w: 10_000, h: 10_000 }, { w: 50, h: 50 })).toBe(ZOOM_MIN)
		})

		it('returns the min zoom on degenerate inputs', () => {
			expect(computeFit({ w: 0, h: 100 }, { w: 100, h: 100 })).toBe(ZOOM_MIN)
			expect(computeFit({ w: 100, h: 100 }, { w: 0, h: 100 })).toBe(ZOOM_MIN)
		})

		// Slice 2c: the mockup render path calls computeFit with a preset's
		// (Dw, Dh) as the natural doc box, so the same clamp math applies. Cover
		// each preset in the two shape classes that trip the letterbox: a stage
		// where the width ratio wins, and one where the height ratio wins.
		it('scales each mockup preset by min(Vw/Dw, Vh/Dh) inside the [0.1, 4] clamp', () => {
			// Phone (375×812) in a 900-wide stage: width ratio 900/375 = 2.4,
			// height ratio 900/812 ≈ 1.108 → height wins, k ≈ 1.108, in range.
			expect(computeFit(MOCKUP_VIEWPORT_PRESETS.phone, { w: 900, h: 900 })).toBeCloseTo(
				900 / 812,
				6,
			)
			// Tablet (768×1024) in a 1200-wide square stage: width ratio 1200/768 = 1.5625,
			// height ratio 1200/1024 ≈ 1.172 → height wins.
			expect(computeFit(MOCKUP_VIEWPORT_PRESETS.tablet, { w: 1200, h: 1200 })).toBeCloseTo(
				1200 / 1024,
				6,
			)
			// Desktop (1440×900) in a 1200-wide square stage: width ratio 1200/1440 ≈ 0.833,
			// height ratio 1200/900 ≈ 1.333 → width wins.
			expect(computeFit(MOCKUP_VIEWPORT_PRESETS.desktop, { w: 1200, h: 1200 })).toBeCloseTo(
				1200 / 1440,
				6,
			)
		})

		it('clamps preset fits at the upper bound in a very large stage', () => {
			// Phone in a 10k×10k stage would fit at k ≈ 12.3 without a clamp.
			expect(computeFit(MOCKUP_VIEWPORT_PRESETS.phone, { w: 10_000, h: 10_000 })).toBe(ZOOM_MAX)
		})

		it('clamps preset fits at the lower bound in a tiny stage', () => {
			// Desktop preset (1440×900) into a 50×50 stage would fit at k ≈ 0.035.
			expect(computeFit(MOCKUP_VIEWPORT_PRESETS.desktop, { w: 50, h: 50 })).toBe(ZOOM_MIN)
		})
	})

	describe('zoomStep', () => {
		it('scales by 1.25 in and 1/1.25 out', () => {
			expect(zoomStep(1, 'in')).toBeCloseTo(1.25, 6)
			expect(zoomStep(1, 'out')).toBeCloseTo(1 / 1.25, 6)
		})

		it('clamps at the boundaries', () => {
			expect(zoomStep(ZOOM_MAX, 'in')).toBe(ZOOM_MAX)
			expect(zoomStep(ZOOM_MIN, 'out')).toBe(ZOOM_MIN)
		})
	})

	describe('docToStage / stageToDoc round-trip', () => {
		// Explicit acceptance criterion: stageToDoc(docToStage(p, D, k), D, k) === p
		// within 0.5px. Property test over a spread of D, k, p.
		it('round-trips within 0.5px for arbitrary D, k, p', () => {
			const rand = pseudoRandom(0xa5844ca3)
			const cases = 500
			for (let i = 0; i < cases; i++) {
				const doc = { w: 100 + rand() * 10_000, h: 100 + rand() * 10_000 }
				const k = ZOOM_MIN + rand() * (ZOOM_MAX - ZOOM_MIN)
				const pDoc = { x: rand(), y: rand() }
				const pStage = docToStage(pDoc, doc, k)
				const pRound = stageToDoc(pStage, doc, k)
				// Compare in stage px so the 0.5px tolerance is meaningful.
				const stageDx = Math.abs(pRound.x - pDoc.x) * doc.w * k
				const stageDy = Math.abs(pRound.y - pDoc.y) * doc.h * k
				expect(stageDx).toBeLessThan(ROUND_TRIP_TOLERANCE_PX)
				expect(stageDy).toBeLessThan(ROUND_TRIP_TOLERANCE_PX)
			}
		})

		it('handles the pin at doc origin', () => {
			const doc = { w: 1440, h: 900 }
			expect(docToStage({ x: 0, y: 0 }, doc, 0.5)).toEqual({ x: 0, y: 0 })
			expect(stageToDoc({ x: 0, y: 0 }, doc, 0.5)).toEqual({ x: 0, y: 0 })
		})

		it('handles the pin at doc corner', () => {
			const doc = { w: 1440, h: 900 }
			const k = 0.75
			const stage = docToStage({ x: 1, y: 1 }, doc, k)
			expect(stage).toEqual({ x: 1440 * k, y: 900 * k })
			expect(stageToDoc(stage, doc, k)).toEqual({ x: 1, y: 1 })
		})
	})

	describe('zoomAt', () => {
		// After zooming, the doc point that was under the cursor before must
		// remain under the cursor after — i.e. (scroll + cursor) / k invariant.
		it('keeps the cursor doc-point fixed under the mouse', () => {
			const cursor = { x: 640, y: 360 }
			const scroll = { x: 200, y: 100 }
			const prevK = 1
			const beforeDoc = { x: (scroll.x + cursor.x) / prevK, y: (scroll.y + cursor.y) / prevK }
			for (const factor of [1.25, 0.5, 2, 1 / 1.25]) {
				const result = zoomAt(prevK, prevK * factor, cursor, scroll)
				const afterDoc = {
					x: (result.scroll.x + cursor.x) / result.k,
					y: (result.scroll.y + cursor.y) / result.k,
				}
				expect(afterDoc.x).toBeCloseTo(beforeDoc.x, 6)
				expect(afterDoc.y).toBeCloseTo(beforeDoc.y, 6)
			}
		})

		it('clamps k to the zoom range', () => {
			const result = zoomAt(1, 100, { x: 0, y: 0 }, { x: 0, y: 0 })
			expect(result.k).toBe(ZOOM_MAX)
		})
	})
})
