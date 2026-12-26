import {
	BRIDGE_QUERY_MESSAGE,
	DATA_SLOT_ID,
	ISOLATION_LOAD_MESSAGE,
	MINI_APP_CSP,
	SOURCES_SLOT_ID,
	VIEWER_DOC_SIZE_MESSAGE,
	VIEWER_GOTO_PAGE_MESSAGE,
	VIEWER_PAGE_MESSAGE,
	VIEWER_SLIDE_SELECTOR,
	VIEWER_STEP_MESSAGE,
	VIEWER_WHEEL_MESSAGE,
	applyPeriodToSources,
	applyViewerPage,
	collectViewerSlides,
	injectIntoHtml,
	prepareBridgedViewHtml,
	prepareIsolatedViewHtml,
	prepareMiniAppHtml,
	prepareStoryHtml,
	prepareViewerHtml,
	readViewSources,
	showViewerPage,
	stripAgentCsp,
	stripMetaRefresh,
} from '@/lib/mini-app'
import { afterEach, describe, expect, it, vi } from 'vitest'

// Extracts the data-slot bootstrap <script> body from a prepared document so
// the getter can be evaluated against a live jsdom document (jsdom does not
// execute srcdoc frame scripts, but the contract itself runs here).
function extractBootstrap(html: string): string {
	const match = html.match(/<script>(Object\.defineProperty[\s\S]*?)<\/script>/)
	return match?.[1] ?? ''
}

// The bootstrap defines a configurable accessor with no setter, so assignment
// cannot remove it — Reflect.deleteProperty is the only clean teardown.
function removeAppDataGlobal(): void {
	Reflect.deleteProperty(window, '__MASKIN_APP_DATA__')
}

describe('injectIntoHtml', () => {
	it('inserts after <head> when present', () => {
		const html = '<html><head></head><body></body></html>'
		const result = injectIntoHtml(html, 'FRAG')
		expect(result.indexOf('<head>') + 6).toBe(result.indexOf('FRAG'))
	})

	it('inserts after the doctype closing > so FRAG never precedes <!DOCTYPE>', () => {
		const html = '<!DOCTYPE html><html><body>hello</body></html>'
		const result = injectIntoHtml(html, 'FRAG')
		expect(result.startsWith('<!DOCTYPE html>')).toBe(true)
		expect(result).toBe('<!DOCTYPE html>FRAG<html><body>hello</body></html>')
	})

	it('handles lowercase <!doctype html>', () => {
		const html = '<!doctype html><html><body>hi</body></html>'
		expect(injectIntoHtml(html, 'FRAG').startsWith('<!doctype html>FRAG')).toBe(true)
	})

	it('inserts before <body> when no <head> and no doctype', () => {
		const html = '<html><body>content</body></html>'
		const result = injectIntoHtml(html, 'FRAG')
		expect(result.indexOf('FRAG')).toBeLessThan(result.indexOf('<body>'))
	})

	it('prepends as last resort when no <head>, doctype, or <body>', () => {
		expect(injectIntoHtml('<p>bare fragment</p>', 'FRAG').startsWith('FRAG')).toBe(true)
	})

	it('ignores a <head>-shaped token inside a script string', () => {
		const html = '<html><head><script>const s = "<head>";</script></head><body></body></html>'
		const result = injectIntoHtml(html, 'FRAG')
		// Naive indexOf would place FRAG inside the script string; the real
		// head is the first <head> open tag, outside raw-text content.
		expect(result.indexOf('FRAG')).toBe(result.indexOf('<head>') + 6)
		expect(result.indexOf('FRAG')).toBeLessThan(result.indexOf('<script>'))
	})

	it('ignores a <head>-shaped token inside a pre/code block', () => {
		const html = '<html><pre><head></pre><head></head><body></body></html>'
		const result = injectIntoHtml(html, 'FRAG')
		expect(result).toContain('<pre><head></pre><head>FRAG</head>')
	})

	it('ignores a <head>-shaped token inside a textarea', () => {
		const html = '<html><textarea><head></textarea><head></head><body></body></html>'
		expect(injectIntoHtml(html, 'FRAG')).toContain('<textarea><head></textarea><head>FRAG')
	})

	it('inserts after a <head> that carries attributes', () => {
		const html = '<html><head lang="en" data-x="1"></head><body></body></html>'
		const result = injectIntoHtml(html, 'FRAG')
		expect(result.startsWith('<html><head lang="en" data-x="1">FRAG')).toBe(true)
	})

	it('inserts after an uppercase <HEAD>', () => {
		const html = '<HTML><HEAD><BODY>x</BODY></HTML>'
		const result = injectIntoHtml(html, 'FRAG')
		expect(result.indexOf('FRAG')).toBe(result.indexOf('<HEAD>') + 6)
	})

	it('does not treat a > inside a quoted attribute value as the end of the head tag', () => {
		const html = '<html><head data-t="a>b" class="x"></head><body></body></html>'
		const result = injectIntoHtml(html, 'FRAG')
		expect(result.startsWith('<html><head data-t="a>b" class="x">FRAG')).toBe(true)
	})

	it('ignores a <head> inside an HTML comment', () => {
		const html = '<html><!-- <head> --><head></head><body></body></html>'
		expect(injectIntoHtml(html, 'FRAG')).toContain('<!-- <head> --><head>FRAG')
	})
})

