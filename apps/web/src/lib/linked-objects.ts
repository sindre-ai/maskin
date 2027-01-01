import { githubLinkRef } from '@/lib/github-link'
import i18n from '@/lib/i18n'
import { MAX_WEB_CARDS, isBareAddress } from '@/lib/web-links'

const UUID_SRC = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}'

// Not followed by more id-like characters, so `/objects/<uuid>x` or a longer slug is no match.
const OBJECT_LINK =
	/\/objects\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})(?![\w-])/gi

const FENCED_CODE = /(^|\n)[ \t]*(```|~~~)[^\n]*\n[\s\S]*?(?:\n[ \t]*\2[^\n]*(?=\n|$)|$)/g
const INLINE_CODE = /(`+)[^`\n][\s\S]*?\1(?!`)/g

/** The text with fenced blocks and inline code spans removed: an address in code is not a link. */
function withoutCode(content: string): string {
	return content.replace(FENCED_CODE, '$1').replace(INLINE_CODE, '')
}

/**
 * The objects a message links to, in the order they first appear, without
 * repeats. Agents refer to an object by a link to its page, so a link is the
 * signal that the reader would want to see what is behind it.
 */
export function extractLinkedObjectIds(content: string, max = 3): string[] {
	const ids: string[] = []
	for (const match of withoutCode(content).matchAll(OBJECT_LINK)) {
		const id = match[1].toLowerCase()
		if (!ids.includes(id)) ids.push(id)
		if (ids.length >= max) break
	}
	return ids
}

const FILE_LINK =
	/\/files\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})(?![\w-])/gi

/**
 * The files a message links to (an HTML page, a document, a picture), in the order they first
 * appear, without repeats. Same signal as {@link extractLinkedObjectIds}: a link to a file
 * means the reader would want to see what is behind it.
 */
export function extractLinkedFileIds(content: string, max = 3): string[] {
	const ids: string[] = []
	for (const match of withoutCode(content).matchAll(FILE_LINK)) {
		const id = match[1].toLowerCase()
		if (!ids.includes(id)) ids.push(id)
		if (ids.length >= max) break
	}
	return ids
}

/**
 * Whether an object deserves an approval card wherever a link can be one: it is something a
 * person acts on, a draft an integration can deliver (it has a `preview`). A contact, a company
 * or a plain task is a reference there, and stays a link. Files are decided by type, not here.
 */
export function hasPreviewCard(object: { preview?: unknown | null } | null | undefined): boolean {
	return Boolean(object?.preview)
}

/**
 * Whether a fetched object gets an approval card here: it is in this workspace, it is a draft worth
 * acting on (see {@link hasPreviewCard}) and it has text to show. Anything else stays a plain link.
 */
export function showsObjectCard(
	object:
		| { workspaceId: string; content?: string | null; preview?: unknown | null }
		| null
		| undefined,
	workspaceId: string,
): boolean {
	return Boolean(
		object &&
			object.workspaceId === workspaceId &&
			hasPreviewCard(object) &&
			object.content?.trim(),
	)
}

/** Types that are people or organisations to point at, not text to read or change: their link stays a reference. */
const REFERENCE_ONLY_TYPES = new Set(['contact', 'company'])

/**
 * Whether an object with text, in this workspace, is shown as its text card (open it to read, edit
 * the text, move its status). Any work object qualifies: a task (where an agent puts text for a
 * person to read and edit), an event, a bet, an insight. Contacts and companies stay references.
 * Where the card appears is decided by the caller: alone on its own line in chat, the first
 * linked object under a message that mentions it in a sentence, and in the Items drawer. A list
 * or a comment never grows into many open cards.
 */
export function showsTextCard(
	object: { workspaceId: string; content?: string | null; type?: string } | null | undefined,
	workspaceId: string,
): boolean {
	return Boolean(
		object &&
			object.workspaceId === workspaceId &&
			!REFERENCE_ONLY_TYPES.has(object.type ?? '') &&
			object.content?.trim(),
	)
}

/** What a link in a message points at. */
export interface LinkedTarget {
	kind: 'object' | 'file' | 'loop' | 'trigger' | 'agent' | 'chat'
	id: string
	/** The workspace the address names, when it was read from one (see {@link HrefTarget}). */
	workspaceId?: string | null
}

/** A {@link LinkedTarget} read from an address, with the workspace that address names. */
export interface HrefTarget extends LinkedTarget {
	/** The segment before the kind, or null when the address has none. */
	workspaceId: string | null
}

const BARE_URL = /https?:\/\/[^\s<>]+/gi
// What can trail an address in a sentence without belonging to it.
const URL_TAIL = /[.,;:!?)\]}'"]+$/
const WORKSPACE_ID = new RegExp(`^${UUID_SRC}$`, 'i')
const APP_PATH = new RegExp(
	`^/([^/]+)/(objects|files|loops|triggers|agents|chats)/(${UUID_SRC})/?$`,
	'i',
)

const OWN_KIND: Record<
	string,
	Exclude<OwnSegment, { kind: 'text' | 'github' | 'settings' | 'web' }>['kind']
> = {
	objects: 'object',
	files: 'file',
	loops: 'loop',
	triggers: 'trigger',
	agents: 'agent',
	chats: 'chat',
}

function isAppHost(host: string): boolean {
	const current = typeof window === 'undefined' ? '' : window.location.host
	return host === current || host === 'maskin.io' || host.endsWith('.maskin.io')
}

/** A GitHub pull request or issue, read from its address alone. Nothing is fetched. */
export interface GithubTarget {
	type: 'pull' | 'issue'
	owner: string
	repo: string
	number: number
}

const GITHUB_PATH = /^\/([\w.-]+)\/([\w.-]+)\/(pull|issues)\/(\d+)\/?$/

/**
 * The settings sections a link can name, as the settings menu lists them. `path` is the segment
 * after `/settings` (empty for General, the page the bare settings address opens). `enterpriseOnly`
 * sections are in the settings menu only for enterprise workspaces, so elsewhere they stay plain links.
 */
