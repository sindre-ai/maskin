import { ACCOUNTING_LOOP_ACTOR_BOOKKEEPER } from '@maskin/shared'
import { describe, expect, it } from 'vitest'
import {
	ACCOUNTING_LOOP,
	ACCOUNTING_LOOP_ACTOR_IDS,
	ACCOUNTING_LOOP_SKILL_IDS,
	ACCOUNTING_LOOP_TRIGGER_IDS,
} from '../../../lib/marketplace-loops/accounting-loop'
import {
	getActorData,
	getSkillData,
	getTriggerData,
} from '../../../lib/marketplace-loops/loop-data'
import { loopSettingsSchema } from '../../../lib/marketplace-loops/loop-settings'

const actorTexts = () =>
	ACCOUNTING_LOOP_ACTOR_IDS.map((id) => {
		const a = getActorData(id)
		return `${a.name} ${a.description} ${a.systemPrompt}`
	})
const triggerTexts = () =>
	ACCOUNTING_LOOP_TRIGGER_IDS.map((id) => getTriggerData(id).actionPrompt ?? '')
const checklistTexts = () => {
	const checklist = ACCOUNTING_LOOP.settings.checklist
	return [
		checklist?.title,
		checklist?.body,
		...(checklist?.items ?? []).map((i) => `${i.title} ${i.body}`),
	]
}
const skillTexts = () => ACCOUNTING_LOOP_SKILL_IDS.map((id) => getSkillData(id).content ?? '')