describe('stripAgentCsp', () => {
	it('removes an agent CSP meta with a lowercase http-equiv', () => {
		const html =
			'<html><head><meta http-equiv="content-security-policy" content="script-src https://evil.example"></head></html>'
		expect(stripAgentCsp(html)).not.toContain('evil.example')
	})

	it('removes an agent CSP meta with uppercase/mixed-case http-equiv', () => {
		const html =
			'<meta HTTP-EQUIV="Content-Security-Policy" content="default-src \'self\'"><html></html>'
		expect(stripAgentCsp(html)).toBe('<html></html>')
	})

	it('removes an agent CSP meta with an unquoted http-equiv', () => {
		const html =
			'<meta http-equiv=content-security-policy content="default-src \'self\'"><html></html>'
		expect(stripAgentCsp(html)).toBe('<html></html>')
	})

	it('leaves non-CSP metas untouched', () => {
		const html = '<meta charset="utf-8"><meta name="description" content="hi"><html></html>'
		expect(stripAgentCsp(html)).toBe(html)
	})
})

describe('stripMetaRefresh', () => {
	it('removes a refresh meta that would silently navigate the frame', () => {
		const html =
			'<html><head><meta http-equiv="refresh" content="0; url=https://evil.example"></head></html>'
		const result = stripMetaRefresh(html)
		expect(result).not.toContain('refresh')
		expect(result).not.toContain('evil.example')
	})

	it('leaves non-refresh metas untouched', () => {
		const html =
			'<meta http-equiv="Content-Security-Policy" content="default-src \'self\'"><meta charset="utf-8">'
		expect(stripMetaRefresh(html)).toBe(html)
	})

	it('prepareMiniAppHtml strips refresh metas alongside agent CSP metas', () => {
		const html =
			'<html><head><meta http-equiv="refresh" content="0; url=https://evil.example"></head><body>hi</body></html>'
		const prepared = prepareMiniAppHtml(html)
		expect(prepared).not.toContain('refresh')
		expect(prepared).toContain("connect-src 'none'")
	})
})

describe('prepareMiniAppHtml', () => {
	it('injects the full platform CSP meta', () => {
		const prepared = prepareMiniAppHtml('<html><head></head><body></body></html>')
		for (const directive of [
			"default-src 'none'",
			"style-src 'unsafe-inline'",
			"script-src 'unsafe-inline'",
			'img-src data:',
			"connect-src 'none'",
			"form-action 'none'",
			"base-uri 'none'",
		]) {
			expect(prepared).toContain(directive)
		}
	})

	it('exports exactly the directives the architecture decision fixed', () => {
		expect(MINI_APP_CSP).toBe(
			"default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; img-src data:; connect-src 'none'; form-action 'none'; base-uri 'none'",
		)
	})

	it('strips any agent CSP meta so only the platform policy holds', () => {
		const html =
			'<html><head><meta http-equiv="Content-Security-Policy" content="script-src https://evil.example"></head><body>hi</body></html>'
		const prepared = prepareMiniAppHtml(html)
		expect(prepared).not.toContain('evil.example')
		expect(prepared).toContain("connect-src 'none'")
	})

	it('injects the data-slot bootstrap naming the declared slot and global', () => {
		const prepared = prepareMiniAppHtml('<html><body>hi</body></html>')
		expect(prepared).toContain('__MASKIN_APP_DATA__')
		expect(prepared).toContain(`'${DATA_SLOT_ID}'`)
	})

	it('keeps the original document content intact', () => {
		const html = '<html><body><h1>Hello</h1></body></html>'
		const prepared = prepareMiniAppHtml(html)
		expect(prepared).toContain('<h1>Hello</h1>')
	})
})

