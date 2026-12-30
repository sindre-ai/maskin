import type { Database } from '@maskin/db'
import { actors } from '@maskin/db/schema'
import {
	LANGUAGE_RULE,
	UI_LANGUAGES,
	type UiLanguage,
	buildPersonLanguageLine,
	languageChoiceSchema,
	primaryLanguageSubtag,
} from '@maskin/shared'
import { eq } from 'drizzle-orm'
import { findChatPersonId } from './person-timezone'

/** How many device languages a message keeps: the browser's own list is short, a forged one is not. */
const MAX_DEVICE_LANGUAGES = 5

/**
 * The device languages in an Accept-Language header, best first, as two or three letter codes
 * ("da-DK,da;q=0.9,en;q=0.8" gives ["da", "en"]). Anything unreadable gives an empty list.
 */
export function parseAcceptLanguage(header: string | null | undefined): string[] {
	if (!header) return []
	const ranked = header
		.split(',')
		.slice(0, 20)
		.map((part, index) => {
			const [tag = '', ...params] = part.trim().split(';')
			const q = params.map((p) => /^\s*q=([\d.]+)\s*$/.exec(p)?.[1]).find((v) => v !== undefined)
			const weight = q === undefined ? 1 : Number(q)
			return { subtag: primaryLanguageSubtag(tag), weight, index }
		})
		.filter((r) => r.subtag && Number.isFinite(r.weight) && r.weight > 0)
		.sort((a, b) => b.weight - a.weight || a.index - b.index)
	const seen = new Set<string>()
	for (const r of ranked) seen.add(r.subtag as string)
	return [...seen].slice(0, MAX_DEVICE_LANGUAGES)
}

/** Device languages saved on a message or session config; anything but a list of codes reads as none. */
export function readDeviceLanguages(value: unknown): string[] {
	if (!Array.isArray(value)) return []
	return value
		.filter((v): v is string => typeof v === 'string')
		.map((v) => primaryLanguageSubtag(v))
		.filter((v): v is string => v !== null)
		.slice(0, MAX_DEVICE_LANGUAGES)
}

/** The language a person saved in settings; null for Device, for no such person, or a bad value. */
export async function loadSavedLanguage(
	db: Database,
	actorId: string | null | undefined,
): Promise<UiLanguage | null> {
	if (!actorId) return null
	const [row] = await db
		.select({ language: actors.language })
		.from(actors)
		.where(eq(actors.id, actorId))
		.limit(1)
	const parsed = languageChoiceSchema.safeParse(row?.language)
	return parsed.success ? parsed.data : null
}

/**
 * The language of the person a session works for: the saved choice first, else the first device
 * language we have text for. Null when the person chose Device and no device language is known
 * (a trigger or loop run, or an old session): the agent then follows the language it is written in.
 */
export async function resolvePersonLanguage(
	db: Database,
	args: { personId: string | null; deviceLanguages: readonly string[] },
): Promise<{ language: UiLanguage; source: 'saved' | 'device' } | null> {
	const saved = await loadSavedLanguage(db, args.personId)
	if (saved) return { language: saved, source: 'saved' }
	for (const tag of args.deviceLanguages) {
		const subtag = primaryLanguageSubtag(tag)
		if (subtag && (UI_LANGUAGES as readonly string[]).includes(subtag)) {
			return { language: subtag as UiLanguage, source: 'device' }
		}
	}
	// A device set to a language we have no text for is still a language the person reads:
	// say nothing, so the agent follows what they write.
	return null
}

/**
 * The person a session works for: the person who started it, else (for a chat) the first person
 * in the chat. Null for a run with nobody behind it.
 */
async function findSessionPersonId(
	db: Database,
	session: { createdBy: string | null; conversationId: string | null },
): Promise<string | null> {
	if (session.createdBy) {
		const [creator] = await db
			.select({ id: actors.id, type: actors.type })
			.from(actors)
			.where(eq(actors.id, session.createdBy))
			.limit(1)
		if (creator?.type === 'human') return creator.id
	}
	if (!session.conversationId) return null
	return findChatPersonId(db, {
		conversationId: session.conversationId,
		authorActorId: session.createdBy ?? '',
		authorType: 'agent',
	})
}

/**
 * The language part of a session's system prompt: the rule every agent follows and, when we know
 * it, the line saying which language this person uses. Built at every launch, so a person who
 * changes their language mid-chat is followed from the next launch on.
 */
export async function buildLanguageBlock(
	db: Database,
	session: { createdBy: string | null; conversationId: string | null; config: unknown },
): Promise<string> {
	let line: string | null = null
	try {
		const personId = await findSessionPersonId(db, session)
		const config = (session.config ?? {}) as Record<string, unknown>
		const resolved = await resolvePersonLanguage(db, {
			personId,
			deviceLanguages: readDeviceLanguages(config.person_device_languages),
		})
		if (resolved) line = buildPersonLanguageLine(resolved.language, resolved.source)
	} catch {
		// The rule still goes in; only the line is lost.
	}
	return line ? `${LANGUAGE_RULE}\n${line}` : LANGUAGE_RULE
}

/**
 * Puts the sender's device languages (from the Accept-Language header of the request) on a message a
 * person sends, so the agent that answers knows the language of their device when they have not
 * chosen one. Server-owned: stripServerOwnedMetadata drops it from anything a client sends. Only
 * people get it, and a message with no readable header is left as it was.
 */
export function withDeviceLanguages<T extends Record<string, unknown> | null>(
	metadata: T,
	acceptLanguage: string | null | undefined,
	callerType: string | undefined,
): T {
	if (callerType !== 'human') return metadata
	const languages = parseAcceptLanguage(acceptLanguage)
	if (languages.length === 0) return metadata
	return { ...(metadata ?? {}), device_languages: languages } as unknown as T
}