export const SETTINGS_SECTIONS = [
	{ path: '', label: 'General' },
	{ path: 'objects', label: 'Items' },
	{ path: 'members', label: 'Members' },
	{ path: 'integrations', label: 'Integrations' },
	{ path: 'extensions', label: 'Extensions' },
	{ path: 'skills', label: 'Skills' },
	{ path: 'mcp', label: 'MCP' },
	{ path: 'billing', label: 'Billing' },
	{ path: 'keychain', label: 'Keychain' },
	{ path: 'keys', label: 'Keys', enterpriseOnly: true },
] as const

/** A link to a settings page of this workspace, read from its address alone. Nothing is fetched. */
export type SettingsTarget = (typeof SETTINGS_SECTIONS)[number]

function isEnterpriseOnly(section: SettingsTarget): boolean {
	return 'enterpriseOnly' in section
}

const SETTINGS_PATH = /^\/([^/]+)\/settings(?:\/([^/]+))?\/?$/i
// Stands in for the host of an address that has none, so `new URL` accepts it.
const NO_HOST = 'no-host.invalid'

/**
 * The settings page an address in this workspace points at: `/{workspaceId}/settings` or
 * `/{workspaceId}/settings/{section}` for a section of the settings menu, on this app's host or
 * with no host. An unknown section, a deeper path, another workspace, any other site and an
 * enterprise-only section (Keys) in a workspace that is not enterprise is null and stays a plain link.
 */
export function settingsTargetOf(
	href: unknown,
	workspaceId: string,
	enterprise = false,
): SettingsTarget | null {
	if (typeof href !== 'string') return null
	let url: URL
	try {
		url = new URL(href, `http://${NO_HOST}`)
	} catch {
		return null
	}
	if (url.host !== NO_HOST && !isAppHost(url.host)) return null
	const match = SETTINGS_PATH.exec(url.pathname)
	if (!match || match[1].toLowerCase() !== workspaceId.toLowerCase()) return null
	const path = (match[2] ?? '').toLowerCase()
	const section = SETTINGS_SECTIONS.find((s) => s.path === path)
	return section && (enterprise || !isEnterpriseOnly(section)) ? section : null
}

/** What a settings chip reads, and its accessible name. */
export function settingsChipText(target: SettingsTarget): string {
	return `Settings: ${target.label}`
}

/**
 * The pull request or issue an address points at: exactly github.com (not a lookalike or a
 * subdomain), then `/{owner}/{repo}/pull/{n}` or `/{owner}/{repo}/issues/{n}`. A sub-path (files,
 * commits, checks), any other github.com address and any other site is null and stays a plain link.
 */
export function githubTargetOf(href: unknown): GithubTarget | null {
	if (typeof href !== 'string') return null
	let url: URL
	try {
		url = new URL(href)
	} catch {
		return null
	}
	if ((url.protocol !== 'https:' && url.protocol !== 'http:') || url.host !== 'github.com') {
		return null
	}
	if (url.username || url.password) return null
	const match = GITHUB_PATH.exec(url.pathname)
	if (!match) return null
	return {
		type: match[3] === 'pull' ? 'pull' : 'issue',
		owner: match[1],
		repo: match[2],
		number: Number(match[4]),
	}
}

/** A link to a page on the web: its address as written and the domain it names. */
export interface WebLink {
	address: string
	domain: string
}

/**
 * A web address (http or https) that is not a Maskin link, a GitHub pull request or issue, or a
 * settings page: those keep the chips they have. Null for anything else, which stays a plain link.
 */
export function webLinkOf(href: unknown, workspaceId?: string, enterprise = false): WebLink | null {
	if (typeof href !== 'string') return null
	let url: URL
	try {
		url = new URL(href)
	} catch {
		return null
	}
	if (url.protocol !== 'http:' && url.protocol !== 'https:') return null
	if (url.username || url.password || !url.hostname || isAppHost(url.host)) return null
	if (githubTargetOf(href)) return null
	if (workspaceId && settingsTargetOf(href, workspaceId, enterprise)) return null
	if (targetOfHref(href)) return null
	return { address: href, domain: url.hostname.replace(/^www\./i, '') }
}

/**
 * One run of a message you wrote: words, a link to an object, file, loop, trigger or agent in this
 * workspace, a settings page, or a GitHub pull request or issue. A link to an object, loop, trigger, agent or chat in another
 * workspace carries that workspace's id.
 */
export type OwnSegment =
	| { kind: 'text'; text: string }
	| {
			kind: 'object' | 'file' | 'loop' | 'trigger' | 'agent' | 'chat'
			id: string
			otherWorkspaceId?: string
			/** The link as it was typed, shown until the object is known. */
			address: string
	  }
	| { kind: 'github'; href: string; target: GithubTarget }
	| { kind: 'settings'; target: SettingsTarget }
	| { kind: 'web'; address: string; domain: string }

/**
 * Your own message as an ordered run of words and links to this workspace's objects, files, loops, triggers and agents,
 * so each link can be drawn inline as a chip with the thing's name instead of a long address.
 * Your own text is plain (not markdown), so only bare addresses count. Any other address, and
 * the punctuation that trails one, stays in the words.
 */