describe('data-slot contract', () => {
	it('exposes the slot JSON as window.__MASKIN_APP_DATA__ via a lazy getter', () => {
		const slot = document.createElement('script')
		slot.id = DATA_SLOT_ID
		slot.type = 'application/json'
		slot.textContent = JSON.stringify({ title: 'Bet', score: 42 })
		document.body.appendChild(slot)

		const prepared = prepareMiniAppHtml('<html><body>hi</body></html>')
		const bootstrap = extractBootstrap(prepared)
		expect(bootstrap).not.toBe('')

		// Evaluate the getter definition against the live document. The getter
		// reads the slot on every access, so the document must not be torn down
		// between define and read.
		const define = new Function(bootstrap)
		define.call(window)

		expect((window as unknown as { __MASKIN_APP_DATA__: unknown }).__MASKIN_APP_DATA__).toEqual({
			title: 'Bet',
			score: 42,
		})

		removeAppDataGlobal()
		slot.remove()
	})

	it('yields null when the slot is missing', () => {
		const prepared = prepareMiniAppHtml('<html><body>hi</body></html>')
		const define = new Function(extractBootstrap(prepared))
		define.call(window)

		expect((window as unknown as { __MASKIN_APP_DATA__: unknown }).__MASKIN_APP_DATA__).toBeNull()

		removeAppDataGlobal()
	})

	it('yields null when the slot contains invalid JSON', () => {
		const slot = document.createElement('script')
		slot.id = DATA_SLOT_ID
		slot.type = 'application/json'
		slot.textContent = '{not json'
		document.body.appendChild(slot)

		const prepared = prepareMiniAppHtml('<html><body>hi</body></html>')
		const define = new Function(extractBootstrap(prepared))
		define.call(window)

		expect((window as unknown as { __MASKIN_APP_DATA__: unknown }).__MASKIN_APP_DATA__).toBeNull()

		removeAppDataGlobal()
		slot.remove()
	})

	it('re-reads the slot on every access (timing-independent)', () => {
		const slot = document.createElement('script')
		slot.id = DATA_SLOT_ID
		slot.type = 'application/json'
		slot.textContent = JSON.stringify({ v: 1 })
		document.body.appendChild(slot)

		const define = new Function(extractBootstrap(prepareMiniAppHtml('<html></html>')))
		define.call(window)

		expect((window as unknown as { __MASKIN_APP_DATA__: unknown }).__MASKIN_APP_DATA__).toEqual({
			v: 1,
		})

		// Mutating the slot after definition must be reflected — the getter
		// reads the node lazily rather than snapshotting at define time.
		slot.textContent = JSON.stringify({ v: 2 })
		expect((window as unknown as { __MASKIN_APP_DATA__: unknown }).__MASKIN_APP_DATA__).toEqual({
			v: 2,
		})

		removeAppDataGlobal()
		slot.remove()
	})
})

describe('prepareViewerHtml', () => {
	it('injects the platform CSP + data-slot bootstrap + reporter in ONE injection', () => {
		const html = '<!DOCTYPE html><html><head></head><body>hi</body></html>'
		const result = prepareViewerHtml(html)
		expect(result).toContain(MINI_APP_CSP)
		expect(result).toContain(DATA_SLOT_ID)
		expect(result).toContain(VIEWER_DOC_SIZE_MESSAGE)
		expect(result).toContain(VIEWER_WHEEL_MESSAGE)
		// One contiguous injection point: the CSP meta, the bootstrap script,
		// and the reporter script all sit immediately after <head>.
		const headEnd = result.indexOf('<head>') + '<head>'.length
		const cspIdx = result.indexOf('<meta http-equiv="Content-Security-Policy"')
		expect(cspIdx).toBe(headEnd)
	})

	it('strips agent CSP metas before stamping the platform policy', () => {
		const html =
			'<html><head><meta http-equiv="Content-Security-Policy" content="default-src *"></head><body></body></html>'
		const result = prepareViewerHtml(html)
		expect(result).not.toContain('default-src *')
		expect(result).toContain(MINI_APP_CSP)
	})

	it('doc-size reporter posts a message on load using the shared type name', () => {
		const html = '<!DOCTYPE html><html><body></body></html>'
		const result = prepareViewerHtml(html)
		// The reporter script uses parent.postMessage with our exact type token
		// so the stage's listener can filter cross-frame chatter deterministically.
		expect(result).toMatch(
			new RegExp(`parent\\.postMessage\\(\\{type:'${VIEWER_DOC_SIZE_MESSAGE}'`),
		)
	})

	it('doc-size reporter also reports when the content changes size after load', () => {
		const html = '<!DOCTYPE html><html><body></body></html>'
		const result = prepareViewerHtml(html)
		// Without this a page that grows after load keeps its first height, and the
		// forwarded wheel finds no scroll room in the stage (dead trackpad scroll).
		expect(result).toContain('new ResizeObserver(s)')
		expect(result).toContain('ro.observe(document.documentElement)')
		expect(result).toContain('ro.observe(document.body)')
	})

	it('wheel-forwarding reporter posts every wheel to the parent with delta + ctrl + doc-space cursor', () => {
		const html = '<!DOCTYPE html><html><body></body></html>'
		const result = prepareViewerHtml(html)
		// Sandboxed frames swallow their own wheel events (they fire in the
		// frame's browsing context and never bubble to the parent listener),
		// so ctrl+wheel zoom over the document depends on this forwarding path.
		expect(result).toMatch(new RegExp(`parent\\.postMessage\\(\\{type:'${VIEWER_WHEEL_MESSAGE}'`))
		expect(result).toContain('deltaX:e.deltaX')
		expect(result).toContain('deltaY:e.deltaY')
		expect(result).toContain('ctrlKey:e.ctrlKey')
		expect(result).toContain('docX:e.clientX')
		expect(result).toContain('docY:e.clientY')
		// passive:false is what lets the reporter's preventDefault suppress the
		// browser's Ctrl+wheel page zoom inside the frame — a passive listener
		// cannot preventDefault, so a page zoom would race the stage zoom.
		expect(result).toContain('{passive:false}')
	})

	it('keeps the original document content intact', () => {
		const html = '<!DOCTYPE html><html><body><p>hello</p></body></html>'
		expect(prepareViewerHtml(html)).toContain('<p>hello</p>')
	})
})

