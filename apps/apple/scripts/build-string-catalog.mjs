#!/usr/bin/env node
// Builds the iPhone app's string catalogs from the wording files, so nothing is copied by hand.
//
//   Apps/Maskin/Localizable.xcstrings  <- packages/shared/i18n/shared.{en,da}.json (text shared with the web)
//                                         + i18n/app/*.da.json (Danish for the iPhone's own text, keyed by the
//                                           English text SwiftUI looks up) + i18n/app/*.en.json (English for
//                                           keys that are not themselves English text, and plural forms)
//   Apps/Maskin/InfoPlist.xcstrings    <- i18n/infoplist.{en,da}.json (the permission prompts)
//
// Usage: node scripts/build-string-catalog.mjs [--check]
// --check writes nothing and exits 1 when a catalog is out of date (drift).
//
// A value is a string, or { "one": "...", "other": "..." } for a key with a number in it
// (a SwiftUI interpolation like "\(count) tasks" is the key "%lld tasks").
import { existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const apple = join(here, '..')
const shared = join(apple, '..', '..', 'packages', 'shared', 'i18n')
const check = process.argv.includes('--check')

const read = (path) => (existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) : {})

function unit(value) {
	return { stringUnit: { state: 'translated', value } }
}

function localization(value) {
	if (typeof value === 'string') return unit(value)
	return {
		variations: {
			plural: {
				one: unit(value.one),
				other: unit(value.other),
			},
		},
	}
}

function build(en, da) {
	const strings = {}
	const keys = [...new Set([...Object.keys(en), ...Object.keys(da)])].sort()
	for (const key of keys) {
		const localizations = {}
		if (en[key] !== undefined) localizations.en = localization(en[key])
		if (da[key] !== undefined) localizations.da = localization(da[key])
		strings[key] = { extractionState: 'manual', localizations }
	}
	return { sourceLanguage: 'en', strings, version: '1.0' }
}

const sharedEn = read(join(shared, 'shared.en.json'))
const sharedDa = read(join(shared, 'shared.da.json'))
// i18n/app/<area>.{en,da}.json: one pair per area, so parallel work never edits the same file.
// The same key in two files must carry the same text.
function readArea(language, overrides = {}) {
	const dir = join(apple, 'i18n', 'app')
	const merged = {}
	const files = existsSync(dir)
		? readdirSync(dir)
				.filter((name) => name.endsWith(`.${language}.json`))
				.sort()
		: []
	for (const name of files) {
		for (const [key, value] of Object.entries(read(join(dir, name)))) {
			if (key in overrides) {
				merged[key] = overrides[key]
				continue
			}
			if (key in merged && JSON.stringify(merged[key]) !== JSON.stringify(value)) {
				console.error(`${name}: "${key}" is already set to different ${language} text`)
				process.exit(1)
			}
			merged[key] = value
		}
	}
	return {
		...merged,
		...Object.fromEntries(Object.entries(overrides).filter(([key]) => !(key in merged))),
	}
}
const appEn = readArea('en')
// i18n/overrides.da.json settles a key the areas worded differently (one catalog key, one text).
const appDa = { ...readArea('da', read(join(apple, 'i18n', 'overrides.da.json'))) }

const clash = Object.keys(appDa).filter((key) => key in sharedDa)
if (clash.length) {
	console.error(
		`i18n/app/*.da.json repeats shared wording (use the shared file): ${clash.join(', ')}`,
	)
	process.exit(1)
}
for (const key of Object.keys(sharedEn)) {
	if (!(key in sharedDa)) {
		console.error(`shared.da.json is missing ${key}`)
		process.exit(1)
	}
}

const targets = [
	[
		join(apple, 'Apps', 'Maskin', 'Localizable.xcstrings'),
		build({ ...sharedEn, ...appEn }, { ...sharedDa, ...appDa }),
	],
	[
		join(apple, 'Apps', 'Maskin', 'InfoPlist.xcstrings'),
		build(
			read(join(apple, 'i18n', 'infoplist.en.json')),
			read(join(apple, 'i18n', 'infoplist.da.json')),
		),
	],
]

let drift = false
for (const [path, catalog] of targets) {
	const text = `${JSON.stringify(catalog, null, 2)}\n`
	if (check) {
		if (!existsSync(path) || readFileSync(path, 'utf8') !== text) {
			console.error(`${path} is out of date: run node scripts/build-string-catalog.mjs`)
			drift = true
		}
	} else {
		writeFileSync(path, text)
		console.log(`wrote ${path} (${Object.keys(catalog.strings).length} keys)`)
	}
}
if (drift) process.exit(1)