export function splitOwnLinks(
	content: string,
	workspaceId: string,
	enterprise = false,
	/** An address on the web is its own segment (a card or a chip) instead of staying in the words. */
	webLinks = false,
): OwnSegment[] {
	const segments: OwnSegment[] = []
	let cursor = 0
	const pushText = (text: string) => {
		if (!text) return
		const last = segments[segments.length - 1]
		if (last?.kind === 'text') last.text += text
		else segments.push({ kind: 'text', text })
	}
	for (const m of content.matchAll(BARE_URL)) {
		const raw = m[0]
		const tail = URL_TAIL.exec(raw)?.[0] ?? ''
		const address = tail ? raw.slice(0, -tail.length) : raw
		let url: URL
		try {
			url = new URL(address)
		} catch {
			continue
		}
		const github = githubTargetOf(address)
		if (github) {
			pushText(content.slice(cursor, m.index ?? 0))
			segments.push({ kind: 'github', href: address, target: github })
			cursor = (m.index ?? 0) + address.length
			continue
		}
		const settings = settingsTargetOf(address, workspaceId, enterprise)
		if (settings) {
			pushText(content.slice(cursor, m.index ?? 0))
			segments.push({ kind: 'settings', target: settings })
			cursor = (m.index ?? 0) + address.length
			continue
		}
		const web = webLinkOf(address, workspaceId, enterprise)
		// The address of a markdown link, `[words](address)`, belongs to the words and stays in them.
		if (webLinks && web && !content.slice(0, m.index ?? 0).endsWith('](')) {
			pushText(content.slice(cursor, m.index ?? 0))
			segments.push({ kind: 'web', ...web })
			cursor = (m.index ?? 0) + address.length
			continue
		}
		const match = APP_PATH.exec(url.pathname)
		if (!match || !isAppHost(url.host)) continue
		const linkedWorkspace = match[1].toLowerCase()
		const kind = OWN_KIND[match[2].toLowerCase()]
		const here = linkedWorkspace === workspaceId.toLowerCase()
		// Another workspace's file stays words; its object, loop, trigger, agent or chat is a placeholder.
		const staysWords = kind === 'file' || !WORKSPACE_ID.test(linkedWorkspace)
		if (!here && staysWords) continue
		const at = m.index ?? 0
		pushText(content.slice(cursor, at))
		segments.push({
			kind,
			id: match[3].toLowerCase(),
			...(here ? {} : { otherWorkspaceId: linkedWorkspace }),
			address,
		})
		cursor = at + address.length
	}
	pushText(content.slice(cursor))
	return segments
}

/** A link to an object on a line of its own, drawn as a card. */
export interface OwnCard {
	kind: 'card'
	id: string
	address: string
}

/** One drawn piece of a message you wrote, as {@link placeOwnLinks} decides it. */
export type OwnPlacement =
	| { kind: 'text'; text: string }
	| OwnCard
	| { kind: 'chip' | 'file'; id: string; address: string }
	/** A page on the web: a card when it stands on a line of its own, else a chip. */
	| { kind: 'webcard'; address: string; domain: string }
	| { kind: 'webchip'; address: string; domain: string }
	/** Any other link (loop, trigger, agent, chat, GitHub, settings, another workspace): its chip, as before. */
	| { kind: 'other'; segment: Exclude<OwnSegment, { kind: 'text' | 'web' }> }

/** Cards in one message you wrote, as in any other author's message. */
const MAX_OWN_CARDS = 3

/**
 * Decides, in reading order, how each link in a message you wrote is drawn. A link to an object
 * on a line of its own is a card where it stands (the line break next to it goes: the card has
 * its own space); any other link to an object is a chip. At most three cards per message; an
 * object the message already draws, or `skipIds` holds (an earlier message shows it), is a chip.
 * Links to files stay chips, and so does any link that is not an object of this workspace. The
 * words keep their order.
 */
export function placeOwnLinks(
	segments: OwnSegment[],
	skipIds?: ReadonlySet<string>,
): OwnPlacement[] {
	const parts: OwnPlacement[] = []
	const drawn = new Set<string>()
	let cards = 0
	// Words right after a card: the line break that ended the card's line belongs to the card.
	let afterCard = false
	segments.forEach((segment, i) => {
		if (segment.kind === 'text') {
			const text = afterCard ? segment.text.replace(/^[ \t]*\n?/, '') : segment.text
			afterCard = false
			if (text) parts.push({ kind: 'text', text })
			return
		}
		afterCard = false
		if (segment.kind === 'web') {
			const before = segments[i - 1]
			const after = segments[i + 1]
			const alone =
				(!before || (before.kind === 'text' && /(^|\n)[ \t]*$/.test(before.text))) &&
				(!after || (after.kind === 'text' && /^[ \t]*(\n|$)/.test(after.text)))
			const web = { address: segment.address, domain: segment.domain }
			const fresh = !drawn.has(segment.address)
			drawn.add(segment.address)
			if (alone && fresh && cards < MAX_OWN_CARDS) {
				cards += 1
				const last = parts[parts.length - 1]
				if (last?.kind === 'text') {
					last.text = last.text.replace(/\n?[ \t]*$/, '')
					if (!last.text) parts.pop()
				}
				parts.push({ kind: 'webcard', ...web })
				afterCard = true
			} else {
				parts.push({ kind: 'webchip', ...web })
			}
			return
		}
		if (
			(segment.kind !== 'object' && segment.kind !== 'file') ||
			segment.otherWorkspaceId !== undefined
		) {
			parts.push({ kind: 'other', segment })
			return
		}
		const link = { id: segment.id, address: segment.address }
		if (segment.kind === 'file') {
			parts.push({ kind: 'file', ...link })
			return
		}
		const before = segments[i - 1]
		const after = segments[i + 1]
		const aloneBefore = !before || (before.kind === 'text' && /(^|\n)[ \t]*$/.test(before.text))
		const aloneAfter = !after || (after.kind === 'text' && /^[ \t]*(\n|$)/.test(after.text))
		const fresh = !drawn.has(segment.id) && !skipIds?.has(segment.id)
		drawn.add(segment.id)
		if (aloneBefore && aloneAfter && fresh && cards < MAX_OWN_CARDS) {
			cards += 1
			const last = parts[parts.length - 1]
			if (last?.kind === 'text') {
				last.text = last.text.replace(/\n?[ \t]*$/, '')
				if (!last.text) parts.pop()
			}
			parts.push({ kind: 'card', ...link })
			afterCard = true
		} else {
			parts.push({ kind: 'chip', ...link })
		}
	})
	return parts
}

/** A message that is nothing but one card: the card is the message, with no bubble around it. */
export function isOnlyCard(parts: OwnPlacement[]): boolean {
	const shown = parts.filter((p) => p.kind !== 'text' || p.text.trim())
	return shown.length === 1 && (shown[0].kind === 'card' || shown[0].kind === 'webcard')
}

/** The few fields of a hast node the placement rules read; `react-markdown` hands these out. */
export interface HastNode {
	type: string
	tagName?: string
	value?: string
	properties?: Record<string, unknown>
	data?: Record<string, unknown>
	children?: HastNode[]
}

const UUID = UUID_SRC
// Each kind's address: an optional workspace segment, then the kind and the id.
const hrefOf = (segment: string) =>
	new RegExp(`(?:/([^/?#]+))?/${segment}/(${UUID})(?:[/?#]|$)`, 'i')