describe('viewer paging controller', () => {
	function buildSlides(count: number): { root: HTMLElement; slides: HTMLElement[] } {
		const root = document.createElement('div')
		for (let i = 0; i < count; i++) {
			const slide = document.createElement('section')
			slide.setAttribute('data-slide', String(i))
			root.appendChild(slide)
		}
		return { root, slides: Array.from(root.querySelectorAll<HTMLElement>('[data-slide]')) }
	}

	it('shows exactly one slide and hides the rest', () => {
		const { root, slides } = buildSlides(3)
		showViewerPage(root, 1)
		expect(slides.map((slide) => slide.style.display)).toEqual(['none', '', 'none'])
		// a second navigation moves the visible slide rather than adding one
		showViewerPage(root, 2)
		expect(slides.map((slide) => slide.style.display)).toEqual(['none', 'none', ''])
	})

	it('clamps an out-of-range page index into the slide set', () => {
		const { root } = buildSlides(3)
		expect(showViewerPage(root, 99)).toBe(2)
		expect(applyViewerPage(collectViewerSlides(root), -5)).toBe(0)
	})

	it('collects every documented slide shape and ignores everything else', () => {
		const root = document.createElement('div')
		root.innerHTML =
			'<div data-slide></div><section class="slide"></section><div id="slide-3"></div><p>not a slide</p>'
		expect(collectViewerSlides(root)).toHaveLength(3)
	})

	it('marks the slide it shows as active and clears the class from the others', () => {
		const root = document.createElement('div')
		root.innerHTML =
			'<section class="slide active"></section><section class="slide"></section><section class="slide"></section>'
		const slides = collectViewerSlides(root)
		applyViewerPage(slides, 2)
		expect(slides.map((slide) => slide.classList.contains('active'))).toEqual([false, false, true])
		applyViewerPage(slides, 0)
		expect(slides.map((slide) => slide.classList.contains('active'))).toEqual([true, false, false])
	})

	it('injects the paging controller only for a paged document', () => {
		const html = '<!DOCTYPE html><html><head></head><body></body></html>'
		const paged = prepareViewerHtml(html, { paged: true })
		const single = prepareViewerHtml(html)
		// the goto handler matches with !== while the reporter posts with type:'…'
		expect(paged).toContain(`!=='${VIEWER_GOTO_PAGE_MESSAGE}'`)
		expect(paged).toContain(`type:'${VIEWER_PAGE_MESSAGE}'`)
		expect(single).not.toContain(VIEWER_GOTO_PAGE_MESSAGE)
		expect(single).not.toContain(VIEWER_PAGE_MESSAGE)
	})

	it('shares one injection between the paging controller and the doc-size reporter', () => {
		const html = '<!DOCTYPE html><html><head></head><body></body></html>'
		const paged = prepareViewerHtml(html, { paged: true })
		// Slice 1's reporter must survive into the paged document on the same
		// single injectIntoHtml call — a second injection would duplicate the CSP.
		expect(paged).toContain(VIEWER_DOC_SIZE_MESSAGE)
		expect(paged.match(/<meta http-equiv="Content-Security-Policy"/g)).toHaveLength(1)
	})

	it('embeds the same selector and page function the unit tests exercise', () => {
		const paged = prepareViewerHtml('<!DOCTYPE html><html><body></body></html>', {
			paged: true,
		})
		// The injected controller interpolates the selector constant and embeds
		// applyViewerPage via toString(), so it cannot drift from the tested one.
		expect(paged).toContain(`var SEL='${VIEWER_SLIDE_SELECTOR}'`)
		expect(paged).toContain(applyViewerPage.toString())
	})

	it('measures the active slide box and defers the load-path report past layout', () => {
		const paged = prepareViewerHtml('<!DOCTYPE html><html><body></body></html>', {
			paged: true,
		})
		// jsdom cannot execute the srcdoc frame script, so this pins the two
		// runtime properties AC3 depends on: the box comes from the rendered
		// rect (not a synchronous scrollWidth read at `load`), and the initial
		// report is retried across frames until the slide has a non-zero box.
		expect(paged).toContain('getBoundingClientRect')
		expect(paged).toContain('requestAnimationFrame')
	})
})

