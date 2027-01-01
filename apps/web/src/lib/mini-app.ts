// Platform-owned security + data seam for rendered mini-app HTML (text/html
// files shown in the viewer). The architecture decision (2026-08-10) fixes:
//   - keep the sandboxed iframe (`sandbox="allow-scripts"`, null origin)
//   - deliver an immutable CSP the frame's own JS cannot relax
//   - expose `<script id="maskin-state" type="application/json">` (the build-time
//     data slot) as `window.__MASKIN_APP_DATA__`
//
// There is no raw-HTML HTTP serve path today — file bytes come back as JSON
// (`apps/dev/src/routes/files.ts`) and the viewer materialises the document via
// `srcdoc`. So the platform CSP is injected here, at the point the document is
// actually created, after stripping any agent-authored CSP meta. `connect-src
// 'none'` is the v1 static-app egress lock for resource/fetch-class connections
// (fetch, XHR, WebSocket, beacon, form submission, external images/scripts).
// Scripted self-navigation (`location.href = ...`) is NOT governed by any CSP
// directive in Chromium, so it remains possible — closing that channel is v2
// work (a real origin + Fetch Metadata / bridge). `stripMetaRefresh` removes
// the one silent, code-free navigation channel a static document can use. Agent
// CSP metas that slip through the strip can only add restrictions, never relax
// ours — browsers enforce every CSP meta in the document.
//
// Live data: the file viewer is now a second host of the data bridge (see the bridge
// section below). It puts live rows, projected to a
// fixed set of fields, in the frame after the user clicks Refresh. The frame's navigation
// reset is a tripwire, not protection: the request has already left by the time a second
// load is seen, and no CSP directive covers it. The controls that matter are what the
// host answers (only after a click, only contract fields).

import { type DataQuerySpec, dataQuerySpecSchema } from '@maskin/shared'
import { DESIGN_FRAME_SCRIPT } from './design-mode'
import {
	LIST_REFUSED_MESSAGE,
	type ListSourceEntry,
	deniedCountKey,
	isListDeclaration,
	parseListSource,
} from './view-lists'

export const MINI_APP_CSP = [
	"default-src 'none'",
	"style-src 'unsafe-inline'",
	"script-src 'unsafe-inline'",
	'img-src data:',
	"connect-src 'none'",
	"form-action 'none'",
	"base-uri 'none'",
].join('; ')

export const DATA_SLOT_ID = 'maskin-state'
export const APP_DATA_GLOBAL = '__MASKIN_APP_DATA__'

const CSP_META = `<meta http-equiv="Content-Security-Policy" content="${MINI_APP_CSP}">`

// Reads the declared data slot on every access and exposes it as
// window.__MASKIN_APP_DATA__. The getter makes the contract timing-independent
// (the slot node may sit anywhere in the document) and is the exact seam a
// future dynamic bridge reuses: v2 swaps this getter's population source
// without touching the app-facing global. Missing/invalid data yields null.
const DATA_SLOT_BOOTSTRAP = `<script>Object.defineProperty(window,'${APP_DATA_GLOBAL}',{configurable:true,get:function(){var n=document.getElementById('${DATA_SLOT_ID}');if(!n)return null;try{return JSON.parse(n.textContent||'{}')}catch(e){return null}}});</script>`

// Opens a plain link in a new tab. The frames that run this have no origin and no same-origin
// access, so a link without target=_blank navigates the frame itself and the page it loads
// (the app, a customer site) runs without storage and shows blank. A new tab escapes the sandbox
// (allow-popups-to-escape-sandbox) and loads as a normal page. It reads the click in the bubble
// phase, so a deck that handles its own click first (and calls preventDefault) is left alone, and
// it takes the middle click too, since a modifier or middle click opens a tab that keeps the
// sandbox. Same-document links (#id) and other schemes (mailto, tel) keep their default. A link
// that already has target=_blank is left to the browser. Not injected into the isolation frame,
// which has no allow-popups on purpose (see the isolation frame below).
const LINK_OPENER = `<script>(function(){function open(e){if(e.defaultPrevented||e.button>1)return;var a=e.target&&e.target.closest?e.target.closest('a[href]'):null;if(!a)return;var h=a.getAttribute('href')||'';if(h.charAt(0)==='#')return;var u;try{u=new URL(h,document.baseURI)}catch(x){return}if(u.protocol!=='http:'&&u.protocol!=='https:')return;if((a.getAttribute('target')||'').toLowerCase()==='_blank'&&!e.ctrlKey&&!e.metaKey&&!e.shiftKey&&e.button===0)return;e.preventDefault();window.open(u.href,'_blank','noopener')}document.addEventListener('click',open);document.addEventListener('auxclick',open)})();</script>`

// Advances past the tag that starts at `start` (which points at `<`), returning
// the index just past its closing `>`. A `>` inside a quoted attribute value is
// part of the value, not the end of the tag.
function tagEnd(html: string, start: number): number {
	let i = start + 1
	let quote: string | null = null
	while (i < html.length) {
		const ch = html[i]
		if (quote) {
			if (ch === quote) quote = null
		} else if (ch === '"' || ch === "'") {
			quote = ch
		} else if (ch === '>') {
			return i + 1
		}
		i += 1
	}
	return -1
}