// In the order they are tried when an address holds more than one.
const HREF_KINDS: [HrefTarget['kind'], RegExp][] = [
	['object', hrefOf('objects')],
	['file', hrefOf('files')],
	['loop', hrefOf('loops')],
	['trigger', hrefOf('triggers')],
	['agent', hrefOf('agents')],
	['chat', hrefOf('chats')],
]

/**
 * The object, file, loop, trigger, agent or chat a link's address points at, if it points at one, with the
 * workspace the address names (null when it names none). Later kinds are added to the list above.
 */
export function targetOfHref(href: unknown): HrefTarget | null {
	if (typeof href !== 'string') return null
	for (const [kind, pattern] of HREF_KINDS) {
		const match = pattern.exec(href)
		if (match) {
			return { kind, id: match[2].toLowerCase(), workspaceId: match[1]?.toLowerCase() ?? null }
		}
	}
	return null
}

/**
 * Whether a link's address names another workspace than `workspaceId`: it has a workspace
 * segment, that segment is a workspace id (not some other path) and it is not this workspace.
 * Only an object, loop, trigger, agent or chat is drawn as a placeholder then; a file link is left alone.
 */
export function isOtherWorkspace(
	target: LinkedTarget,
	workspaceId?: string,
): target is LinkedTarget & {
	kind: 'object' | 'loop' | 'trigger' | 'agent' | 'chat'
	workspaceId: string
} {
	const named = target.workspaceId
	return Boolean(
		workspaceId &&
			named &&
			target.kind !== 'file' &&
			WORKSPACE_ID.test(named) &&
			named.toLowerCase() !== workspaceId.toLowerCase(),
	)
}

// A leading label such as "Draft:" or "Email to Torben:" may sit before a link on its own.
const MAX_LABEL_LENGTH = 60
// What may follow the link: closing punctuation and spaces only.
const TRAILING_PUNCTUATION = /^[\s.,;:!?)\]]*$/

function textOf(node: HastNode): string {
	if (node.type === 'text') return node.value ?? ''
	return (node.children ?? []).map(textOf).join('')
}

function hasLink(node: HastNode): boolean {
	return node.tagName === 'a' || (node.children ?? []).some((child) => hasLink(child))
}

// Bold and italic around a link (or around the label) do not make it part of a sentence.
function flatten(nodes: HastNode[]): HastNode[] {
	return nodes.flatMap((node) =>
		(node.tagName === 'strong' || node.tagName === 'em') && hasLink(node)
			? flatten(node.children ?? [])
			: [node],
	)
}

/** A paragraph that is only a link, as `placeLinkedCards` records it on the node. */
export interface StandaloneCard {
	target: LinkedTarget
	/** The short lead-in ("Draft:") that stood before the link; the renderer decides whether it stays. */
	label: string | null
	/** The paragraph was made from a tight list item's loose text; it has no `<p>` of its own. */
	bare: boolean
	/** The link stood in a list item. Only a draft gets a card there; any other object stays a chip. */
	inList: boolean
}

/**
 * The object or file a paragraph or list item consists of and nothing else: one link, optionally
 * after a short label ending in a colon and before closing punctuation. A link inside a sentence
 * is not standalone. Those are the placement rules for replacing a link by its card in place.
 */
export function standaloneLink(
	node: HastNode,
	{ allowLabel }: { allowLabel: boolean },
): { target: LinkedTarget; label: string | null } | null {
	const parts = flatten(node.children ?? []).filter((child) => child.tagName !== 'br')
	const links = parts.filter((part) => part.tagName === 'a')
	if (links.length !== 1) return null
	const at = parts.indexOf(links[0])
	const target = targetOfHref(links[0].properties?.href)
	if (!target) return null

	const before = parts.slice(0, at)
	const after = parts.slice(at + 1)
	const isText = (part: HastNode) =>
		part.type === 'text' || part.tagName === 'strong' || part.tagName === 'em'
	if (!before.every(isText) || !after.every((part) => part.type === 'text')) return null
	if (!TRAILING_PUNCTUATION.test(after.map(textOf).join(''))) return null

	const label = before.map(textOf).join('').trim()
	if (label && !(allowLabel && label.length <= MAX_LABEL_LENGTH && label.endsWith(':'))) return null
	return { target, label: label || null }
}

export function standaloneTarget(
	node: HastNode,
	options: { allowLabel: boolean },
): LinkedTarget | null {
	return standaloneLink(node, options)?.target ?? null
}

// Where a tight list item's own text ends and a nested block begins.
const BLOCK_TAGS = new Set([
	'ul',
	'ol',
	'p',
	'blockquote',
	'pre',
	'table',
	'div',
	'h1',
	'h2',
	'h3',
	'h4',
	'h5',
	'h6',
])

const isBlank = (node: HastNode) => node.type === 'text' && !node.value?.trim()

const MAX_PLACED_PER_KIND = 3
/** Cards for objects in plain paragraphs, per message. The fourth link on its own line is a chip. */
const MAX_OBJECT_CARDS = 3
/** Objects a message may make the app fetch. A link beyond that stays the plain link. */
export const MAX_OBJECT_FETCHES = 10

/** Every object or file a link under these nodes points at, in order, without repeats. */
function linksIn(nodes: HastNode[]): LinkedTarget[] {
	const found: LinkedTarget[] = []
	const visit = (node: HastNode) => {
		if (node.tagName === 'a') {
			const target = targetOfHref(node.properties?.href)
			if (target && !found.some((t) => t.kind === target.kind && t.id === target.id)) {
				found.push(target)
			}
		}
		for (const child of node.children ?? []) visit(child)
	}
	for (const node of nodes) visit(node)
	return found
}

/** The key one GitHub pull request or issue has among the lookups of a message. */
const githubKey = (target: GithubTarget) => `github:${githubLinkRef(target)}`

/** A GitHub link that is a paragraph or line of its own, as `placeLinkedCards` records it (`data.githubCard`). */
export interface GithubCardLink {
	target: GithubTarget
	href: string
}

/**
 * Every lookup a message asks for, in reading order, without repeats: the objects, loops, triggers,
 * agents and chats it links (not files, and not a link into another workspace) and, when GitHub
 * lookups are on, its pull requests and issues. One list, so they share one cap.
 */