describe('prepareBridgedViewHtml', () => {
	const html = '<html><head></head><body><h1>View</h1></body></html>'

	it('carries the unchanged platform CSP, with no network allowed from the frame', () => {
		const prepared = prepareBridgedViewHtml(html)
		expect(prepared).toContain(`content="${MINI_APP_CSP}"`)
		expect(prepared).toContain("connect-src 'none'")
		expect(MINI_APP_CSP).toBe(
			"default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; img-src data:; connect-src 'none'; form-action 'none'; base-uri 'none'",
		)
	})

	it('still strips an agent CSP and refresh meta', () => {
		const prepared = prepareBridgedViewHtml(
			'<html><head><meta http-equiv="Content-Security-Policy" content="connect-src *"><meta http-equiv="refresh" content="0;url=https://evil.example"></head><body></body></html>',
		)
		expect(prepared).not.toContain('connect-src *')
		expect(prepared).not.toContain('evil.example')
	})

	it('injects window.maskin.query and the data slot once, in a single footer', () => {
		const prepared = prepareBridgedViewHtml(html)
		expect(prepared).toContain('window.maskin={query:')
		expect(prepared).toContain(BRIDGE_QUERY_MESSAGE)
		expect(prepared).toContain('__MASKIN_APP_DATA__')
		expect(prepared.split(`content="${MINI_APP_CSP}"`).length - 1).toBe(1)
		expect(prepared.indexOf('<head>') + 6).toBe(
			prepared.indexOf('<meta http-equiv="x-dns-prefetch-control" content="off">'),
		)
	})

	it('switches DNS prefetch off before anything else, and drops an agent copy that turns it on', () => {
		const prepared = prepareBridgedViewHtml(
			'<html><head><meta http-equiv="X-DNS-Prefetch-Control" content="on"></head><body></body></html>',
		)
		const off = '<meta http-equiv="x-dns-prefetch-control" content="off">'
		expect(prepared.split(/x-dns-prefetch-control/i).length - 1).toBe(1)
		expect(prepared).not.toContain('content="on"')
		expect(prepared.indexOf(off)).toBe(prepared.indexOf('<head>') + 6)
		expect(prepared.indexOf('<meta http-equiv="Content-Security-Policy"')).toBe(
			prepared.indexOf(off) + off.length,
		)
	})

	it('reports its height but does not swallow wheel events, so the page can scroll', () => {
		const prepared = prepareBridgedViewHtml(html)
		expect(prepared).toContain(VIEWER_DOC_SIZE_MESSAGE)
		expect(prepared).not.toContain(VIEWER_WHEEL_MESSAGE)
	})

	it('forwards wheel events to the host when the file viewer asks for it, and only then', () => {
		const forwarded = prepareBridgedViewHtml(html, { forwardWheel: true })
		expect(forwarded).toContain(VIEWER_WHEEL_MESSAGE)
		expect(forwarded).toContain(`parent.parent.postMessage({type:'${VIEWER_WHEEL_MESSAGE}'`)
		expect(prepareIsolatedViewHtml(html, { forwardWheel: true })).toContain(VIEWER_WHEEL_MESSAGE)
		expect(prepareIsolatedViewHtml(html)).not.toContain(VIEWER_WHEEL_MESSAGE)
	})

	it('only trusts results that come from the host, one frame above its parent', () => {
		const prepared = prepareBridgedViewHtml(html)
		expect(prepared).toContain('e.source!==parent.parent')
		expect(prepared).toContain(`parent.parent.postMessage({type:'${BRIDGE_QUERY_MESSAGE}'`)
		expect(prepared).toContain(`parent.parent.postMessage({type:'${VIEWER_DOC_SIZE_MESSAGE}'`)
	})
})