describe('Accounting loop definition', () => {
	it('uses the correct slug and metadata', () => {
		expect(ACCOUNTING_LOOP.slug).toBe('accounting-loop')
		expect(ACCOUNTING_LOOP.name).toBe('Accounting')
		expect(ACCOUNTING_LOOP.useCase).toBe('Finance')
		expect(ACCOUNTING_LOOP.version).toBe('1.12.0')
		expect(ACCOUNTING_LOOP.body.length).toBeGreaterThan(0)
	})

	it('ships entry condition, close condition and tags, with no targets', () => {
		const settings = loopSettingsSchema.parse(ACCOUNTING_LOOP.settings)
		expect(settings.entryCondition).toMatch(/uploads a receipt/)
		expect(settings.closeCondition).toMatch(/draft voucher/)
		expect(settings.tags).toEqual(['Finance'])
		expect(settings.targets).toBeUndefined()
	})

	it('names no adviser or accountant gate anywhere in the shipped text', () => {
		const settings = loopSettingsSchema.parse(ACCOUNTING_LOOP.settings)
		const all = [
			ACCOUNTING_LOOP.body,
			settings.entryCondition,
			settings.closeCondition,
			...checklistTexts(),
			...actorTexts(),
			...triggerTexts(),
			...skillTexts(),
		].join('\n')
		expect(all).not.toMatch(/advis[eo]r|accountant/i)
	})

	it('ships a setup checklist of six children, driven by the Bookkeeper', () => {
		const settings = loopSettingsSchema.parse(ACCOUNTING_LOOP.settings)
		expect(settings.checklist?.title).toBe('Accounting setup checklist')
		expect(settings.checklist?.driverSourceItemId).toBe(ACCOUNTING_LOOP_ACTOR_BOOKKEEPER)
		const items = settings.checklist?.items ?? []
		expect(items.map((i) => i.title)).toEqual([
			'Connect Dinero',
			'Run the first connection check',
			'Say which Dinero plan you have',
			'Upload one test receipt',
			'Confirm the financial year end',
			'Confirm the VAT period',
		])
		for (const item of [{ title: settings.checklist?.title ?? '' }, ...items]) {
			expect(item.title.split(' ').length).toBeLessThanOrEqual(8)
		}
		expect(settings.checklist?.body).toContain('at most 3 questions at a time')
	})

	it('points the connect step at the Dinero sign-in, not a custom tool and token', () => {
		const settings = loopSettingsSchema.parse(ACCOUNTING_LOOP.settings)
		const connect = settings.checklist?.items[0]
		expect(connect?.body).toMatch(/Dinero connected under Settings, Integrations/)
		expect(connect?.body).toMatch(/sign in once with their own Dinero user/)
		expect(connect?.body).not.toMatch(/custom tool/)
	})

	it('ships one actor, eight triggers and nine skills, no duplicates', () => {
		expect(ACCOUNTING_LOOP_ACTOR_IDS).toEqual([ACCOUNTING_LOOP_ACTOR_BOOKKEEPER])
		expect(ACCOUNTING_LOOP_TRIGGER_IDS.length).toBe(8)
		expect(ACCOUNTING_LOOP_SKILL_IDS.length).toBe(9)
		expect(new Set(ACCOUNTING_LOOP_SKILL_IDS).size).toBe(ACCOUNTING_LOOP_SKILL_IDS.length)
		expect(ACCOUNTING_LOOP_SKILL_IDS.map((id) => getSkillData(id).name).sort()).toEqual([
			'accounting-connection-check',
			'accounting-daily-receipt-check',
			'accounting-deadline-watch',
			'accounting-monthly-close',
			'accounting-rule-check',
			'accounting-tax-instalment-check',
			'accounting-year-end-pack',
			'bookkeeping-draft-method',
			'vat-return-check',
		])
	})

	it('wires the trigger and every skill to the bundled Bookkeeper only', () => {
		const actorIds = new Set<string>(ACCOUNTING_LOOP_ACTOR_IDS)
		for (const id of ACCOUNTING_LOOP_TRIGGER_IDS) {
			expect(actorIds.has(getTriggerData(id).targetActorId)).toBe(true)
		}
		for (const id of ACCOUNTING_LOOP_SKILL_IDS) {
			const attached = getSkillData(id).attachedActorIds
			expect(attached.length).toBeGreaterThan(0)
			for (const actorId of attached) expect(actorIds.has(actorId)).toBe(true)
		}
	})

	const triggerByName = (name: string) => {
		const found = ACCOUNTING_LOOP_TRIGGER_IDS.map((id) => getTriggerData(id)).find(
			(t) => t.name === name,
		)
		if (!found) throw new Error(`trigger ${name} not found in the accounting bundle`)
		return found
	}

	// The daily check reads the checklist every day and keeps the connection check to Mondays, so
	// the checklist never waits more than a day.
	it('runs the daily check, reading the checklist first and the connection check on Mondays', () => {
		const trigger = triggerByName('Daily check (06:00 UTC)')
		expect(trigger.name).toBe('Daily check (06:00 UTC)')
		expect(trigger.config).toMatchObject({ expression: '0 6 * * *' })
		const prompt = trigger.actionPrompt ?? ''
		expect(prompt).toMatch(/^First read the flow's setup checklist/)
		expect(prompt).toContain('Accounting setup checklist')
		expect(prompt).toContain('at most 3 questions at a time')
		expect(prompt).toContain('only when every child task is done or discarded')
		expect(prompt).toContain('report it once')
		expect(prompt).toContain('only if today is Monday (UTC)')
		expect(prompt).toContain('On any other day you are done after the daily receipt check.')
		expect(prompt.indexOf('Accounting setup checklist')).toBeLessThan(
			prompt.indexOf('only if today is Monday (UTC)'),
		)
		expect(prompt.indexOf('only if today is Monday (UTC)')).toBeLessThan(
			prompt.indexOf('weekly connection check'),
		)
	})

	// The briefing runs an hour after the daily check, so a lapsed sign-in is found first. It reads
	// the Dinero reports and posted entries first, falls back to bank lines and vouchers only when
	// a report cannot be read, and never estimates.
	it('posts a weekly money briefing on Mondays, flagging missing data and never estimating', () => {
		const trigger = triggerByName('Weekly money briefing (Mon 07:00 UTC)')
		expect(trigger.config).toMatchObject({ expression: '0 7 * * 1' })
		expect(trigger.targetActorId).toBe(ACCOUNTING_LOOP_ACTOR_BOOKKEEPER)
		expect(trigger.enabled).toBe(true)
		const prompt = trigger.actionPrompt ?? ''
		expect(prompt).toContain('flow named Accounting')
		expect(prompt).toContain('more than 1 hour after its scheduled time')
		expect(prompt).toContain('Line one of the page is the data line')
		expect(prompt).toContain('Never estimate')
		expect(prompt).toContain('Read the reports first')
		expect(prompt).toContain('get_report')
		expect(prompt).toContain('list_posted_entries')
		expect(prompt).toContain('Only when a report cannot be read')
		expect(prompt).toContain('rebuild every figure from the bank lines and vouchers')
		expect(prompt).toContain('say so on the data line')
		expect(prompt).toContain('Never book, post, file, pay, send or change anything')
		expect(prompt).toContain('in_loop')
		for (const part of [
			'Runway in months',
			'Customers by profit',
			'three biggest money moves',
			'Books status',
			'Deadlines in the next 30 days',
			'at most 3',
		]) {
			expect(prompt).toContain(part)
		}
		expect(ACCOUNTING_LOOP.body).toMatch(/Every Monday it also posts a short money briefing/)
	})

	it('tells the Bookkeeper about its checklist and the three-question limit', () => {
		const prompt = actorTexts().join('\n')
		expect(prompt).toContain('# Setup checklist')
		expect(prompt).toContain('Accounting setup checklist')
		expect(prompt).toMatch(/at most 3 questions at a time/)
	})

	it('names the flow Accounting in the trigger prompt', () => {
		for (const prompt of triggerTexts()) expect(prompt).toContain('flow named Accounting')
	})

	it('keeps tool access free of connected servers', () => {
		for (const id of ACCOUNTING_LOOP_ACTOR_IDS) {
			expect(JSON.stringify(getActorData(id).tools)).not.toContain('mcpServers')
		}
	})

	// Install step for Dinero: connect it under Settings, Integrations and sign in once with the
	// owner's own Dinero user. The custom tool route stays as a fallback. A check on every first run.
	it('tells the owner how to connect Dinero and what the first run checks', () => {
		const check =
			skillTexts().find((t) => t.startsWith('---\nname: accounting-connection-check')) ?? ''
		expect(check).toMatch(/under Integrations, connect Dinero/)
		expect(check).toMatch(/Sign in once with your own Dinero user/)
		expect(check).toMatch(/Pro or Total/)
		expect(check).toMatch(/no token to find or paste/)
		expect(check).toMatch(/only the one company/)
		expect(check).toMatch(/Only if Dinero cannot be connected under Integrations/)
		expect(check).toMatch(/add Dinero's own server as a custom tool/)
		expect(check).toMatch(/needs someone technical/)
		expect(check).toMatch(/Limit the tool to reading and saving drafts/)
		expect(check).toMatch(/read and write access/)
		expect(check).toMatch(/at the start of every job/i)
		expect(check).toMatch(/no tool that books, posts, changes, deletes, pays or sends/)
		expect(actorTexts().join('\n')).toMatch(/connection check first/)
	})

	it('says a sign-in error means signing in to Dinero again', () => {
		const check =
			skillTexts().find((t) => t.startsWith('---\nname: accounting-connection-check')) ?? ''
		expect(check).not.toMatch(/early version/)
		expect(check).toMatch(/sign in to Dinero again with your own Dinero user/)
		expect(check).toMatch(/older custom tool route, the token has run out/)
		expect(check).toMatch(/On the older route the sign-in token runs out after about an hour/)
		expect(ACCOUNTING_LOOP.body).toMatch(/runs out after about an hour/)
		expect(actorTexts().join('\n')).toMatch(/do not try to sign in yourself/i)
	})

	// A connected install gets more than the 18 tools of the older route (36 tools on 25 Nov
	// 2026), so the first run must not stop on them. The custom tool route keeps the strict check.
	it('accepts the tool set a signed-in connection offers and keeps the booking rule', () => {
		const check =
			skillTexts().find((t) => t.startsWith('---\nname: accounting-connection-check')) ?? ''
		expect(check).toMatch(
			/the connection itself limits the Dinero tools to reading and saving drafts/,
		)
		expect(check).toMatch(/Accept that set: do not stop because a tool is not one of those 18/)
		// A tool that books, pays or sends still stops the check, and is never called, except the
		// booking tools that appear only after a person has switched booking on.
		expect(check).toMatch(
			/offers any other tool that books or finalises a voucher, registers a payment or sends anything to a customer/,
		)
		expect(check).toMatch(/say so and stop\. Never call such a tool/)
		expect(check).not.toMatch(/steps 1 to 4/)
		expect(check).toMatch(/finished the install steps \(1 and 2, or 3 on the older route\)/)
		expect(ACCOUNTING_LOOP.body).not.toMatch(/early version/)
	})

	it('keeps the token rule and the tool-levels stop for the custom tool route only', () => {
		const prompt = actorTexts().join('\n')
		expect(prompt).toMatch(
			/When Dinero is connected under Integrations, the connection limits the tools/,
		)
		expect(prompt).toMatch(
			/On the older custom tool route, if the connection check shows a Dinero tool/,
		)
		expect(prompt).toMatch(
			/Only if Dinero was added by the older custom tool route, the token runs out/,
		)
		expect(prompt).not.toMatch(/- Dinero's sign-in token runs out after about an hour/)
	})

	// The tool levels have no field in the Custom tools form, so the text is the only way an owner
	// learns the call and the names. Names are Dinero's own, read from its live tool list.
	it('names the call and the placed Dinero tools in the install text', () => {
		const allowed = [
			'CreatePurchaseVoucher',
			'upload_file',
			'list_organizations',
			'list_accounting_years',
			'get_chart_of_accounts',
			'list_purchase_accounts',
			'list_vat_types',
			'list_contacts',
			'get_contact',
			'GetContactByName',
			'list_vouchers',
			'get_purchase_voucher',
			'list_files',
			'list_voucher_file_cards',
			'get_purchase_drafts_for_file',
			'SearchBankTransactions',
			'get_report',
			'list_posted_entries',
		]
		const check =
			skillTexts().find((t) => t.startsWith('---\nname: accounting-connection-check')) ?? ''
		const prompt = actorTexts().join('\n')
		expect(check).toMatch(/PUT \/api\/custom-mcp-servers\/\{id\}/)
		expect(check).toMatch(/add tool_levels to the server/)
		expect(check).toMatch(/places exactly 18 tools by name/)
		expect(check).toMatch(/CreatePurchaseVoucher and upload_file at draft, and these 16 at read/)
		expect(check).toMatch(/set the Bookkeeper to Draft/)
		expect(ACCOUNTING_LOOP.body).toMatch(/exactly these 18 tools are placed/)
		expect(prompt).not.toMatch(/\b16\b/)
		for (const name of allowed) {
			expect(check).toContain(name)
			expect(prompt).toContain(name)
			expect(ACCOUNTING_LOOP.body).toContain(name)
		}
		// None of the tools that book, change, delete, pay or send is on the list the text gives.
		for (const name of ['CreateFinanceVoucher', 'BookVoucher', 'book_finance_voucher']) {
			expect(ACCOUNTING_LOOP.body).not.toContain(name)
			expect(prompt).not.toContain(name)
		}
		// The check still stops on a tool that books, and on any Dinero tool that is not one of the 18.
		expect(check).toMatch(/every Dinero tool you can use is one of the 18 placed at read or draft/)
		expect(check).toMatch(
			/the Bookkeeper can use a tool that books, changes or deletes, or a Dinero tool that is not one of the 18/,
		)
		// get_vat_report is the gateway's own read, not a Dinero tool, so the check must not count it.
		expect(check).toMatch(/get_vat_report is not a Dinero tool and does not count here/)
	})

	// Booking is the owner's switch. With it off the flow behaves as before, so the draft text stays
	// and the booking steps are written as conditional on the switch, the booking tools and a period
	// request. The tools are named in the skill, never in the prompt or the listing text.
	it('describes the booking steps behind the switch, with the log and the super-user line', () => {
		const method =
			skillTexts().find((t) => t.startsWith('---\nname: bookkeeping-draft-method')) ?? ''
		const check =
			skillTexts().find((t) => t.startsWith('---\nname: accounting-connection-check')) ?? ''
		const prompt = actorTexts().join('\n')
		expect(method).toMatch(/## Period run \(only when booking is on/)
		for (const name of ['BookVoucher', 'add_purchase_payment', 'add_invoice_payment']) {
			expect(method).toContain(name)
			expect(prompt).not.toContain(name)
			expect(ACCOUNTING_LOOP.body).not.toContain(name)
		}
		expect(method).toMatch(/Never book without a timestamp/)
		expect(method).toMatch(/leave it to Dinero/)
		expect(method).toMatch(/stays a draft, gets a flag/)
		expect(method).toMatch(/the rule check shows the entry clear/)
		expect(method).toMatch(/Put the reason on every line/)
		expect(method).toMatch(/is logged for you/)
		expect(method).toMatch(/The owner has approved the books: stop at once/)
		expect(method).toMatch(/file anything with SKAT or Erhvervsstyrelsen/)
		expect(prompt).toMatch(/Booking is the owner's switch, never yours/)
		expect(prompt).toMatch(/the owner has asked you in this chat to work a period/)
		expect(prompt).toMatch(/Draft only unless booking is switched on/)
		expect(check).toMatch(/Booking is off until a person switches it on/)
		expect(check).toMatch(/must be a super-user in Dinero/)
		expect(check).toMatch(/never place a booking tool at read or draft/)
		expect(ACCOUNTING_LOOP.body).toMatch(/must be a super-user in Dinero/)
	})

	// A signed-in connection offers more than the 18 placed tools, and with booking on it also offers the
	// booking and email tools, so the check must say which may be called, or it would stop the
	// Bookkeeper on them. The prompt points to the check instead of naming them.
	it('names the booking and email tools of the connection in the connection check', () => {
		const check =
			skillTexts().find((t) => t.startsWith('---\nname: accounting-connection-check')) ?? ''
		const prompt = actorTexts().join('\n')
		expect(check).toMatch(
			/CreateFinanceVoucher, which you call only with its book option set to false/,
		)
		expect(check).toMatch(
			/When a person has switched booking on, it also offers the three booking tools/,
		)
		for (const name of [
			'send_invoice_email',
			'add_invoice_reminder',
			'book_invoice_reminder',
			'send_invoice_reminder_email',
		]) {
			expect(check).toContain(name)
		}
		expect(check).toMatch(/You use a booking tool only in a period run the owner asked for/)
		expect(check).toMatch(/only when the owner asks in the chat for exactly that one/)
		expect(prompt).toMatch(/the gateway sets the tool list itself and offers a few more tools/)
		expect(prompt).toMatch(/accounting-connection-check says which of them you may call and when/)
	})

	it('keeps the tool levels of a custom server and the draft path', () => {
		const check =
			skillTexts().find((t) => t.startsWith('---\nname: accounting-connection-check')) ?? ''
		expect(check).toMatch(/keep its tool levels exactly as in step 3/)
		expect(check).toMatch(/places exactly 18 tools by name/)
		expect(ACCOUNTING_LOOP.body).toMatch(/exactly these 18 tools are placed/)
		expect(ACCOUNTING_LOOP.settings.closeCondition).toMatch(/With booking off, nothing is booked/)
	})

	// After tool levels replaced the allowed-tools list, no shipped text may tell an owner to set it:
	// the call is refused with an error.
	it('never names the allowed-tools list for Dinero', () => {
		const settings = loopSettingsSchema.parse(ACCOUNTING_LOOP.settings)
		const all = [
			ACCOUNTING_LOOP.body,
			settings.entryCondition,
			settings.closeCondition,
			...checklistTexts(),
			...actorTexts(),
			...triggerTexts(),
			...skillTexts(),
		].join('\n')
		expect(all).not.toMatch(/allowed_tools|allowed list|allowed tools|list of allowed/i)
	})

	it('never says reconcile: a payment is registered and a line is matched', () => {
		const all = [ACCOUNTING_LOOP.body, ...actorTexts(), ...skillTexts()].join('\n')
		expect(all).not.toMatch(/reconcil/i)
		expect(all).toMatch(/payment registered/)
	})

	it('has no key-based install step left', () => {
		const all = [ACCOUNTING_LOOP.body, ...actorTexts(), ...skillTexts()].join('\n')
		expect(all).not.toMatch(/client ID|client secret|Connect Dinero form|no browser sign-in/i)
	})

	it('never sees or asks for the sign-in token', () => {
		const prompt = actorTexts().join('\n')
		expect(prompt).toMatch(
			/never see the owner's Dinero sign-in token and never ask for it in chat/,
		)
		expect(skillTexts().join('\n')).toMatch(/Never paste the token in the chat/)
	})

	it('is draft only and takes receipts from uploaded files only', () => {
		const prompt = actorTexts().join('\n')
		expect(prompt).toMatch(/Draft only/)
		expect(prompt).toMatch(/never book, finalise, change, approve, pay, send or delete/i)
		expect(prompt).toMatch(/uploads in the chat/)
		expect(prompt).toMatch(/do not promise that a photo or an email will arrive on its own/i)
	})

	it('keeps the published text free of workspace-specific references and credentials', () => {
		const texts = [
			ACCOUNTING_LOOP.body,
			ACCOUNTING_LOOP.settings.entryCondition,
			ACCOUNTING_LOOP.settings.closeCondition,
			ACCOUNTING_LOOP.settings.checklist?.title,
			ACCOUNTING_LOOP.settings.checklist?.body,
			...(ACCOUNTING_LOOP.settings.checklist?.items ?? []).map((i) => `${i.title} ${i.body}`),
			...actorTexts(),
			...triggerTexts(),
			...skillTexts(),
		]
		for (const text of texts) {
			expect(text).not.toMatch(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/)
			expect(text).not.toMatch(/—|assum|Lane \d|Sebastian|Magnus|Maskin|bet\b/i)
			expect(text).not.toMatch(/https?:\/\//)
			expect(text).not.toMatch(/@[a-z0-9-]+\.[a-z]{2,}/i)
		}
	})

	// The rule check: a written, sourced rule list and a clear or flagged result for every entry,
	// in a fixed table another step (such as a booking step) can read.
	describe('rule check', () => {
		const ruleCheck = () =>
			skillTexts().find((t) => t.startsWith('---\nname: accounting-rule-check')) ?? ''
		const ruleRows = () =>
			ruleCheck()
				.split('\n')
				.filter((l) => /^R\d+ \| /.test(l))

		it('lists 32 rules, each with a severity, a status, a source and an owner line', () => {
			const rows = ruleRows()
			expect(rows.length).toBe(32)
			expect(rows.map((r) => r.split(' | ')[0])).toEqual(
				Array.from({ length: 32 }, (_, i) => `R${i + 1}`),
			)
			for (const row of rows) {
				const parts = row.split(' | ')
				expect(['flag', 'note']).toContain(parts[1])
				expect(['sourced', 'unsourced']).toContain(parts[2])
				expect(row).toMatch(/Source: .+\. \| Owner line: .+/)
			}
		})

		it('flags unsourced rules instead of passing them', () => {
			const unsourced = ruleRows().filter((r) => r.includes(' | unsourced | '))
			expect(unsourced.length).toBe(5)
			expect(ruleCheck()).toMatch(/flags whenever the situation it describes is present/)
			expect(ruleCheck()).toMatch(/not flagged by a rule just because the rule is unsourced/)
			for (const row of unsourced) expect(row.split(' | ')[1]).toBe('flag')
		})

		it('flags a missing receipt once and an odd amount by its own rule', () => {
			const text = ruleCheck()
			expect(text).toMatch(/write R5 and say the rules that need the receipt/)
			expect(ruleRows().find((r) => r.startsWith('R32 | '))).toMatch(
				/usual amount for the same payee/,
			)
			expect(ruleRows().find((r) => r.startsWith('R21 | '))).toMatch(/within 14 days/)
		})

		it('writes one clear or flagged row per entry in a fixed table', () => {
			const text = ruleCheck()
			expect(text).toContain('| entry | result | rules | why |')
			expect(text).toMatch(/exactly clear or flagged/)
			expect(text).toMatch(/treats every entry that is not exactly clear as flagged/)
			expect(text).toMatch(/An entry on that list is never clear/)
		})

		it('never changes a draft to make it pass and never books', () => {
			const text = ruleCheck()
			expect(text).toMatch(/never changes a voucher and never books one/)
			expect(text).toMatch(/Never change an amount, an account or a VAT code to make an entry pass/)
			expect(text).toMatch(/clear does not mean approved/)
		})

		it('is run by the Bookkeeper after every draft', () => {
			const prompt = actorTexts().join('\n')
			const method =
				skillTexts().find((t) => t.startsWith('---\nname: bookkeeping-draft-method')) ?? ''
			expect(prompt).toMatch(/Run the rule check on the draft \(skill accounting-rule-check\)/)
			expect(method).toMatch(/Step 3: run the rule check/)
			expect(method).toMatch(
				/Never save a second draft, or change the first, to make an entry pass/,
			)
			expect(ACCOUNTING_LOOP.body).toMatch(/clear or flagged with the rule it broke/)
		})
	})

	// The VAT return check: reads the flow's own VAT report, never builds a second set of figures,
	// never guesses a date, and never says anything was filed.
	describe('VAT return check', () => {
		const skill = () => skillTexts().find((t) => t.startsWith('---\nname: vat-return-check')) ?? ''
		const trigger = () => {
			const t = ACCOUNTING_LOOP_TRIGGER_IDS.map((id) => getTriggerData(id)).find((x) =>
				x.name.startsWith('VAT return check'),
			)
			if (!t) throw new Error('VAT return check trigger not shipped')
			return t
		}

		it('runs on Mondays at 07:00 UTC, with a late-start guard, silent until a return is near', () => {
			expect(trigger().name).toBe('VAT return check (Monday 07:00 UTC)')
			expect(trigger().config).toMatchObject({ expression: '0 7 * * 1' })
			const prompt = trigger().actionPrompt ?? ''
			expect(prompt).toContain('flow named Accounting')
			expect(prompt).toContain('more than 1 hour after its scheduled time, do nothing')
			expect(prompt).toContain('vat-return-check')
			expect(prompt).toContain('more than 28 days away')
		})

		it('reads figures only from get_vat_report and never builds a second set', () => {
			expect(skill()).toMatch(/figures come from the tool get_vat_report and from nothing else/)
			expect(skill()).toMatch(/do not build a second set of figures/)
			expect(skill()).toMatch(/Both amounts on every finding/)
		})

		it('reads dates from Skat at run time, cites them and never guesses', () => {
			expect(skill()).toMatch(/Every date comes from Skat at run time/)
			expect(skill()).toMatch(/Never guess a date/)
			expect(skill()).toMatch(/due date not confirmed/)
			expect(skill()).toMatch(/more than 28 days away: stay silent/)
			expect(skill()).toMatch(/within 20 days: run the short version/)
		})

		it('writes one note titled by the period, linked to the flow, and never says filed', () => {
			expect(skill()).toMatch(/titled exactly VAT check, the period start, the word to/)
			expect(skill()).toMatch(/in_loop relationship from the flow/)
			expect(skill()).toMatch(/This check files nothing/)
			expect(skill().toLowerCase()).not.toMatch(/\b(was|has been|is|are) filed\b/)
			const prompt = actorTexts().join('\n')
			expect(prompt).toMatch(/# VAT return check/)
			expect(prompt).toMatch(/get_vat_report, is not a Dinero tool/)
			expect(prompt).toMatch(/never files/)
		})

		it('stops and names the owner when the report tool is not there', () => {
			expect(skill()).toMatch(/If the tool is not among your tools, say so in the first line/)
			expect(skill()).toMatch(/Dinero connected by sign-in/)
		})
	})

	// The daily receipt check rides the existing 06:00 daily trigger as another branch, so an
	// install runs one daily session, not two.
	describe('daily receipt check', () => {
		const skill = () =>
			skillTexts().find((t) => t.startsWith('---\nname: accounting-daily-receipt-check')) ?? ''

		it('rides the 06:00 daily trigger and ships no second daily cron', () => {
			const dailies = ACCOUNTING_LOOP_TRIGGER_IDS.map((id) => getTriggerData(id)).filter(
				(t) =>
					t.type === 'cron' &&
					(t.config as { expression?: string })?.expression?.startsWith('30 6'),
			)
			expect(dailies).toEqual([])
			const prompt = triggerByName('Daily check (06:00 UTC)').actionPrompt ?? ''
			expect(prompt).toMatch(/skill accounting-daily-receipt-check/)
			expect(prompt).toMatch(/posts no comment and the daily check is over/)
			// The daily check ending must not end the run: on a Monday the weekly checks come after it.
			expect(prompt).not.toMatch(/ends the session/)
			expect(prompt).toMatch(/The daily check ending never ends this run/)
			expect(prompt).toMatch(/only if today is Monday \(UTC\)/)
		})

		it('drafts new files, skips handled ones and does not draft twice', () => {
			const text = skill()
			expect(text).toMatch(/tag receipt/)
			expect(text).toMatch(/neither the tag handled nor the tag held/)
			expect(text).toMatch(/get_purchase_drafts_for_file/)
			expect(text).toMatch(/Do not save a second draft/)
			expect(text).toMatch(/update_file with tags set to its current tags plus handled/)
		})

		it('names payments with no receipt from the bank lines, vouchers and files', () => {
			const text = skill()
			expect(text).toMatch(/SearchBankTransactions for the last 30 days/)
			expect(text).toMatch(/list_vouchers/)
			expect(text).toMatch(/list_voucher_file_cards/)
			expect(text).toMatch(/within 7 days/)
		})

		it('counts a draft saved on an earlier day as covering its payment on day 2', () => {
			const text = skill()
			// list_vouchers returns booked entries only, so day 1 drafts are found through the handled files.
			expect(text).toMatch(/list_vouchers does not return drafts/)
			expect(text).toMatch(
				/for every file with the tag receipt and the tag handled[^.]*call get_purchase_drafts_for_file/,
			)
			expect(text).toMatch(/A draft saved on an earlier day covers its payment today/)
			expect(text).toMatch(/a booked voucher, or a draft found in step 3/)
			expect(text).not.toMatch(/count the drafts you saved in step 3/)
		})

		it('allows at most three reminders for each payment', () => {
			const text = skill()
			expect(text).toMatch(/fewer than 3/)
			expect(text).toMatch(/A payment that has had 3 is left alone/)
			expect(text).toMatch(/Reminder N of 3/)
		})

		it('is silent when nothing is new and nothing is missing, and books nothing', () => {
			const text = skill()
			expect(text).toMatch(/Silent when there is nothing to say/)
			expect(text).toMatch(/If you saved nothing and no reminder is due, post nothing/)
			expect(text).toMatch(/Draft only\. Nothing is booked, changed, paid, sent or deleted/)
			expect(text).toMatch(/end the daily check without a comment/)
			expect(text).toMatch(/not the run that called you/)
			expect(text).not.toMatch(/end the session/)
		})

		it('names the chat first and email or command only if switched on', () => {
			const text = skill()
			expect(text).toMatch(/send the receipt in the flow's chat/)
			expect(text).toMatch(
				/Name email or command only if the owner has told you those routes are switched on/,
			)
			expect(text).not.toMatch(/in the chat, by email or by command/)
			expect(ACCOUNTING_LOOP.body).toMatch(/email or command where those routes are switched on/)
		})

		it('is named in the Bookkeeper prompt and in the listing text', () => {
			expect(actorTexts().join('\n')).toMatch(/skill accounting-daily-receipt-check/)
			expect(ACCOUNTING_LOOP.body).toMatch(/Every day it also drafts the receipt files/)
		})

		it('has the draft method mark each handled file', () => {
			const method =
				skillTexts().find((t) => t.startsWith('---\nname: bookkeeping-draft-method')) ?? ''
			expect(method).toMatch(/Mark the receipt file/)
			expect(method).toMatch(/plus handled/)
		})
	})

	// The monthly close: one cron trigger on the 3rd, on in a fresh install, run by the Bookkeeper.
	// It checks last month against the bank, drafts accruals, draft-checks the VAT and writes one
	// close note. It never posts, files or pays.
	describe('monthly close', () => {
		const close = () =>
			skillTexts().find((t) => t.startsWith('---\nname: accounting-monthly-close')) ?? ''
		const closeTrigger = () =>
			ACCOUNTING_LOOP_TRIGGER_IDS.map((id) => getTriggerData(id)).find((t) =>
				t.name.startsWith('Monthly close'),
			)

		it('runs on the 3rd at 07:00 UTC, on in a fresh install, for the Bookkeeper', () => {
			const trigger = closeTrigger()
			expect(trigger?.type).toBe('cron')
			expect(trigger?.config).toMatchObject({ expression: '0 7 3 * *' })
			expect(trigger?.name).toMatch(/UTC/)
			expect(trigger?.enabled).toBe(true)
			expect(trigger?.targetActorId).toBe(ACCOUNTING_LOOP_ACTOR_BOOKKEEPER)
			expect(trigger?.actionPrompt).toContain('flow named Accounting')
			expect(trigger?.actionPrompt).toContain('accounting-monthly-close')
		})

		it('does nothing when the session starts more than an hour late', () => {
			expect(closeTrigger()?.actionPrompt).toMatch(
				/more than 1 hour after 07:00 UTC on the 3rd, do nothing and end with one line/,
			)
		})

		it('runs the six steps in order', () => {
			const text = close()
			const order = [
				'## Step 1: bank',
				'## Step 2: missing documents',
				'## Step 3: sales',
				'## Step 4: accruals and prepaid costs',
				'## Step 5: VAT draft check',
				'## Step 6: the close note',
			].map((h) => text.indexOf(h))
			for (const i of order) expect(i).toBeGreaterThan(-1)
			expect([...order].sort((a, b) => a - b)).toEqual(order)
			expect(text).toMatch(/unmatched lines older than 30 days/i)
		})

		it('writes one close note with open items, each with an owner and a date', () => {
			const text = close()
			expect(text).toMatch(/named exactly Monthly close, a space, and the month as YYYY-MM/)
			expect(text).toMatch(/never make a second one/)
			expect(text).toContain('| item | what is open | owner | by when |')
			expect(text).toMatch(/named owner/)
			expect(text).toMatch(/real date, never soon/)
		})

		it('never fills a gap with an estimate and shows both amounts', () => {
			const text = close()
			expect(text).toMatch(/Never fill a gap with an estimate/)
			expect(text).toMatch(/rebuild the figure from the vouchers/i)
			expect(text).toMatch(/show both amounts: with VAT and without/)
			expect(text).toContain('| amount with VAT | amount without VAT |')
			expect(text).toMatch(/Never use one from memory/)
		})

		it('draft-checks the VAT for the six problems and ties each finding to a source', () => {
			const text = close()
			for (const re of [
				/rate or VAT type that does not fit/,
				/foreign supplier with no reverse charge/,
				/private cost with VAT claimed/,
				/same invoice booked twice/,
				/recurring cost that stopped/,
				/credit note with no VAT reversal/,
			])
				expect(text).toMatch(re)
			expect(text).toContain('accounting-rule-check')
			expect(text).toMatch(/Confidence is confirmed or unconfirmed/)
		})

		it('stays silent when nothing is open and nothing differed', () => {
			expect(close()).toMatch(/write the note and post no comment/)
		})

		it('never posts, files or pays, and never says anything was', () => {
			const all = [close(), closeTrigger()?.actionPrompt ?? ''].join('\n')
			expect(close()).toMatch(/It never posts, files, pays, signs or sends anything/)
			expect(closeTrigger()?.actionPrompt).toMatch(/never post, file, pay, sign or send anything/)
			expect(all).not.toMatch(
				/\b(has|have|had|was|were|is|are|been|get|gets) (been )?(posted|filed|paid|signed|submitted|booked)\b/i,
			)
		})

		it('uses only Dinero tools that are on the allowed list', () => {
			const allowed = new Set([
				'CreatePurchaseVoucher',
				'upload_file',
				'list_organizations',
				'list_accounting_years',
				'get_chart_of_accounts',
				'list_purchase_accounts',
				'list_vat_types',
				'list_contacts',
				'get_contact',
				'GetContactByName',
				'list_vouchers',
				'get_purchase_voucher',
				'list_files',
				'list_voucher_file_cards',
				'get_purchase_drafts_for_file',
				'SearchBankTransactions',
			])
			const named =
				close().match(/\b(?:list_[a-z_]+|get_[a-z_]+|SearchBankTransactions|Create[A-Za-z]+)\b/g) ??
				[]
			expect(named.length).toBeGreaterThan(0)
			for (const name of named) expect(allowed.has(name)).toBe(true)
		})

		it('tells the Bookkeeper about the close', () => {
			expect(actorTexts().join('\n')).toMatch(
				/# Monthly close\nOn the 3rd of each month, load the skill accounting-monthly-close/,
			)
			expect(ACCOUNTING_LOOP.body).toMatch(/On the 3rd of each month it also closes/)
		})
	})

	// The tax instalment check: reads the rules at Skat, compares the amounts with the year's result
	// so far and drafts a recommendation in kroner. The owner changes an amount or pays, never the flow.
	describe('tax instalment check', () => {
		const skill = () =>
			skillTexts().find((t) => t.startsWith('---\nname: accounting-tax-instalment-check')) ?? ''
		const trigger = () =>
			ACCOUNTING_LOOP_TRIGGER_IDS.map((id) => getTriggerData(id)).find((t) =>
				t.name.startsWith('Tax instalment check'),
			)

		it('runs on the 10th of January, March and November, in UTC, run by the Bookkeeper', () => {
			const t = trigger()
			expect(t?.type).toBe('cron')
			expect(t?.config).toMatchObject({ expression: '0 7 10 1,3,11 *' })
			expect(t?.name).toMatch(/UTC/)
			expect(t?.targetActorId).toBe(ACCOUNTING_LOOP_ACTOR_BOOKKEEPER)
			expect(t?.enabled).toBe(true)
			expect(t?.actionPrompt).toContain('flow named Accounting')
			expect(t?.actionPrompt).toMatch(/more than 1 hour after its scheduled time, do nothing/)
		})

		it('stays silent in March and November unless an instalment is due within 14 days', () => {
			const prompt = trigger()?.actionPrompt ?? ''
			expect(prompt).toMatch(/In January always make the recommendation/)
			expect(prompt).toMatch(
				/March and November make it only if an instalment falls due within 14 days/,
			)
			expect(skill()).toMatch(
				/March and November make it only if an instalment falls due within 14 days/,
			)
		})

		it('ends silently when the connection fails, leaving the owner note to the weekly check', () => {
			const prompt = trigger()?.actionPrompt ?? ''
			expect(prompt).toMatch(/If the connection fails, end the session without a comment/)
			expect(prompt).toMatch(/weekly connection check already tells the owner/)
		})

		it('reads the rules at Skat and cites the page, never from memory', () => {
			const text = skill()
			expect(text).toMatch(/Rules are read, not remembered/)
			expect(text).toMatch(
				/Never state an instalment date, an amount rule, a rate or a limit from memory/,
			)
			expect(text).toMatch(/with the page address and the day you read it/)
			expect(text).toContain('skat.dk')
			expect(actorTexts().join('\n')).toMatch(/Never state a date, a rate or a limit from memory/)
		})

		it('asks for the amounts set in a comment on the flow object, since a scheduled run has no chat', () => {
			const text = skill()
			expect(text).toMatch(
				/On the scheduled check there is no chat, so ask in the comment on the flow object/,
			)
			expect(text).toMatch(/Until the owner answers, write the amounts as unknown/)
		})

		it('drafts a recommendation in kroner in a fixed table, one file per month', () => {
			const text = skill()
			expect(text).toContain(
				'| instalment | due date | amount set in kroner | paid | suggested amount in kroner | change in kroner |',
			)
			expect(text).toMatch(/raise, lower or keep/)
			expect(text).toMatch(/All money in kroner/)
			expect(text).toMatch(/Make one recommendation per month/)
			expect(text).toMatch(
				/named exactly Tax instalment check followed by the accounting year's name/,
			)
			expect(text).toMatch(/list_files \(the flow's own file tool, never Dinero's list_files/)
			expect(text).toMatch(/create_file/)
		})

		it('says the accounting result is not the taxable income and never invents a figure', () => {
			const text = skill()
			expect(text).toMatch(/accounting result is not the taxable income/)
			expect(text).toMatch(/Never guess an amount/)
			expect(text).toMatch(/Count booked vouchers only/)
			expect(text).toMatch(/Never fill the gap with an estimate/)
			expect(text).toMatch(/Do not project the rest of the year yourself/)
		})

		it('leaves changing an amount and paying to the owner, and never says it was done', () => {
			const all = [skill(), trigger()?.actionPrompt ?? '', ...actorTexts()].join('\n')
			expect(skill()).toMatch(/the owner changes an amount or pays, at Skat, themselves/)
			expect(skill()).toMatch(/Draft only/)
			expect(trigger()?.actionPrompt).toMatch(/changing an amount or paying is always the owner's/)
			expect(skill()).toMatch(/never book, change, approve, pay, send, sign or file/i)
			expect(all).not.toMatch(
				/\b(has|have|had|was|were|is|are|been|get|gets) (been )?(paid|changed|filed|signed|submitted)\b/i,
			)
			expect(skill()).toMatch(/5\. Recommendation\./)
			expect(skill()).toMatch(/6\. What the owner does\./)
		})

		it('uses only Dinero tools that are on the allowed list', () => {
			const allowed = new Set([
				'CreatePurchaseVoucher',
				'upload_file',
				'list_organizations',
				'list_accounting_years',
				'get_chart_of_accounts',
				'list_purchase_accounts',
				'list_vat_types',
				'list_contacts',
				'get_contact',
				'GetContactByName',
				'list_vouchers',
				'get_purchase_voucher',
				'list_files',
				'list_voucher_file_cards',
				'get_purchase_drafts_for_file',
				'SearchBankTransactions',
			])
			const named =
				skill().match(/\b(?:list_[a-z_]+|get_[a-z_]+|SearchBankTransactions|Create[A-Za-z]+)\b/g) ??
				[]
			expect(named.length).toBeGreaterThan(0)
			for (const name of named) expect(allowed.has(name)).toBe(true)
		})
	})

	// The year-end pack: open items and what only a person signs or files. A draft checklist for the
	// owner, never filed or signed by the flow, with no human accountant step.
	describe('year-end pack', () => {
		const pack = () =>
			skillTexts().find((t) => t.startsWith('---\nname: accounting-year-end-pack')) ?? ''
		const yearEndTrigger = () =>
			ACCOUNTING_LOOP_TRIGGER_IDS.map((id) => getTriggerData(id)).find((t) =>
				t.name.startsWith('Year-end pack check'),
			)

		it('lists the three kinds of open item in a fixed table with counts and kroner', () => {
			const text = pack()
			expect(text).toMatch(/Missing receipts\./)
			expect(text).toMatch(/Bank lines with no matching voucher\./)
			expect(text).toMatch(/Uncategorised vouchers\./)
			expect(text).toContain('| kind | items | amount in kroner | where to start |')
			expect(text).toMatch(/table counts equal the number of lines listed under it/)
		})

		it('says plainly that the owner signs and files, with no human accountant step', () => {
			const text = pack()
			expect(text).toMatch(/The owner signs and files themselves: the flow does not/)
			expect(text).toMatch(/the flow has no other review step/)
			expect(text).toMatch(/The rule check \(skill accounting-rule-check\) is the control/)
			expect(text).toMatch(/6\. What the owner still does\./)
			expect(text).toMatch(/Prepare, sign and file the annual report/)
			expect(text).toMatch(/you sign and file yourself/)
			expect(yearEndTrigger()?.actionPrompt).toMatch(/the owner signs and files themselves/)
			expect(actorTexts().join('\n')).toMatch(/owner signs and files themselves/)
			expect(text).not.toMatch(/adviser reviews/i)
			expect(ACCOUNTING_LOOP.body).toMatch(/the flow never signs or files/)
		})

		it('never says anything was booked, signed, filed or approved', () => {
			const all = [pack(), yearEndTrigger()?.actionPrompt ?? '', ...actorTexts()].join('\n')
			expect(all).not.toMatch(
				/\b(has|have|had|was|were|is|are|been|get|gets) (been )?(filed|signed|submitted)\b/i,
			)
			expect(pack()).toMatch(/never book, finalise, change, approve, pay, send, sign or file/i)
			expect(pack()).toMatch(/Never state that anything was booked, signed, filed or approved/)
		})

		it('keeps one set of figures: the year_end block of get_vat_report, never a second set', () => {
			const text = pack()
			expect(text).toMatch(
				/The figures come from the tool get_vat_report for the whole accounting year/,
			)
			expect(text).toMatch(/do not build a second set of figures/)
			expect(text).toMatch(/get_vat_report is not a Dinero tool/)
			expect(text).toMatch(/Do not add, subtract, round or convert anything yourself/)
			expect(text).toMatch(/do not calculate a result, a tax amount or an annual report/)
			expect(text).toMatch(/figures are the year_end block of get_vat_report unchanged/)
			expect(text).toContain('| figure | amount with VAT | amount without VAT | lines |')
			expect(text).not.toMatch(/Figures are not part of this version of the pack/)
			expect(actorTexts().join('\n')).toMatch(/exactly as get_vat_report gives them for the year/)
		})

		it('marks each of five close-the-year checks pass or open, with what the owner does', () => {
			const text = pack()
			expect(text).toContain('| check | pass or open | what the owner does |')
			expect(text).toMatch(/Five checks, each marked pass or open, never anything else/)
			expect(text).toMatch(/1\. Bank settled\./)
			expect(text).toMatch(/2\. Receipts and accounts in place\./)
			expect(text).toMatch(/3\. No draft left\./)
			expect(text).toMatch(/4\. Accruals entered\./)
			expect(text).toMatch(/5\. VAT report complete\./)
			expect(text).toMatch(/A check passes only on what you actually read/)
			expect(text).toMatch(/If you could not read it, it is open and says so/)
			expect(text).toMatch(/Say what the owner does about every open one/)
			expect(text).toMatch(/never write that the VAT is agreed or settled/)
			expect(text).toMatch(/Monthly close YYYY-MM/)
		})

		it('starts 60 days before the year end, once per accounting year', () => {
			const trigger = yearEndTrigger()
			expect(trigger?.type).toBe('cron')
			expect(trigger?.name).toMatch(/UTC/)
			expect(trigger?.actionPrompt).toContain('flow named Accounting')
			expect(trigger?.actionPrompt).toMatch(/more than 60 days away/)
			expect(trigger?.actionPrompt).toMatch(
				/workspace file tool list_files \(never Dinero's list_files[^)]*\) to look for a file in this flow named exactly Year-end pack/,
			)
			expect(trigger?.actionPrompt).toMatch(/If one exists, say nothing/)
			expect(pack()).toMatch(/Make one pack per accounting year/)
			expect(pack()).toMatch(/named exactly Year-end pack followed by the accounting year's name/)
			expect(pack()).toMatch(/workspace file tool create_file/)
			expect(pack()).toMatch(/workspace file tool list_files \(never Dinero's list_files/)
		})

		it('ends silently when the connection fails, leaving the owner note to the 06:00 check', () => {
			const prompt = yearEndTrigger()?.actionPrompt ?? ''
			expect(prompt).toMatch(/If the connection fails, end the session without a comment/)
			expect(prompt).toMatch(/weekly connection check at 06:00/)
			expect(prompt).not.toMatch(/connection fails, post/)
		})

		it('uses only Dinero tools that are on the allowed list', () => {
			const allowed = new Set([
				// The gateway's own read of the flow's books, not a Dinero tool.
				'get_vat_report',
				'CreatePurchaseVoucher',
				'upload_file',
				'list_organizations',
				'list_accounting_years',
				'get_chart_of_accounts',
				'list_purchase_accounts',
				'list_vat_types',
				'list_contacts',
				'get_contact',
				'GetContactByName',
				'list_vouchers',
				'get_purchase_voucher',
				'list_files',
				'list_voucher_file_cards',
				'get_purchase_drafts_for_file',
				'SearchBankTransactions',
			])
			const named =
				pack().match(/\b(?:list_[a-z_]+|get_[a-z_]+|SearchBankTransactions|Create[A-Za-z]+)\b/g) ??
				[]
			for (const name of named) expect(allowed.has(name)).toBe(true)
		})
	})

	// The deadline watch: one Monday cron trigger, on in a fresh install, run by the Bookkeeper. It
	// confirms four dates at the source, keeps them on one page, and speaks only when a date is
	// 30 days away or less and not yet handled. It never files or pays.
	describe('deadline watch', () => {
		const watch = () =>
			skillTexts().find((t) => t.startsWith('---\nname: accounting-deadline-watch')) ?? ''
		const watchTrigger = () =>
			ACCOUNTING_LOOP_TRIGGER_IDS.map((id) => getTriggerData(id)).find((t) =>
				t.name.startsWith('Deadline watch'),
			)

		it('runs every Monday at 07:00 UTC, on in a fresh install, for the Bookkeeper', () => {
			const trigger = watchTrigger()
			expect(trigger?.type).toBe('cron')
			expect(trigger?.config).toMatchObject({ expression: '0 7 * * 1' })
			expect(trigger?.name).toMatch(/UTC/)
			expect(trigger?.enabled).toBe(true)
			expect(trigger?.targetActorId).toBe(ACCOUNTING_LOOP_ACTOR_BOOKKEEPER)
			expect(trigger?.actionPrompt).toContain('flow named Accounting')
			expect(trigger?.actionPrompt).toContain('accounting-deadline-watch')
		})

		it('does nothing when the session starts more than an hour late', () => {
			expect(watchTrigger()?.actionPrompt).toMatch(
				/more than 1 hour after Monday 07:00 UTC, do nothing and end with one line/,
			)
		})

		it('confirms the four dates at the source and cites the page, never from memory', () => {
			const text = watch()
			expect(text).toMatch(/1\. VAT return\./)
			expect(text).toMatch(/2\. Payroll tax\. Only if the page says there are employees/)
			expect(text).toMatch(/3\. Corporate tax\./)
			expect(text).toMatch(/4\. Annual report\./)
			expect(text).toContain('skat.dk')
			expect(text).toContain('erhvervsstyrelsen.dk')
			expect(text).toMatch(/Never use a date, a rate or a limit from memory/)
			expect(text).toMatch(/Never estimate a date/)
			expect(text).toMatch(/Never work the period out from turnover yourself/)
		})

		it('keeps the next dates in one table on one context page', () => {
			const text = watch()
			expect(text).toMatch(/one file in the flow named exactly Accounting context/)
			expect(text).toMatch(/never Dinero's list_files/)
			expect(text).toContain(
				'| kind | next date | period or year it covers | source page | read on | handled | last told |',
			)
			expect(text).toMatch(/never make a second one/)
			expect(text).toMatch(/at most 3 questions at a time/)
		})

		it('keeps what was handled and told in the table, carried over only for the same date', () => {
			const text = watch()
			expect(text).toMatch(/must not wipe them/)
			expect(text).toMatch(
				/copy handled and last told from the old row only if its next date is exactly the same/,
			)
			expect(text).toMatch(/Skip a row whose handled column says yes/)
			expect(text).toMatch(
				/Skip a row whose last told column holds a date when more than 7 days are still left/,
			)
			expect(text).toMatch(/write today's date in the last told column/)
		})

		it('speaks only when a date is within 30 days and not handled, otherwise stays silent', () => {
			const text = watch()
			expect(text).toMatch(/Silent when nothing is within 30 days/)
			expect(text).toMatch(/30 days away or less, counting today/)
			expect(text).toMatch(/If no row is left, you are done: say nothing/)
			expect(watchTrigger()?.actionPrompt).toMatch(/When nothing is that close, say nothing/)
		})

		it('drafts the work as a file with open items and what the owner still does', () => {
			const text = watch()
			expect(text).toMatch(/exactly Deadline work, the kind, and the due date/)
			expect(text).toContain('| kind | items | amount in kroner | where to start |')
			expect(text).toMatch(/Figures are not part of this draft/)
			expect(text).toMatch(/Do not compute a VAT or tax amount/)
			expect(text).toMatch(/The owner files and pays themselves, the flow does not/)
			expect(text).toMatch(/Each line starts with the owner/)
		})

		it('never files, pays, signs or says anything was', () => {
			const all = [watch(), watchTrigger()?.actionPrompt ?? '', ...actorTexts()].join('\n')
			expect(watch()).toMatch(/It never files, pays, signs, books or sends anything/)
			expect(watchTrigger()?.actionPrompt).toMatch(/never file, pay, sign, book or send anything/)
			expect(all).not.toMatch(
				/\b(has|have|had|was|were|is|are|been|get|gets) (been )?(filed|paid|signed|submitted)\b/i,
			)
		})

		it('uses only Dinero tools that are on the allowed list', () => {
			const allowed = new Set([
				'CreatePurchaseVoucher',
				'upload_file',
				'list_organizations',
				'list_accounting_years',
				'get_chart_of_accounts',
				'list_purchase_accounts',
				'list_vat_types',
				'list_contacts',
				'get_contact',
				'GetContactByName',
				'list_vouchers',
				'get_purchase_voucher',
				'list_files',
				'list_voucher_file_cards',
				'get_purchase_drafts_for_file',
				'SearchBankTransactions',
			])
			const named =
				watch().match(/\b(?:list_[a-z_]+|get_[a-z_]+|SearchBankTransactions|Create[A-Za-z]+)\b/g) ??
				[]
			// create_file is the workspace file tool, not a Dinero tool.
			for (const name of named) expect(allowed.has(name)).toBe(true)
		})

		it('tells the Bookkeeper about the watch', () => {
			expect(actorTexts().join('\n')).toMatch(
				/# Deadline watch\nEvery Monday, load the skill accounting-deadline-watch/,
			)
			expect(ACCOUNTING_LOOP.body).toMatch(/Every Monday it also confirms your next VAT/)
		})
	})

	it('says flow, not loop, in the text a person reads', () => {
		const texts = [
			ACCOUNTING_LOOP.body,
			...(ACCOUNTING_LOOP.settings.checklist?.items ?? []).map((i) => `${i.title} ${i.body}`),
			...actorTexts(),
			...triggerTexts(),
			...skillTexts(),
		]
		for (const text of texts) expect(text).not.toMatch(/\b[Ll]oops?\b/)
	})
})