function lookupKeysIn(
	nodes: HastNode[],
	isOther: (t: LinkedTarget) => boolean,
	githubLookups: boolean,
): string[] {
	const keys: string[] = []
	const add = (key: string) => {
		if (!keys.includes(key)) keys.push(key)
	}
	const visit = (node: HastNode) => {
		if (node.tagName === 'a') {
			const href = node.properties?.href
			const target = targetOfHref(href)
			if (target) {
				if (isLookedUp(target) && !isOther(target)) add(`${target.kind}:${target.id}`)
			} else if (githubLookups) {
				const github = githubTargetOf(href)
				if (github) add(githubKey(github))
			}
		}
		for (const child of node.children ?? []) visit(child)
	}
	for (const node of nodes) visit(node)
	return keys
}

/** A paragraph's content as lines: a soft break (a `<br>` or a newline in the text) ends a line. */
function linesOf(nodes: HastNode[]): HastNode[][] {
	const lines: HastNode[][] = [[]]
	for (const node of nodes) {
		if (node.tagName === 'br') {
			lines.push([])
		} else if (node.type === 'text' && node.value?.includes('\n')) {
			node.value.split('\n').forEach((piece, i) => {
				if (i > 0) lines.push([])
				if (piece) lines[lines.length - 1].push({ type: 'text', value: piece })
			})
		} else {
			lines[lines.length - 1].push(node)
		}
	}
	return lines.filter((line) => !line.every(isBlank))
}

/** Objects, loops, triggers, agents and chats: what the app looks up for a link, as against a file. */
const isLookedUp = (t: LinkedTarget) => t.kind !== 'file'

/** The tag of the element `placeLinkedCards` inserts for drafts and files linked inside a sentence. */
export const LINKED_CARDS_TAG = 'linked-cards'

/**
 * Decides, once and in reading order, where each linked object and file is drawn, and records it
 * in the rendered tree so the renderer cannot disagree:
 * - A paragraph that is nothing but a link, or a line of a paragraph that is (a sentence, the
 *   link on its own line, a sentence), is replaced by the card in place (the node gets
 *   `data.linkedCard`, a {@link StandaloneCard}). A list item that is nothing but a link does
 *   the same, keeping its short label as text; there only a draft becomes a card.
 * - Every other link to an object (in a sentence, a heading, a quote, a table or a list) is
 *   drawn as a chip where it stands: the link gets `data.linkedChip`. A draft keeps its link
 *   and gets its approval card right after the paragraph, heading, quote, table or list item
 *   that holds it (a `linked-cards` element), as before; only the renderer can tell a draft, so
 *   the element lists every object that might need one and drops the ones drawn in place.
 * - A file linked inside a sentence gets its card there too.
 * An object gets a card in place at most three times per message, and not at all when `skipIds`
 * holds it (an earlier message in the chat already shows it) or it is already drawn: that link is
 * then a chip. Only the first ten objects a message links to are looked up; later links stay
 * plain links. A link into another workspace is drawn as a placeholder (a card on its own line,
 * else a chip) with nothing fetched; it counts toward the three cards but not the ten lookups.
 * Whether an object or file deserves a card at all is the renderer's call; until it
 * says yes the link shows. Loose, tight, nested and ordered lists all follow the same rules.
 *
 * `options.chipsOnly` draws no card at all: every link to an object, loop, trigger, agent or chat
 * is a chip where it stands, a link alone on its line included (For You cards, object bodies).
 * `options.draftsAndFiles: false` (outside chat) leaves files as plain links and puts no
 * approval-card element under a sentence; the renderer keeps a draft's link plain.
 */
