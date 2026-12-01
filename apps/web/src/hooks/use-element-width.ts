import { useCallback, useLayoutEffect, useState } from 'react'

/**
 * The width of an element in CSS pixels, following it as it resizes; 0 until measured. Hand
 * `ref` to the element. A callback ref, so an element that mounts later is measured too.
 */
export function useElementWidth(): { ref: (el: HTMLElement | null) => void; width: number } {
	const [el, setEl] = useState<HTMLElement | null>(null)
	const [width, setWidth] = useState(0)
	const ref = useCallback((node: HTMLElement | null) => setEl(node), [])
	useLayoutEffect(() => {
		if (!el) return
		const apply = () => setWidth(Math.round(el.getBoundingClientRect().width))
		apply()
		const observer = new ResizeObserver(apply)
		observer.observe(el)
		return () => observer.disconnect()
	}, [el])
	return { ref, width }
}