// Raw-text/RCDATA elements, plus blocks whose content is usually shown or
// parsed verbatim (pre/code) and inert containers (template): a `<head>`-shaped
// token inside any of these is text, not the document's real head.
const NON_ELIGIBLE = /^(script|style|textarea|title|pre|code|template)$/i
const OPEN_TAG_RE = /^<([a-zA-Z][a-zA-Z0-9-]*)(?=[\s/>])/
const DOCTYPE_RE = /^<!doctype(?=[\s>])/i

interface Token {
	kind: 'open' | 'decl'
	name: string
	start: number
	end: number
}

// Byte-preserving walk over the document that yields the first token matching
// `pred`, skipping comment/CDATA spans and the bodies of raw-text elements so a
// `<head>` inside a script string or code block is never mistaken for a tag.
function firstToken(html: string, pred: (t: Token) => boolean): Token | null {
	let i = 0
	while (i < html.length) {
		const lt = html.indexOf('<', i)
		if (lt === -1) return null
		const rest = html.slice(lt)
		if (rest.startsWith('<!--')) {
			const close = html.indexOf('-->', lt + 4)
			if (close === -1) return null
			i = close + 3
			continue
		}
		if (rest.startsWith('<![CDATA[')) {
			const close = html.indexOf(']]>', lt + 9)
			if (close === -1) return null
			i = close + 3
			continue
		}
		const open = OPEN_TAG_RE.exec(rest)
		if (open) {
			const name = open[1].toLowerCase()
			if (NON_ELIGIBLE.test(name)) {
				const openEnd = tagEnd(html, lt)
				if (openEnd === -1) return null
				const closeRe = new RegExp(`</${name}\\s*>`, 'i')
				const close = closeRe.exec(html.slice(openEnd))
				if (!close) return null
				i = openEnd + close.index + close[0].length
				continue
			}
			const end = tagEnd(html, lt)
			if (end === -1) return null
			const token: Token = { kind: 'open', name, start: lt, end }
			if (pred(token)) return token
			i = end
			continue
		}
		const decl = DOCTYPE_RE.exec(rest)
		if (decl) {
			const end = tagEnd(html, lt)
			if (end === -1) return null
			const token: Token = { kind: 'decl', name: '!doctype', start: lt, end }
			if (pred(token)) return token
			i = end
			continue
		}
		i = lt + 1
	}
	return null
}

// Inserts a fragment into a document, preferring a real <head> open tag (any
// casing, with or without attributes), then after the doctype declaration, then
// before <body>, else prepends — so the fragment never precedes a <!DOCTYPE>
// declaration. Shared by the annotation-listener injection and the mini-app
// header injection. Placement is a scan, not a substring search: a `<head>`
// token inside a script string, RCDATA element, or code block is text, and
// inserting into it would leave the injected tags inert or corrupt the
// document.
export function injectIntoHtml(html: string, fragment: string): string {
	const head = firstToken(html, (t) => t.kind === 'open' && t.name === 'head')
	if (head) return html.slice(0, head.end) + fragment + html.slice(head.end)
	const doctype = firstToken(html, (t) => t.kind === 'decl' && t.name === '!doctype')
	if (doctype) return html.slice(0, doctype.end) + fragment + html.slice(doctype.end)
	const body = firstToken(html, (t) => t.kind === 'open' && t.name === 'body')
	if (body) return html.slice(0, body.start) + fragment + html.slice(body.start)
	return fragment + html
}