export function placeLinkedCards(
	tree: HastNode,
	skipIds?: ReadonlySet<string>,
	workspaceId?: string,
	options: {
		chipsOnly?: boolean
		draftsAndFiles?: boolean
		/** Chat only: an address on the web is a card on a line of its own, else a chip. */
		webLinks?: boolean
		enterprise?: boolean
		/**
		 * A GitHub pull request or issue is looked up (it costs one of the ten lookups, like an
		 * object) and, on a line of its own, takes one of the three cards. Off: the plain chip.
		 */
		githubLookups?: boolean
	} = {},
): void {
	const {
		chipsOnly = false,
		draftsAndFiles = true,
		webLinks = false,
		enterprise,
		githubLookups = false,
	} = options
	const drawn = new Set<string>()
	// Pages on the web: the addresses already given a card, and how many cards that is.
	const webDrawn = new Set<string>()
	let webCards = 0
	const placed = { object: 0, file: 0 }
	const trailed = new Set<string>()
	const trailing: HastNode[] = []
	// Whether the one text card under a message has been given out: the first object linked in a
	// sentence, and only when no object is already its own card above it.
	let textSlotTaken = false
	const key = (t: LinkedTarget) => `${t.kind}:${t.id}`
	// Loops and triggers cost no request of their own (they read shared lists), but they count
	// toward the same caps as objects so there is one rule.
	// A link into another workspace is drawn as a placeholder and nothing is fetched for it, so it
	// is neither looked up nor counted toward the lookup cap.
	const other = (t: LinkedTarget) => isOtherWorkspace(t, workspaceId)
	const fetchable = new Set(
		lookupKeysIn(tree.children ?? [], other, githubLookups).slice(0, MAX_OBJECT_FETCHES),
	)
	const available = (t: LinkedTarget) =>
		!drawn.has(key(t)) &&
		!skipIds?.has(t.id) &&
		(t.kind === 'file' || other(t) || fetchable.has(key(t)))
	// Whether a link standing alone may be replaced by its card here.
	const cardable = (t: LinkedTarget, inList: boolean) =>
		!chipsOnly &&
		(draftsAndFiles || t.kind !== 'file') &&
		available(t) &&
		(inList || t.kind === 'file' || placed.object < MAX_OBJECT_CARDS)

	// The cards for objects and files linked in `nodes` that nothing has drawn yet, as one element
	// to insert after.
	const cardsAfter = (nodes: HastNode[]): HastNode[] => {
		if (chipsOnly || !draftsAndFiles) return []
		const links = linksIn(nodes)
		const objects = links.filter((t) => {
			if (t.kind !== 'object' || other(t) || !available(t) || trailed.has(t.id)) return false
			if (trailed.size >= MAX_OBJECT_CARDS) return false
			trailed.add(t.id)
			return true
		})
		const files = links.filter((t) => {
			if (t.kind !== 'file' || !available(t) || placed.file >= MAX_PLACED_PER_KIND) return false
			placed.file += 1
			drawn.add(key(t))
			return true
		})
		if (objects.length + files.length === 0) return []
		const textCard = !textSlotTaken && placed.object === 0 ? objects[0]?.id : undefined
		if (objects.length > 0) textSlotTaken = true
		const element: HastNode = {
			type: 'element',
			tagName: LINKED_CARDS_TAG,
			properties: {
				objects: objects.map((t) => t.id).join(','),
				files: files.map((t) => t.id).join(','),
				textCard: textCard ?? '',
			},
			children: [],
		}
		trailing.push(element)
		return [element]
	}

	// The address a paragraph or line consists of and nothing else, when it is a page on the web and
	// the words are the address itself (words the sender linked on purpose stay words).
	const webAlone = (node: HastNode): WebLink | null => {
		if (!webLinks) return null
		const parts = flatten(node.children ?? []).filter((child) => child.tagName !== 'br')
		const links = parts.filter((part) => part.tagName === 'a')
		if (links.length !== 1) return null
		const at = parts.indexOf(links[0])
		const before = parts.slice(0, at)
		const after = parts.slice(at + 1)
		if (!before.every(isBlank)) return null
		if (!after.every((part) => part.type === 'text')) return null
		if (!TRAILING_PUNCTUATION.test(after.map(textOf).join(''))) return null
		const web = webLinkOf(links[0].properties?.href, workspaceId, enterprise)
		return web && isBareAddress(textOf(links[0]), web.address) ? web : null
	}
	// The GitHub pull request or issue a paragraph or line consists of and nothing else, whatever
	// its words say (the card has the title).
	const githubAlone = (node: HastNode): GithubCardLink | null => {
		if (!githubLookups) return null
		const parts = flatten(node.children ?? []).filter((child) => child.tagName !== 'br')
		const links = parts.filter((part) => part.tagName === 'a')
		if (links.length !== 1) return null
		const at = parts.indexOf(links[0])
		if (!parts.slice(0, at).every(isBlank)) return null
		const after = parts.slice(at + 1)
		if (!after.every((part) => part.type === 'text')) return null
		if (!TRAILING_PUNCTUATION.test(after.map(textOf).join(''))) return null
		const href = links[0].properties?.href
		const target = githubTargetOf(href)
		return target && typeof href === 'string' ? { target, href } : null
	}
	// A GitHub card takes one of the three cards a message has, like an object's card. Whether the
	// link is readable is the renderer's call; until it says yes the link shows.
	const markGithub = (node: HastNode, link: GithubCardLink): boolean => {
		const k = githubKey(link.target)
		if (chipsOnly || !fetchable.has(k) || drawn.has(k) || placed.object >= MAX_OBJECT_CARDS) {
			return false
		}
		node.data = { ...node.data, githubCard: link }
		drawn.add(k)
		placed.object += 1
		return true
	}
	const markWeb = (node: HastNode, web: WebLink): boolean => {
		if (webDrawn.has(web.address) || webCards >= MAX_WEB_CARDS) return false
		node.data = { ...node.data, webCard: web }
		webDrawn.add(web.address)
		webCards += 1
		return true
	}

	const markCard = (node: HastNode, card: StandaloneCard) => {
		node.data = { ...node.data, linkedCard: card }
		drawn.add(key(card.target))
		if (!card.inList && isLookedUp(card.target)) placed.object += 1
	}

	const paragraph = (children: HastNode[]): HastNode => ({
		type: 'element',
		tagName: 'p',
		properties: {},
		children,
	})

	// A paragraph with a link alone on one of its lines becomes: the lines before, the card, the
	// lines after. Null when no line qualifies, and then nothing has been touched.
	const splitAtCards = (lines: HastNode[][]): HastNode[] | null => {
		const pieces: HastNode[] = []
		let run: HastNode[][] = []
		let found = false
		const flush = () => {
			if (run.length === 0) return
			const br = (): HastNode => ({ type: 'element', tagName: 'br', properties: {}, children: [] })
			pieces.push(paragraph(run.flatMap((line, i) => (i === 0 ? line : [br(), ...line]))))
			run = []
		}
		for (const line of lines) {
			const probe = paragraph(line)
			const github = githubAlone(probe)
			if (github && markGithub(probe, github)) {
				flush()
				pieces.push(probe)
				found = true
				continue
			}
			const web = webAlone(probe)
			if (web && markWeb(probe, web)) {
				flush()
				pieces.push(probe)
				found = true
				continue
			}
			const hit = standaloneLink(probe, { allowLabel: true })
			if (hit && cardable(hit.target, false)) {
				flush()
				markCard(probe, { ...hit, bare: false, inList: false })
				pieces.push(probe)
				found = true
			} else {
				run.push(line)
			}
		}
		flush()
		return found ? pieces : null
	}

	const placeParagraph = (p: HastNode, inItem: boolean): HastNode[] => {
		const github = inItem ? null : githubAlone(p)
		if (github && markGithub(p, github)) return [p]
		const web = inItem ? null : webAlone(p)
		if (web && markWeb(p, web)) return [p]
		const hit = standaloneLink(p, { allowLabel: true })
		if (hit && cardable(hit.target, inItem)) {
			markCard(p, { ...hit, bare: false, inList: inItem })
			return [p]
		}
		if (!inItem) {
			const lines = linesOf(p.children ?? [])
			const pieces = lines.length > 1 ? splitAtCards(lines) : null
			if (pieces) return [...pieces, ...cardsAfter(pieces)]
		}
		return [p, ...cardsAfter([p])]
	}

	const processContainer = (container: HastNode, inItem: boolean) => {
		const out: HastNode[] = []
		const children = container.children ?? []
		let at = 0
		while (at < children.length) {
			const child = children[at]
			const isBlock = child.tagName !== undefined && BLOCK_TAGS.has(child.tagName)
			if (!isBlock && inItem) {
				// A tight list item's own text: everything up to the first nested block.
				let end = at
				while (
					end < children.length &&
					!(children[end].tagName !== undefined && BLOCK_TAGS.has(children[end].tagName as string))
				) {
					end += 1
				}
				const run = children.slice(at, end)
				at = end
				if (run.every(isBlank)) {
					out.push(...run)
					continue
				}
				const probe = paragraph(run)
				const hit = standaloneLink(probe, { allowLabel: true })
				if (hit && cardable(hit.target, true)) {
					markCard(probe, { ...hit, bare: true, inList: true })
					out.push(probe)
				} else {
					out.push(...run, ...cardsAfter(run))
				}
				continue
			}
			at += 1
			if (child.tagName === 'p') {
				out.push(...placeParagraph(child, inItem))
			} else if (child.tagName === 'ul' || child.tagName === 'ol') {
				for (const item of child.children ?? []) {
					if (item.tagName === 'li') processContainer(item, true)
				}
				out.push(child)
			} else {
				// A heading, quote, table or anything else: its links keep their place in the text.
				out.push(child, ...cardsAfter([child]))
			}
		}
		container.children = out
	}
	processContainer(tree, false)

	// An object drawn in place further down is not drawn again under the sentence that mentions it.
	for (const element of trailing) {
		const ids = String(element.properties?.objects ?? '')
			.split(',')
			.filter((id) => id && !drawn.has(`object:${id}`))
		element.properties = { ...element.properties, objects: ids.join(',') }
	}

	// The drafts a card is still drawn for under their sentence. The card follows the first link to
	// each; a later link to the same id, or a link past the card cap, has no card.
	const followed = new Set(
		trailing.flatMap((element) =>
			String(element.properties?.objects ?? '')
				.split(',')
				.filter(Boolean),
		),
	)
	const seen = new Set<string>()

	// Every link to an object that is not replaced by a card is a chip where it stands. A draft
	// keeps its plain link only when its card follows; otherwise it is a chip like any object.
	const markChips = (node: HastNode) => {
		if (node.tagName === 'a' && webLinks) {
			const web = webLinkOf(node.properties?.href, workspaceId, enterprise)
			if (web) {
				// The address itself in a sentence is a chip; the sender's own words stay words.
				node.data = {
					...node.data,
					[isBareAddress(textOf(node), web.address) ? 'webChip' : 'webWords']: true,
				}
			}
		}
		if (node.tagName === 'a' && githubLookups) {
			const github = githubTargetOf(node.properties?.href)
			if (github && fetchable.has(githubKey(github))) {
				node.data = { ...node.data, githubLookup: true }
			}
		}
		if (node.tagName === 'a') {
			const target = targetOfHref(node.properties?.href)
			if (target && isLookedUp(target) && (fetchable.has(key(target)) || other(target))) {
				const first = !seen.has(key(target))
				seen.add(key(target))
				node.data = {
					...node.data,
					linkedChip: true,
					cardFollows: target.kind === 'object' && first && followed.has(target.id),
				}
			}
		}
		for (const child of node.children ?? []) markChips(child)
	}
	markChips(tree)
}