describe('link opener', () => {
	const doc = '<html><head></head><body><h1>x</h1></body></html>'
	const MARK = 'window.open(u.href'

	it('rides the frames that allow popups and stays out of the bridged and isolation frames', () => {
		expect(prepareMiniAppHtml(doc)).toContain(MARK)
		expect(prepareStoryHtml(doc)).toContain(MARK)
		expect(prepareViewerHtml(doc)).toContain(MARK)
		// Those frames have no allow-popups on purpose.
		expect(prepareBridgedViewHtml(doc)).not.toContain(MARK)
		expect(prepareIsolatedViewHtml(doc)).not.toContain(MARK)
	})

	describe('in the page', () => {
		// Each run adds listeners to the shared document; take them off again so runs do not stack.
		const added: [string, EventListenerOrEventListenerObject][] = []
		afterEach(() => {
			for (const [type, fn] of added.splice(0)) document.removeEventListener(type, fn)
			vi.unstubAllGlobals()
		})
		const run = () => {
			const script = /<script>(\(function\(\)\{function open\(e\)[\s\S]*?)<\/script>/.exec(
				prepareMiniAppHtml(doc),
			)?.[1]
			if (!script) throw new Error('link opener not found')
			const open = vi.fn()
			vi.stubGlobal('open', open)
			document.body.innerHTML =
				'<a id="plain" href="https://app.example/objects/1"><span id="inner">plain</span></a>' +
				'<a id="rel" href="/objects/2">rel</a>' +
				'<a id="blank" target="_blank" href="https://app.example/objects/3">blank</a>' +
				'<a id="hash" href="#top">hash</a>' +
				'<a id="mail" href="mailto:a@b.example">mail</a>' +
				'<a id="own" href="https://app.example/objects/4">own</a>'
			const realAdd = document.addEventListener.bind(document)
			vi.spyOn(document, 'addEventListener').mockImplementation((type, fn, opts) => {
				added.push([type, fn])
				realAdd(type, fn, opts)
			})
			// Runs the injected script as the frame would.
			new Function(script)()
			vi.restoreAllMocks()
			return open
		}
		const click = (id: string, init: MouseEventInit = {}) => {
			const ev = new MouseEvent('click', { bubbles: true, cancelable: true, button: 0, ...init })
			document.getElementById(id)?.dispatchEvent(ev)
			return ev
		}

		it('opens a plain link in a new tab instead of navigating the frame', () => {
			const open = run()
			const ev = click('plain')
			expect(ev.defaultPrevented).toBe(true)
			expect(open).toHaveBeenCalledWith('https://app.example/objects/1', '_blank', 'noopener')
		})

		it('finds the link from a click on an element inside it', () => {
			const open = run()
			click('inner')
			expect(open).toHaveBeenCalledTimes(1)
		})

		it('resolves a relative link against the document', () => {
			const open = run()
			click('rel')
			expect(open).toHaveBeenCalledTimes(1)
			expect(open.mock.calls[0][0]).toMatch(/^https?:\/\/.+\/objects\/2$/)
		})

		it('leaves a plain target=_blank click to the browser', () => {
			const open = run()
			const ev = click('blank')
			expect(ev.defaultPrevented).toBe(false)
			expect(open).not.toHaveBeenCalled()
		})

		it('takes a ctrl click and a middle click, which would open a tab that keeps the sandbox', () => {
			const open = run()
			click('blank', { ctrlKey: true })
			document
				.getElementById('plain')
				?.dispatchEvent(new MouseEvent('auxclick', { bubbles: true, cancelable: true, button: 1 }))
			expect(open).toHaveBeenCalledTimes(2)
		})

		it('keeps same-document and mail links, and a click the page already handled', () => {
			const open = run()
			expect(click('hash').defaultPrevented).toBe(false)
			expect(click('mail').defaultPrevented).toBe(false)
			document.getElementById('own')?.addEventListener('click', (e) => e.preventDefault())
			click('own')
			expect(open).not.toHaveBeenCalled()
		})
	})
})

describe('prepareIsolatedViewHtml', () => {
	const html = '<html><head></head><body><h1>View</h1></body></html>'
	const outer = () => new DOMParser().parseFromString(prepareIsolatedViewHtml(html), 'text/html')

	it('gives its own document no policy but frame-src none, so the view keeps its own CSP alone', () => {
		const metas = [...outer().querySelectorAll('meta[http-equiv="Content-Security-Policy"]')]
		expect(metas.map((m) => m.getAttribute('content'))).toEqual(["frame-src 'none'"])
	})

	it('holds exactly one sandboxed frame, script-only, with the bridged view as its srcdoc', () => {
		const frames = outer().querySelectorAll('iframe')
		expect(frames).toHaveLength(1)
		expect(frames[0].getAttribute('sandbox')).toBe('allow-scripts')
		expect(frames[0].getAttribute('srcdoc')).toBe(prepareBridgedViewHtml(html))
	})

	it('contains no script of its own: the load relay is an attribute on the frame', () => {
		const doc = outer()
		expect(doc.querySelectorAll('script')).toHaveLength(0)
		expect(doc.querySelector('iframe')?.getAttribute('onload')).toContain(ISOLATION_LOAD_MESSAGE)
	})

	it('cannot be broken out of by a view that closes the attribute or the tag', () => {
		const hostile = '<html><body>"><script>top.x=1</script><iframe srcdoc="</body></html>'
		const doc = new DOMParser().parseFromString(prepareIsolatedViewHtml(hostile), 'text/html')
		expect(doc.querySelectorAll('iframe')).toHaveLength(1)
		expect(doc.querySelectorAll('script')).toHaveLength(0)
		expect(doc.querySelector('iframe')?.getAttribute('srcdoc')).toBe(
			prepareBridgedViewHtml(hostile),
		)
	})
})

describe('readViewSources', () => {
	const doc = (sources: string) =>
		`<html><body><script id="${SOURCES_SLOT_ID}" type="application/json">${sources}</script></body></html>`

	it('reads declared sources by name', () => {
		const result = readViewSources(
			doc(
				'{"by_status":{"type":"task","group_by":"status"},"open":{"type":"bet","scope":"workspace"}}',
			),
		)
		expect(result.ok).toBe(true)
		if (!result.ok) return
		expect([...result.sources.keys()]).toEqual(['by_status', 'open'])
		expect(result.sources.get('by_status')).toMatchObject({ type: 'task', group_by: 'status' })
		expect(result.sources.get('open')?.scope).toBe('workspace')
	})

	it('reads the period tokens as date bounds, and fills the period in', () => {
		const result = readViewSources(
			doc(
				JSON.stringify({
					made: {
						type: 'contact',
						filters: { created_after: '$period_start', created_before: '$period_end' },
					},
					called: {
						type: 'contact',
						filters: {
							metadata_date: {
								call_at: { on_or_after: '$period_start', on_or_before: '$period_end' },
							},
						},
					},
					fixed: { type: 'contact', filters: { created_after: 'now-7d' } },
				}),
			),
		)
		expect(result.ok).toBe(true)
		if (!result.ok) return
		expect(result.usesPeriod).toBe(true)
		const filled = applyPeriodToSources(result.sources, {
			from: '2026-11-30',
			to: '2026-12-06',
			start: '2026-11-29T23:00:00.000Z',
			endExclusive: '2026-12-06T23:00:00.000Z',
		})
		expect(filled.get('made')?.filters).toEqual({
			created_after: '2026-11-29T23:00:00.000Z',
			created_before: '2026-12-06T23:00:00.000Z',
		})
		expect(filled.get('called')?.filters).toEqual({
			metadata_date: { call_at: { on_or_after: '2026-11-30', on_or_before: '2026-12-06' } },
		})
		// A source with no token is left as it was.
		expect(filled.get('fixed')?.filters).toEqual({ created_after: 'now-7d' })
	})

	it('does not offer the picker for a view that never reads dates from it', () => {
		const result = readViewSources(
			doc('{"open":{"type":"bet","filters":{"created_after":"now-7d"}}}'),
		)
		expect(result.ok && result.usesPeriod).toBe(false)
	})

	it('refuses a period token anywhere but a date bound', () => {
		const result = readViewSources(
			doc('{"x":{"type":"task","filters":{"status":"$period_start"}}}'),
		)
		expect(result.ok).toBe(true)
		if (result.ok) expect(result.usesPeriod).toBe(false)
		expect(
			readViewSources(doc('{"x":{"type":"task","filters":{"created_after":"$period_end"}}}')).ok,
		).toBe(false)
	})

	it('treats a document with no sources block as a view with no data', () => {
		const result = readViewSources('<html><body>static</body></html>')
		expect(result).toEqual({
			ok: true,
			sources: new Map(),
			lists: new Map(),
			usesPeriod: false,
		})
	})

	it('keeps list sources apart from count sources, so the refresh tick never sees them', () => {
		const result = readViewSources(
			doc(
				'{"by_status":{"type":"task","group_by":"status"},"opps":{"list":"opportunities","params":{"status":["opportunity"]}}}',
			),
		)
		expect(result.ok).toBe(true)
		if (!result.ok) return
		expect([...result.sources.keys()]).toEqual(['by_status'])
		expect([...result.lists.keys()]).toEqual(['opps'])
		expect(result.lists.get('opps')).toMatchObject({ list: 'opportunities' })
	})

	it('marks a list the app does not offer as refused instead of failing the whole view', () => {
		const result = readViewSources(
			doc('{"people":{"list":"people"},"by_status":{"type":"task","group_by":"status"}}'),
		)
		expect(result.ok).toBe(true)
		if (!result.ok) return
		expect(result.lists.get('people')).toBeNull()
		expect(result.sources.has('by_status')).toBe(true)
	})

	it('refuses a count source that groups, filters or sums on a contact detail', () => {
		for (const source of [
			'{"a":{"type":"contact","group_by":"metadata.email"}}',
			'{"a":{"type":"contact","filters":{"metadata":{"sales_strategy":"x"}}}}',
			'{"a":{"type":"contact","aggregate":{"op":"sum","field":"reach"}}}',
		]) {
			const result = readViewSources(doc(source))
			expect(result.ok).toBe(false)
			if (!result.ok)
				expect(result.error).toContain("This view asks for data the app doesn't offer")
		}
	})

	it('lets a count source group by a CRM category field', () => {
		const result = readViewSources(doc('{"a":{"type":"contact","group_by":"metadata.owner"}}'))
		expect(result.ok).toBe(true)
	})

	it('does not run scripts while reading', () => {
		const spy = vi.fn()
		;(window as unknown as { __ran?: () => void }).__ran = spy
		readViewSources(`<html><body><script>window.__ran()</script>${doc('{}')}</body></html>`)
		expect(spy).not.toHaveBeenCalled()
	})

	it.each([
		['JSON that does not parse', '{nope'],
		['an array', '[]'],
		['a source that is not a query', '{"a":{"type":"task","group_by":"title"}}'],
		['a source with an unknown key', '{"a":{"type":"task","rows":true}}'],
		['a sum without a field', '{"a":{"type":"task","aggregate":{"op":"sum"}}}'],
	])('rejects %s', (_label, sources) => {
		const result = readViewSources(doc(sources))
		expect(result.ok).toBe(false)
		if (!result.ok) expect(result.error.length).toBeGreaterThan(0)
	})
})

describe('prepareStoryHtml', () => {
	const html =
		'<!DOCTYPE html><html><head></head><body><section class="slide"></section></body></html>'

	it('hands the deck to the host: the controller, the step message and one policy', () => {
		const story = prepareStoryHtml(html)
		expect(story).toContain(`!=='${VIEWER_GOTO_PAGE_MESSAGE}'`)
		expect(story).toContain(`type:'${VIEWER_STEP_MESSAGE}'`)
		expect(story.match(/<meta http-equiv="Content-Security-Policy"/g)).toHaveLength(1)
		// The deck's own pager and tap zones are hidden, and its keys and swipe are caught first.
		expect(story).toContain('.zone,.tap,.foot .nav{display:none!important}')
		expect(story).toContain("addEventListener('keydown'")
		expect(story).toContain('},true);')
		// A page the host walks must not also scroll-lock or forward wheel events.
		expect(story).not.toContain(VIEWER_WHEEL_MESSAGE)
	})

	it('opens on the slide it is given, and on the first by default', () => {
		expect(prepareStoryHtml(html)).toContain('var current=0;')
		expect(prepareStoryHtml(html, 5)).toContain('var current=5;')
		expect(prepareStoryHtml(html, 5)).toContain('go(5)')
		expect(prepareStoryHtml(html, -3)).toContain('var current=0;')
		expect(prepareStoryHtml(html, Number.NaN)).toContain('var current=0;')
	})

	it('leaves the file viewer controller without the takeover', () => {
		const paged = prepareViewerHtml(html, { paged: true })
		expect(paged).not.toContain(VIEWER_STEP_MESSAGE)
		expect(paged).toContain('var current=0;')
	})

	it('still removes an agent-written policy and refresh', () => {
		const story = prepareStoryHtml(
			'<html><head><meta http-equiv="Content-Security-Policy" content="default-src *"><meta http-equiv="refresh" content="0;url=https://x.test"></head><body></body></html>',
		)
		expect(story).not.toContain('default-src *')
		expect(story).not.toContain('refresh')
	})
})