// Removes any agent-authored CSP <meta> so the platform owns the policy. The
// regex tolerates whitespace, mixed case, and quoted/unquoted http-equiv.
const CSP_META_RE = /<meta\b[^>]*\bhttp-equiv\s*=\s*["']?content-security-policy["']?[^>]*>/gi
export function stripAgentCsp(html: string): string {
	return html.replace(CSP_META_RE, '')
}

// Removes any `<meta http-equiv="refresh">`. A refresh meta is the one silent,
// code-free navigation channel a static document can use (browsers honour it
// without script); stripping it keeps the v1 egress story honest. Scripted
// self-navigation is documented as a v1 limitation in the header comment.
const META_REFRESH_RE = /<meta\b[^>]*\bhttp-equiv\s*=\s*["']?refresh["']?[^>]*>/gi
export function stripMetaRefresh(html: string): string {
	return html.replace(META_REFRESH_RE, '')
}

// Switches DNS prefetch off for a document. Chromium honours this meta and the host lookups it
// stops are another way to carry data in a hostname. An agent-authored copy is removed first,
// so a later "on" cannot undo ours.
const DNS_PREFETCH_OFF_META = '<meta http-equiv="x-dns-prefetch-control" content="off">'
const DNS_PREFETCH_META_RE =
	/<meta\b[^>]*\bhttp-equiv\s*=\s*["']?x-dns-prefetch-control["']?[^>]*>/gi
export function stripDnsPrefetchControl(html: string): string {
	return html.replace(DNS_PREFETCH_META_RE, '')
}

// Platform footer for a mini-app document: platform CSP meta + data-slot
// bootstrap. Scoped to the HTML render paths in the viewer — non-HTML file
// types never touch this. Agent CSP metas are stripped first, then refresh
// metas, then the platform footer is placed by the byte-preserving scan.
export function prepareMiniAppHtml(html: string): string {
	const scrubbed = stripMetaRefresh(stripAgentCsp(html))
	return injectIntoHtml(scrubbed, CSP_META + DATA_SLOT_BOOTSTRAP + LINK_OPENER)
}

// postMessage type the viewer stage listens for to learn the natural document
// dimensions of the sandboxed iframe. Payload is the frame's
// `documentElement.scrollWidth/scrollHeight` at load + on resize.
export const VIEWER_DOC_SIZE_MESSAGE = 'maskin:viewer:doc-size'

// postMessage type the viewer stage listens for to receive wheel events that
// fired inside the sandboxed iframe. Sandboxed iframes swallow their own wheel
// events — they never bubble to the parent listener — so without forwarding,
// ctrl+wheel zoom and plain-scroll pan are dead wherever a user actually
// points (the document itself). Payload carries the deltas, the ctrl flag,
// and the cursor in the iframe's own document coordinate space (unscaled).
export const VIEWER_WHEEL_MESSAGE = 'maskin:viewer:wheel'

// One-line reporter script injected into the same platform footer as the CSP
// and data-slot bootstrap, so `prepareViewerHtml` still passes through a
// single `injectIntoHtml` call. Runs inside the sandboxed frame (null origin,
// no allow-same-origin) and posts to `window.parent` with `targetOrigin: '*'`
// because the frame has no origin of its own. The stage validates the source
// against its own iframe reference (`event.source === iframeRef.contentWindow`)
// before trusting either payload.
//
// Two responsibilities:
//   1. Report the natural document size on load, on resize and whenever the
//      content grows or shrinks, so the stage can compute fit-to-screen against
//      the frame's real dimensions. A page that draws after load (a view that
//      renders data, an edited element) would otherwise leave the frame at its
//      first height, and the wheel forwarding below would have nowhere to scroll.
//   2. Forward every wheel event to the parent, always calling
//      preventDefault: the iframe has no scroll room of its own (it's sized
//      to its content), so the default action either does nothing or falls
//      back to browser page zoom — both wrong. The parent's message handler
//      translates the payload into a stage zoom or a viewport scroll.
const VIEWER_REPORTER = `<script>(function(){function s(){try{var d=document.documentElement;parent.postMessage({type:'${VIEWER_DOC_SIZE_MESSAGE}',w:d.scrollWidth,h:d.scrollHeight},'*')}catch(e){}}if(document.readyState==='complete')s();else window.addEventListener('load',s);window.addEventListener('resize',s);if(window.ResizeObserver){var ro=new ResizeObserver(s);ro.observe(document.documentElement);if(document.body)ro.observe(document.body)}window.addEventListener('wheel',function(e){try{parent.postMessage({type:'${VIEWER_WHEEL_MESSAGE}',deltaX:e.deltaX,deltaY:e.deltaY,ctrlKey:e.ctrlKey,docX:e.clientX,docY:e.clientY},'*');e.preventDefault()}catch(err){}},{passive:false})})();</script>`

// postMessage type the paging controller posts back to the stage on load and
// after every page change. Payload: `{ index, total, w, h }` where `w`/`h` are
// the ACTIVE slide's own scroll box — the stage derives fit k from the visible
// slide, not the whole deck (a deck's documentElement size is meaningless when
// one slide is on screen).
export const VIEWER_PAGE_MESSAGE = 'maskin:viewer:page'

// postMessage type the stage posts into the frame to change page. Payload:
// `{ page: number }` (zero-based slide index).
export const VIEWER_GOTO_PAGE_MESSAGE = 'maskin:viewer:goto-page'

// postMessage type a host-paged deck (see `prepareStoryHtml`) posts to its host when a key or a
// swipe inside the frame asks to move one slide. Payload: `{ delta: 1 | -1 }`. The host owns the
// position, so the frame only asks.
export const VIEWER_STEP_MESSAGE = 'maskin:viewer:step'

// Slide selector — the same three signals viewer-detect.ts's DOM heuristic
// accepts as "this is a deck", so whatever resolved to `deck` is what the
// controller can page.
export const VIEWER_SLIDE_SELECTOR = '[data-slide], section.slide, [id^="slide"]'

// Applies the one-slide-at-a-time invariant to an already-collected slide
// list: the active slide keeps its natural display, every other slide gets
// `display: none`. The active slide also gets the class `active` and the others lose it:
// the briefing decks show a slide through `.slide.active` (opacity and visibility), so a slide
// shown by display alone stays invisible. Returns the clamped active index. Kept as a plain function
// over `(slides, index)` — no module-scope references — because the injected
// controller embeds its source via `toString()` (see below), which is what
// keeps the in-frame behaviour and the unit-tested behaviour the same code.
export function applyViewerPage(slides: HTMLElement[], index: number): number {
	if (slides.length === 0) return 0
	const clamped = Math.max(0, Math.min(index, slides.length - 1))
	for (let i = 0; i < slides.length; i++) {
		slides[i].style.display = i === clamped ? '' : 'none'
		slides[i].classList.toggle('active', i === clamped)
	}
	return clamped
}

export function collectViewerSlides(root: ParentNode): HTMLElement[] {
	return Array.from(root.querySelectorAll<HTMLElement>(VIEWER_SLIDE_SELECTOR))
}

// Testable counterpart of the injected controller's `showPage(i)`: page the
// document rooted at `root` to `index`.
export function showViewerPage(root: ParentNode, index: number): number {
	return applyViewerPage(collectViewerSlides(root), index)
}

// Paging controller, injected only when the doc resolved to `deck`. Lives in
// the same platform footer as the doc-size reporter so `prepareViewerHtml`
// still makes exactly ONE `injectIntoHtml` call — a second injection would be
// the byte-preserving placement seam's failure mode, and would risk an
// `allow-same-origin` regression. Same source-window validation applies on the
// stage side: the frame posts with `targetOrigin: '*'` (null origin) and the
// stage checks `event.source === iframeRef.contentWindow`.
//
// Two responsibilities:
//   1. On load / resize / every page change, report `{ index, total, w, h }`
//      where `w`/`h` are the active slide's box. The load-path report is
//      deferred across animation frames until the slide has a non-zero box:
//      measuring synchronously at `load` can read 0x0 before the deck's own
//      layout settles, and a 0x0 report leaves the stage stuck at
//      `data-viewer-state="loading"` with no fit until a nav key or resize.
//   2. Apply page changes commanded by the stage as `VIEWER_GOTO_PAGE_MESSAGE`.
// The host-driven variant (the For you story viewer) also takes the deck's own navigation away,
// so the host's one pager is the only way to move: the deck's tap zones and its own pager are
// hidden, and its arrow / space / page keys and its swipe are caught in the capture phase on
// window, before the deck's handlers see them, and sent to the host as VIEWER_STEP_MESSAGE. Keys
// the host does not own (notes, fullscreen) still reach the deck. The deck's speaker notes follow
// the slide the controller shows, because the deck's own `show()` no longer runs.
const VIEWER_TAKEOVER = `var st=document.createElement('style');st.textContent='.zone,.tap,.foot .nav{display:none!important}.foot{justify-content:flex-end!important}';(document.head||document.documentElement).appendChild(st);function notes(){var t=document.getElementById('notesText'),s=slides()[current];if(t&&s&&s.hasAttribute('data-notes'))t.textContent=s.getAttribute('data-notes')}function step(d){try{parent.postMessage({type:'${VIEWER_STEP_MESSAGE}',delta:d},'*')}catch(e){}}var KEYS={ArrowRight:1,ArrowDown:1,PageDown:1,' ':1,j:1,J:1,ArrowLeft:-1,ArrowUp:-1,PageUp:-1,k:-1,K:-1,Home:0,End:0};window.addEventListener('keydown',function(e){if(e.metaKey||e.ctrlKey||e.altKey)return;var d=KEYS[e.key];if(d===undefined)return;e.preventDefault();e.stopImmediatePropagation();if(d)step(d)},true);var x0=null,y0=0;window.addEventListener('touchstart',function(e){var t=e.changedTouches[0];x0=t.clientX;y0=t.clientY;e.stopImmediatePropagation()},{capture:true,passive:true});window.addEventListener('touchend',function(e){e.stopImmediatePropagation();if(x0===null)return;var t=e.changedTouches[0],dx=t.clientX-x0,dy=t.clientY-y0;x0=null;if(Math.abs(dx)>40&&Math.abs(dx)>Math.abs(dy)*1.3)step(dx<0?1:-1)},{capture:true,passive:true});`

// `start` is the slide the frame opens on: a host that walks back into a deck opens it on its
// last slide, so there is no flash of slide one first. Zero for the file viewer, whose output is
// unchanged.
function pagingController(options?: { takeover?: boolean; start?: number }): string {
	const start = Math.max(0, Math.trunc(options?.start ?? 0)) || 0
	const takeover = options?.takeover ?? false
	return `<script>(function(){var SEL='${VIEWER_SLIDE_SELECTOR}';var apply=${applyViewerPage.toString()};function slides(){return Array.prototype.slice.call(document.querySelectorAll(SEL))}var current=${start};function box(el){var r=el.getBoundingClientRect();return{w:r.width||el.scrollWidth,h:r.height||el.scrollHeight}}function post(w,h,total){try{parent.postMessage({type:'${VIEWER_PAGE_MESSAGE}',index:current,total:total,w:w,h:h},'*')}catch(e){}}function report(){var all=slides();if(!all.length)return;var b=box(all[current]||all[0]);post(b.w,b.h,all.length)}function settle(frames){var all=slides();var el=all[current]||all[0];if(!el)return;var b=box(el);if((b.w>0&&b.h>0)||frames<=0){post(b.w,b.h,all.length);return}requestAnimationFrame(function(){settle(frames-1)})}function go(i){current=apply(slides(),i);${takeover ? 'notes();' : ''}settle(12)}${takeover ? VIEWER_TAKEOVER : ''}window.addEventListener('message',function(e){if(!e.data||e.data.type!=='${VIEWER_GOTO_PAGE_MESSAGE}')return;go(e.data.page|0)});if(document.readyState==='complete')go(${start});else window.addEventListener('load',function(){go(${start})});window.addEventListener('resize',report)})();</script>`
}

const VIEWER_PAGING_CONTROLLER = pagingController()

// For you story viewer variant of `prepareMiniAppHtml`: same CSP + data-slot bootstrap, plus the
// paging controller in its host-driven form (see VIEWER_TAKEOVER). For a deck only: a page with
// no slides keeps `prepareMiniAppHtml`, so its own keys and scrolling are left alone. `start` is
// the zero-based slide the frame opens on.
export function prepareStoryHtml(html: string, start = 0): string {
	const scrubbed = stripMetaRefresh(stripAgentCsp(html))
	return injectIntoHtml(
		scrubbed,
		CSP_META + DATA_SLOT_BOOTSTRAP + LINK_OPENER + pagingController({ takeover: true, start }),
	)
}

// Viewer-shell variant of `prepareMiniAppHtml`: same CSP + data-slot
// bootstrap, plus the doc-size + wheel-forwarding reporter so the stage can
// compute fit-to-screen and drive its own zoom/scroll from gestures that
// land over the document. Pass `{ paged: true }` for a doc that resolved to
// deck render mode to additionally inject the paging controller. Both scripts
// ride the same fragment, so this stays a single `injectIntoHtml` call — see
// the header comment on `injectIntoHtml` above.
export function prepareViewerHtml(
	html: string,
	options?: { paged?: boolean; design?: boolean },
): string {
	const scrubbed = stripMetaRefresh(stripAgentCsp(html))
	const paging = options?.paged ? VIEWER_PAGING_CONTROLLER : ''
	// Design mode: the element picker and page reporter ride the same fragment.
	const design = options?.design ? DESIGN_FRAME_SCRIPT : ''
	return injectIntoHtml(
		scrubbed,
		CSP_META + DATA_SLOT_BOOTSTRAP + LINK_OPENER + VIEWER_REPORTER + paging + design,
	)
}

// ---------------------------------------------------------------------------
// Data bridge for agent-built loop views (v2 of the seam named in the header).
//
// A view is an ordinary mini-app document under the SAME platform CSP
// (connect-src 'none', null origin, no allow-same-origin) — none of that is
// loosened. Data reaches it only by message: the frame asks the host through
// window.maskin.query(name), the host answers from the viewer's own session,
// and no credential ever enters the frame. The view declares what it may ask
// for in <script id="maskin-sources" type="application/json">: a map of source
// name to a query_data input. The host answers ONLY declared names.
// ---------------------------------------------------------------------------

export const SOURCES_SLOT_ID = 'maskin-sources'

/** Frame -> host: { type, id: number, name: string }. */
export const BRIDGE_QUERY_MESSAGE = 'maskin:bridge:query'
/** Frame -> host: { type, id: string }. Asks the host to go to that object's page; nothing comes back. */
export const BRIDGE_OPEN_MESSAGE = 'maskin:bridge:open'
/** Frame -> host: { type, id: string, field: string, value: string }. Proposes a change; the host asks the person and nothing is saved without their yes. */
export const BRIDGE_PROPOSE_MESSAGE = 'maskin:bridge:propose'
/** Host -> frame: { type, id, data } or { type, id, error }. */
export const BRIDGE_RESULT_MESSAGE = 'maskin:bridge:result'
/** Host -> frame: { type, id: number }. Sent only on the person's Export click; the frame answers with BRIDGE_EXPORT_RESULT_MESSAGE. */
export const BRIDGE_EXPORT_MESSAGE = 'maskin:bridge:export'
/** Frame -> host: { type, id, pages: [{ xhtml, w, h, bg }] } or { type, id, error }. The rendered document, scripts removed, styles written onto each element. */
export const BRIDGE_EXPORT_RESULT_MESSAGE = 'maskin:bridge:export-result'
/** Host -> frame: fired every refresh tick; the frame re-emits it as a window "maskin:refresh" event. */
export const BRIDGE_REFRESH_MESSAGE = 'maskin:bridge:refresh'

// Same posting model as the viewer reporter above: null origin, so targetOrigin
// is '*' and the host validates event.source against its own iframe instead.
// The frame lives one frame deeper than the host (see the isolation frame below), so
// the host is `parent.parent`; the frame only accepts results from it. Unlike VIEWER_REPORTER this
// does not swallow wheel events: an inline view must let the page scroll.
const BRIDGE_SCRIPT = `<script>(function(){var n=0,p={};window.maskin={query:function(name){return new Promise(function(res,rej){var id=++n;p[id]={res:res,rej:rej};parent.parent.postMessage({type:'${BRIDGE_QUERY_MESSAGE}',id:id,name:String(name)},'*')})},open:function(id){parent.parent.postMessage({type:'${BRIDGE_OPEN_MESSAGE}',id:String(id)},'*')},propose:function(id,field,value){parent.parent.postMessage({type:'${BRIDGE_PROPOSE_MESSAGE}',id:String(id),field:String(field),value:String(value)},'*')}};window.addEventListener('message',function(e){if(e.source!==parent.parent)return;var d=e.data;if(!d)return;if(d.type==='${BRIDGE_RESULT_MESSAGE}'){var h=p[d.id];if(!h)return;delete p[d.id];if(d.error)h.rej(new Error(d.error));else h.res(d.data)}else if(d.type==='${BRIDGE_REFRESH_MESSAGE}'){window.dispatchEvent(new Event('maskin:refresh'))}})})();</script>`

// Answers an export request with what the frame has drawn. It runs only when the host asks, and
// the host asks only after the person's Export click; it reads the frame's own document and posts
// the result to the host, nothing else. The copy has no scripts, style sheets, links, frames or
// event handlers, and every element carries its computed style, so the host can draw it as an
// image without running anything. A document with slides answers one page per slide (the others
// hidden while it is copied), anything else one page.
const EXPORT_RESPONDER = `<script>(function(){var SEL='${VIEWER_SLIDE_SELECTOR}';var DROP='script,style,link,meta,noscript,iframe,frame,object,embed,base,template';function copy(o,c){var cs=getComputedStyle(o),t='';for(var i=0;i<cs.length;i++)t+=cs[i]+':'+cs.getPropertyValue(cs[i])+';';c.setAttribute('style',t)}function bg(){var a=[document.body,document.documentElement];for(var i=0;i<a.length;i++){var c=getComputedStyle(a[i]).backgroundColor;if(c&&c!=='transparent'&&c!=='rgba(0, 0, 0, 0)')return c}return '#ffffff'}function snap(keep,slides){var body=document.body,all=body.querySelectorAll('*'),clone=body.cloneNode(true),cl=clone.querySelectorAll('*'),i;copy(body,clone);for(i=0;i<all.length;i++)if(cl[i])copy(all[i],cl[i]);var cs=slides?clone.querySelectorAll(SEL):[];for(i=0;i<cs.length;i++)if(i!==keep&&cs[i].parentNode)cs[i].parentNode.removeChild(cs[i]);var cv=body.querySelectorAll('canvas'),cc=clone.querySelectorAll('canvas');for(i=0;i<cc.length;i++){try{var im=document.createElement('img');im.setAttribute('src',cv[i].toDataURL('image/png'));im.setAttribute('style',cc[i].getAttribute('style')||'');cc[i].parentNode.replaceChild(im,cc[i])}catch(e){cc[i].parentNode.removeChild(cc[i])}}var d=clone.querySelectorAll(DROP);for(i=0;i<d.length;i++)if(d[i].parentNode)d[i].parentNode.removeChild(d[i]);var e=[clone].concat(Array.prototype.slice.call(clone.querySelectorAll('*')));for(i=0;i<e.length;i++){var at=Array.prototype.slice.call(e[i].attributes);for(var j=0;j<at.length;j++){var n=at[j].name.toLowerCase();if(n.indexOf('on')===0||((n==='href'||n==='src'||n==='xlink:href')&&/^\\s*javascript:/i.test(at[j].value)))e[i].removeAttribute(at[j].name)}}return new XMLSerializer().serializeToString(clone)}function pages(){var s=Array.prototype.slice.call(document.querySelectorAll(SEL)),out=[],d=document.documentElement,b=document.body;if(!s.length){var r=b.getBoundingClientRect();out.push({xhtml:snap(0,false),w:Math.ceil(Math.max(d.scrollWidth,r.width)),h:Math.ceil(Math.max(d.scrollHeight,r.height)),bg:bg()});return out}var was=s.map(function(x){return x.style.display});try{for(var k=0;k<s.length;k++){for(var m=0;m<s.length;m++)s[m].style.display=m===k?was[m]:'none';var q=s[k].getBoundingClientRect();out.push({xhtml:snap(k,true),w:Math.ceil(q.width||s[k].scrollWidth),h:Math.ceil(q.height||s[k].scrollHeight),bg:bg()})}}finally{for(var z=0;z<s.length;z++)s[z].style.display=was[z]}return out}window.addEventListener('message',function(ev){if(ev.source!==parent.parent)return;var d=ev.data;if(!d||d.type!=='${BRIDGE_EXPORT_MESSAGE}')return;var id=d.id;try{parent.parent.postMessage({type:'${BRIDGE_EXPORT_RESULT_MESSAGE}',id:id,pages:pages()},'*')}catch(err){parent.parent.postMessage({type:'${BRIDGE_EXPORT_RESULT_MESSAGE}',id:id,error:'The view could not be read.'},'*')}})})();</script>`

// Reports the document's content height (not scrollHeight, which can never
// shrink below the frame's own height) on load, resize and every layout change,
// so an inline view can size its iframe to fit as data arrives.
const VIEW_SIZE_REPORTER = `<script>(function(){function s(){try{var d=document.documentElement;parent.parent.postMessage({type:'${VIEWER_DOC_SIZE_MESSAGE}',w:d.scrollWidth,cw:d.clientWidth,h:Math.ceil(Math.max(d.getBoundingClientRect().height,d.scrollHeight>window.innerHeight?d.scrollHeight:0))},'*')}catch(e){}}if(document.readyState==='complete')s();else window.addEventListener('load',s);window.addEventListener('resize',s);if(window.ResizeObserver)new ResizeObserver(s).observe(document.documentElement)})();</script>`

// The file viewer's stage zooms and pans from wheel events, and a sandboxed frame swallows
// its own (see VIEWER_WHEEL_MESSAGE). The viewer's old reporter forwarded them; the bridged
// one posts size only, so a view hosted in the viewer adds this. It posts the same message
// the stage already handles, one frame further up, and always prevents the default action
// for the same reason as VIEWER_REPORTER. The loop page does not add it: an inline view must
// let the page scroll.
const VIEW_WHEEL_FORWARDER = `<script>(function(){window.addEventListener('wheel',function(e){try{parent.parent.postMessage({type:'${VIEWER_WHEEL_MESSAGE}',deltaX:e.deltaX,deltaY:e.deltaY,ctrlKey:e.ctrlKey,docX:e.clientX,docY:e.clientY},'*');e.preventDefault()}catch(err){}},{passive:false})})();</script>`

// Inline-view variant of `prepareMiniAppHtml`: same CSP + data-slot bootstrap,
// plus the size reporter and the bridge. One `injectIntoHtml` call, as above.
// `forwardWheel` is for the file viewer's stage, which zooms and pans from wheel events.
export function prepareBridgedViewHtml(html: string, options?: { forwardWheel?: boolean }): string {
	const scrubbed = stripDnsPrefetchControl(stripMetaRefresh(stripAgentCsp(html)))
	const wheel = options?.forwardWheel ? VIEW_WHEEL_FORWARDER : ''
	return injectIntoHtml(
		scrubbed,
		DNS_PREFETCH_OFF_META +
			CSP_META +
			DATA_SLOT_BOOTSTRAP +
			VIEW_SIZE_REPORTER +
			BRIDGE_SCRIPT +
			EXPORT_RESPONDER +
			wheel,
	)
}

// The isolation frame. A view's script can send what it has read anywhere by
// navigating its own frame (`location = 'https://x/?d=' + data`); the platform CSP
// does not cover navigation. A document's `frame-src` is checked against its child
// frames' navigations, including a child navigating itself, so the view runs in a
// frame INSIDE a frame whose only policy is `frame-src 'none'`. That outer frame
// holds no agent code. It carries no other CSP on purpose: a srcdoc frame inherits
// its embedder's policy, and `img-src data:` etc. must stay the view's own.
//
// This is one layer, not a seal. Verified in Chrome only; other browsers are
// untested. What stays open (see loop-custom-view.spec.ts for what was measured):
//   - WebRTC: `new RTCPeerConnection({iceServers:[{urls:'turn:host:port'}]})` opens a
//     connection to a host of the view's choosing. No header, CSP rule, Permissions-Policy
//     or sandbox flag closes it today, and deleting the constructor does not hold because a
//     script can take a fresh one from an empty child frame. Safari and Firefox are open too.
//   - prerender and preconnect: Chrome skips `default-src 'none'` for prerender (Broken
//     Browser, 9 May 2026). Neither fires in headless Chrome, even from a top-level page, so
//     we could not prove them closed from the null-origin frame.
//   - Link and speculation-rules prefetch from the view never reached the test server in
//     Chrome (static and script-created tags), so those have regression tests and no code.
// The real close for all of these is to stop trusting the view's script (static HTML and
// CSS, or a bridge that gates what the frame can read), which is a bet, not a patch.
/** Isolation frame -> host: the view frame finished a load. A second one means it navigated. */
export const ISOLATION_LOAD_MESSAGE = 'maskin:view:load'
export const ISOLATION_FRAME_CSP = "frame-src 'none'"

const escapeAttr = (s: string) => s.replace(/&/g, '&amp;').replace(/"/g, '&quot;')

/** The document the host puts in its iframe: it holds the view (from `prepareBridgedViewHtml`) in a frame of its own. */
export function prepareIsolatedViewHtml(
	html: string,
	options?: { forwardWheel?: boolean },
): string {
	// The load relay is an attribute, not a script, so it is bound before the first load can fire.
	return `<!doctype html><html><head><meta http-equiv="Content-Security-Policy" content="${ISOLATION_FRAME_CSP}"><style>html,body{margin:0;height:100%;overflow:hidden}iframe{display:block;border:0;width:100%;height:100%}</style></head><body><iframe scrolling="no" sandbox="allow-scripts" onload="parent.postMessage({type:'${ISOLATION_LOAD_MESSAGE}'},'*')" srcdoc="${escapeAttr(prepareBridgedViewHtml(html, options))}"></iframe></body></html>`
}

export type ViewSourcesResult =
	| {
			ok: true
			/** Count sources: a query_data input, answered with grouped numbers. */
			sources: Map<string, DataQuerySpec>
			/** List sources: a name from the app's list allow-list, answered with projected rows. */
			lists: Map<string, ListSourceEntry>
			/** True when some source reads $period_start or $period_end, so the page offers its period picker. */
			usesPeriod: boolean
	  }
	| { ok: false; error: string }

/**
 * The tokens a view writes as date bounds to follow the period picker on its flow page:
 * $period_start as created_after, updated_after or a metadata_date on_or_after, and $period_end as
 * created_before, updated_before or a metadata_date on_or_before. While a source is read they stand
 * in as dates no real item has (so the query still checks), and `applyPeriodToSources` swaps in the
 * period. A source with no token is not touched.
 */
export const PERIOD_START_TOKEN = '$period_start'
export const PERIOD_END_TOKEN = '$period_end'
const PLACEHOLDER = {
	startTime: '1900-01-01T00:00:00.000Z',
	endTime: '1900-01-02T00:00:00.000Z',
	startDay: '1900-01-01',
	endDay: '1900-01-02',
} as const

const TIME_BOUNDS = [
	['created_after', PERIOD_START_TOKEN, 'startTime'],
	['updated_after', PERIOD_START_TOKEN, 'startTime'],
	['created_before', PERIOD_END_TOKEN, 'endTime'],
	['updated_before', PERIOD_END_TOKEN, 'endTime'],
] as const

/** Swaps the period tokens in one declared source for their placeholders. Returns whether any was found. */
function swapPeriodTokens(value: unknown): boolean {
	const filters = (value as { filters?: Record<string, unknown> } | null)?.filters
	if (!filters || typeof filters !== 'object') return false
	let found = false
	for (const [key, token, placeholder] of TIME_BOUNDS) {
		if (filters[key] === token) {
			filters[key] = PLACEHOLDER[placeholder]
			found = true
		}
	}
	const dates = filters.metadata_date as Record<string, Record<string, unknown>> | undefined
	for (const window of dates && typeof dates === 'object' ? Object.values(dates) : []) {
		if (window?.on_or_after === PERIOD_START_TOKEN) {
			window.on_or_after = PLACEHOLDER.startDay
			found = true
		}
		if (window?.on_or_before === PERIOD_END_TOKEN) {
			window.on_or_before = PLACEHOLDER.endDay
			found = true
		}
	}
	return found
}

/**
 * The sources with the period filled in: the placeholders become the start of the first day and the
 * start of the day after the last (for created and updated times), or the first and last day (for a
 * date inside an item), each in the workspace time zone.
 */
export function applyPeriodToSources(
	sources: ReadonlyMap<string, DataQuerySpec>,
	bounds: { start: string; endExclusive: string; from: string; to: string },
): Map<string, DataQuerySpec> {
	const out = new Map<string, DataQuerySpec>()
	for (const [name, spec] of sources) {
		const filters = spec.filters as Record<string, unknown> | undefined
		if (!filters) {
			out.set(name, spec)
			continue
		}
		const next: Record<string, unknown> = { ...filters }
		for (const [key, , placeholder] of TIME_BOUNDS) {
			if (next[key] === PLACEHOLDER[placeholder]) {
				next[key] = placeholder === 'startTime' ? bounds.start : bounds.endExclusive
			}
		}
		const dates = filters.metadata_date as Record<string, Record<string, unknown>> | undefined
		if (dates) {
			next.metadata_date = Object.fromEntries(
				Object.entries(dates).map(([field, window]) => [
					field,
					{
						...window,
						...(window.on_or_after === PLACEHOLDER.startDay ? { on_or_after: bounds.from } : {}),
						...(window.on_or_before === PLACEHOLDER.endDay ? { on_or_before: bounds.to } : {}),
					},
				]),
			)
		}
		out.set(name, { ...spec, filters: next } as DataQuerySpec)
	}
	return out
}

// Reads the declared sources out of a view document. DOMParser builds an inert
// document (scripts never run), so this is safe on untrusted HTML. A missing
// slot is a valid view with no data; malformed JSON or an invalid query is an
// error the host shows as a fallback to the default page.
export function readViewSources(html: string): ViewSourcesResult {
	const slot = new DOMParser().parseFromString(html, 'text/html').getElementById(SOURCES_SLOT_ID)
	if (!slot) return { ok: true, sources: new Map(), lists: new Map(), usesPeriod: false }
	let raw: unknown
	try {
		raw = JSON.parse(slot.textContent ?? '')
	} catch {
		return { ok: false, error: `The ${SOURCES_SLOT_ID} block is not valid JSON.` }
	}
	if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
		return { ok: false, error: `The ${SOURCES_SLOT_ID} block must be a JSON object.` }
	}
	const sources = new Map<string, DataQuerySpec>()
	const lists = new Map<string, ListSourceEntry>()
	let usesPeriod = false
	for (const [name, value] of Object.entries(raw)) {
		// A list the app does not offer is refused when the view asks for it, not here: the
		// rest of the view still works.
		if (isListDeclaration(value)) {
			lists.set(name, parseListSource(value))
			continue
		}
		if (swapPeriodTokens(value)) usesPeriod = true
		const parsed = dataQuerySpecSchema.safeParse(value)
		if (!parsed.success) {
			const issue = parsed.error.issues[0]
			return {
				ok: false,
				error:
					`Source "${name}" is not a valid query: ${issue?.path.join('.') || 'query'} ${issue?.message ?? ''}`.trim(),
			}
		}
		if (deniedCountKey(parsed.data) !== null) {
			return { ok: false, error: `Source "${name}": ${LIST_REFUSED_MESSAGE}.` }
		}
		sources.set(name, parsed.data)
	}
	return { ok: true, sources, lists, usesPeriod }
}