const MAX_SNIPPET_LENGTH = 280

/** A link whose address was cut off by the length limit: `[text](https://exa`. */
const CUT_LINK_TAIL = /\[([^\]\n]*)\]\([^)\n]*$/
/** A link whose text was cut off by the length limit: `[some te`. */
const CUT_LABEL_TAIL = /\[([^\]\n]*)$/
const BARE_ADDRESS = /<?(https?:\/\/[^\s<>]*)>?/g
/** Stands in for a bare address while the line is cleaned; never present in real text. */
const ADDRESS_MARK = '\u0000'
/** Matches nothing: the address step of plainLines when addresses stay as written. */
const NO_MATCH = /(?!)/g

/** An address becomes ADDRESS_MARK; the full stop or bracket that closes the sentence stays. */
function markAddress(_all: string, url: string): string {
	return ADDRESS_MARK + (url.match(/[.,;:!?)\]'"]+$/)?.[0] ?? '')
}

/**
 * Markdown as plain words: headings, list markers, emphasis, links, code fences and table borders
 * are removed, and the lines joined with spaces. With `marks` set a bare address becomes
 * ADDRESS_MARK for the caller to word; without it the address stays as written.
 */
function plainLines(text: string, marks: boolean): string {
	return text
		.replace(FENCED_CODE, '$1')
		.split('\n')
		.map((line) =>
			line
				.replace(/^\s*(?:#{1,6}\s+|>+\s?|[-*+]\s+(?:\[[ xX]\]\s+)?|\d+[.)]\s+)/, '')
				.replace(/^\s*(?:[-*_]\s*){3,}$/, '')
				.replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
				.replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
				.replace(marks ? BARE_ADDRESS : NO_MATCH, markAddress)
				.replace(/[*_~`]+/g, '')
				.replace(/\|/g, ' ')
				.replace(/^\s*:?-{3,}:?\s*$/, '')
				.trim(),
		)
		.filter(Boolean)
		.join(' ')
		.replace(/\s+/g, ' ')
		.trim()
}

/**
 * The first lines of an object's text as plain words, for the muted row on a card: headings,
 * list markers, emphasis, links, code fences and table borders are removed, the lines are joined
 * with spaces and the result is cut at a length the card can clamp to two lines.
 */
export function plainSnippet(content: string | null | undefined): string {
	if (!content) return ''
	const text = plainLines(content, false)
	return text.length > MAX_SNIPPET_LENGTH ? `${text.slice(0, MAX_SNIPPET_LENGTH).trimEnd()}…` : text
}

/** One run of a chat list preview. `muted` runs are the word "link" standing in for an address. */
export interface PreviewPart {
	text: string
	muted?: boolean
}

/** How much of a message the chat list preview reads; the row clamps the rest to two lines. */
const PREVIEW_SOURCE_LENGTH = 400

/**
 * A chat's last message as plain words for the list row. A markdown link shows its text (also when
 * the length limit cut the link in the text or in the address), a bare address shows "link" as a
 * muted run, and marks (bold, italic, code, headings, list marks) are removed. The "{author}: "
 * lead is not part of this; the row adds it.
 */
export function plainPreview(content: string | null | undefined): PreviewPart[] {
	if (!content) return []
	const cut = content.length > PREVIEW_SOURCE_LENGTH
	const source = content
		.replaceAll(ADDRESS_MARK, '')
		.slice(0, PREVIEW_SOURCE_LENGTH)
		.replace(CUT_LINK_TAIL, '$1')
		.replace(CUT_LABEL_TAIL, '$1')
	const pieces = plainLines(source, true).split(ADDRESS_MARK)
	const parts: PreviewPart[] = []
	pieces.forEach((text, i) => {
		if (i > 0) parts.push({ text: 'link', muted: true })
		if (text) parts.push({ text })
	})
	if (cut && parts.length > 0) parts.push({ text: '…' })
	return parts
}

/** The longest a name on an inline chip runs before it is cut with an ellipsis. */
export const CHIP_MAX_LENGTH = 90
// A cut that falls on a word keeps the word whole only when it leaves most of the name.
const CHIP_MIN_WORD_CUT = 60

/**
 * The part of a title a chip shows: the text before the first space, long dash and space ("David
 * Harboe — Norlix (CTO)" reads "David Harboe"). A title without that shows whole. Only the chip
 * uses it; the card, the preview and the accessible name carry the full title.
 */
export function shortName(title: string): string {
	const dash = title.indexOf(' — ')
	return dash > 0 ? title.slice(0, dash).trimEnd() : title
}

/**
 * A name longer than `CHIP_MAX_LENGTH` cut at the last space before that length when the space is
 * past character 60, else at the length itself, and ended with an ellipsis.
 */
export function cutLabel(name: string): string {
	if (name.length <= CHIP_MAX_LENGTH) return name
	const head = name.slice(0, CHIP_MAX_LENGTH)
	const space = head.lastIndexOf(' ')
	return `${head.slice(0, space > CHIP_MIN_WORD_CUT ? space : CHIP_MAX_LENGTH).trimEnd()}…`
}

/** A labelled row on a card: a field the record really holds. */
export interface CardFact {
	label: string
	value: string
}

/** The most fact rows a card shows. */
export const MAX_CARD_FACTS = 3
// Fields the card already shows elsewhere, so they are never a fact row.
const FACT_SKIPPED = new Set(['title', 'status', 'text', 'driver'])

function factText(value: unknown): string {
	if (typeof value === 'string') return value.replace(/\s+/g, ' ').trim()
	if (typeof value === 'number' || typeof value === 'boolean') return String(value)
	if (Array.isArray(value)) return value.map(factText).filter(Boolean).join(', ')
	return ''
}

/** A field name or enum value as plain words with a capital: "moves_the_bar" is "Moves the bar". */
export function plainWords(raw: string): string {
	const words = raw.replace(/[_-]+/g, ' ').replace(/\s+/g, ' ').trim()
	return words.charAt(0).toUpperCase() + words.slice(1)
}

// A link or a git ref is not a fact to read at a glance, the card itself is the way in.
const LINK_FIELD_NAME = /(^|[\s_-])(url|link|branch)$/i
const LINK_VALUE = /^https?:\/\//i

/**
 * The fact rows of an object card: up to three fields of the type's field list that the record
 * has filled in, in the list's order, leaving out title, status, text and driver. Label is the
 * field's name in plain words and value its text on one line (an enum value in plain words too).
 * A link field, by its name or by a value that is a web address, is left out. An empty field is
 * left out, so a record with none filled gets no rows.
 */
export function pickFacts(
	fields: ReadonlyArray<{ name: string; type?: string }> | null | undefined,
	metadata: Record<string, unknown> | null | undefined,
): CardFact[] {
	const facts: CardFact[] = []
	for (const field of fields ?? []) {
		if (facts.length >= MAX_CARD_FACTS) break
		if (FACT_SKIPPED.has(field.name.toLowerCase()) || LINK_FIELD_NAME.test(field.name)) continue
		const text = factText(metadata?.[field.name])
		if (!text || LINK_VALUE.test(text)) continue
		facts.push({
			label: plainWords(field.name),
			value: field.type === 'enum' ? plainWords(text) : text,
		})
	}
	return facts
}

/**
 * The words for something that cannot be drawn, on a card and on a chip. `kind` is the noun
 * ("object"). The lookup cannot tell a deleted thing from one you may not see, so it is always
 * "deleted", except for a chat, which reads "Chat not available".
 */
export function unavailableCopy(kind: string): { card: string; chip: string } {
	// A chat you are not in reads the same as a deleted one, and says nothing about whether it exists.
	if (kind === 'chat') return { card: 'Chat not available', chip: 'Chat not available' }
	// The ids stay 'object' and 'loop'; the words people read are item and flow.
	const word = kind === 'object' ? 'item' : kind === 'loop' ? 'flow' : kind
	return { card: `This ${word} was deleted`, chip: `Deleted ${word}` }
}

/** What a GitHub chip reads: the repository's name (not its owner) and the number. */
export function githubChipText(target: GithubTarget): string {
	return `${target.repo} #${target.number}`
}

/** The accessible name of a GitHub chip: it says it leaves the app. */
export function githubChipName(target: GithubTarget): string {
	return i18n.t('leftovers:mergechat.github.chipName', {
		kind: i18n.t(`leftovers:mergechat.github.kind.${target.type === 'pull' ? 'pull' : 'issue'}`),
		text: githubChipText(target),
	})
}

/** The most names the People row of a chat card lists before it counts the rest. */
export const MAX_CHAT_PEOPLE = 3

/** The People row of a chat card: the first names, then "+n" for the rest. Null when nobody is in the chat. */
export function peopleLine(names: readonly string[]): string | null {
	const shown = names.slice(0, MAX_CHAT_PEOPLE).join(', ')
	if (!shown) return null
	const rest = names.length - MAX_CHAT_PEOPLE
	return rest > 0 ? `${shown} +${rest}` : shown
}

/**
 * The summary of a chat card: the last message as plain words, led by who wrote it ("Ada: words").
 * Null when the chat has no message to show, so the card leaves the line out.
 */
export function chatSummary(
	author: string | null | undefined,
	lastMessage: string | null | undefined,
): string | null {
	const words = plainSnippet(lastMessage)
	if (!words) return null
	return author ? `${author}: ${words}` : words
}
