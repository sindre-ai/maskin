import type { Page } from '@playwright/test'
import { expect, test } from '../fixtures/auth.fixture'
import { SHIP_GATE_VIEWPORTS } from '../helpers/viewports'

// A person opens a PDF, taps Sign, draws with a finger or the mouse, confirms, and the signed
// copy is saved next to the original on the same record. The original is never changed.

/** A real one-page PDF, built with correct byte offsets so a strict reader accepts it. */
function minimalPdf(): string {
	const objects = [
		'<< /Type /Catalog /Pages 2 0 R >>',
		'<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
		'<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 300] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>',
		'<< /Length 44 >>\nstream\nBT /F1 14 Tf 20 150 Td (Year-end report) Tj ET\nendstream',
		'<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
	]
	let out = '%PDF-1.4\n'
	const offsets: number[] = []
	objects.forEach((body, i) => {
		offsets.push(out.length)
		out += `${i + 1} 0 obj\n${body}\nendobj\n`
	})
	const xref = out.length
	out += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`
	for (const o of offsets) out += `${String(o).padStart(10, '0')} 00000 n \n`
	out += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`
	return out
}

async function drawSignature(page: Page, touch: boolean) {
	const box = await page.getByLabel('Signature drawing area').boundingBox()
	if (!box) throw new Error('drawing area not on screen')
	const points = Array.from({ length: 40 }, (_, i) => ({
		x: box.x + box.width * (0.1 + (i / 40) * 0.8),
		y: box.y + box.height * (0.5 + 0.3 * Math.sin(i / 3)),
	}))
	if (touch) {
		const cdp = await page.context().newCDPSession(page)
		const at = (list: typeof points) =>
			list.map((p, i) => ({ x: p.x, y: p.y, id: 1, radiusX: 2, radiusY: 2, force: 0.5 + i * 0 }))
		await cdp.send('Input.dispatchTouchEvent', {
			type: 'touchStart',
			touchPoints: at(points.slice(0, 1)),
		})
		for (const p of points.slice(1)) {
			await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: at([p]) })
		}
		await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] })
		return
	}
	await page.mouse.move(points[0]?.x ?? 0, points[0]?.y ?? 0)
	await page.mouse.down()
	for (const p of points.slice(1)) await page.mouse.move(p.x, p.y, { steps: 2 })
	await page.mouse.up()
}

for (const vp of SHIP_GATE_VIEWPORTS) {
	test.describe(`sign a PDF at ${vp.label}`, () => {
		test.use({ viewport: { width: vp.width, height: vp.height }, hasTouch: vp.width < 768 })

		test('draws, confirms, and saves a signed copy next to the original', async ({
			page,
			account,
		}, testInfo) => {
			const { api, workspaceId } = account
			const company = await api.createObject(workspaceId, {
				type: 'company',
				title: 'Test ApS',
				status: 'prospect',
			})
			const original = await api.createFile(workspaceId, {
				name: 'year-end-2025.pdf',
				mime_type: 'application/pdf',
				encoding: 'base64',
				content: Buffer.from(minimalPdf(), 'latin1').toString('base64'),
				object_id: company.id,
			})
			const shot = async (name: string) => {
				if (process.env.SIGN_PDF_SHOTS) {
					await page.screenshot({ path: `${process.env.SIGN_PDF_SHOTS}/${vp.width}-${name}.png` })
				}
			}

			await page.goto(`/${workspaceId}/files/${original.id}`)
			const sign = page.getByRole('button', { name: 'Sign this PDF' })
			await expect(sign).toBeVisible({ timeout: 15000 })
			await shot('1-file-page')
			await sign.click()

			const dialog = page.getByRole('dialog')
			await expect(dialog.getByText(/Signing as E2E Actor/)).toBeVisible()
			const confirm = dialog.getByRole('button', { name: 'Confirm' })
			await expect(confirm).toBeDisabled()
			await shot('2-empty')

			await drawSignature(page, vp.width < 768)
			await expect(confirm).toBeEnabled()
			await shot('3-drawn')
			await confirm.click()

			await expect(page.getByText('Signature saved on this report')).toBeVisible({ timeout: 20000 })
			await shot('4-saved')

			// The signed copy sits next to the original on the same company, the original is unchanged.
			const files = await api.listFiles(workspaceId)
			const signed = files.find((f) => f.name.endsWith('-signed.pdf'))
			expect(signed).toBeTruthy()
			expect(signed?.name).toMatch(/^E2E Actor .*-signed\.pdf$/)
			const after = await api.getFile(workspaceId, original.id)
			expect(after.contentHash).toBe(original.contentHash)
			testInfo.annotations.push({ type: 'signed-file', description: signed?.id ?? '' })
		})
	})
}

test('a file that is not a PDF has no Sign button', async ({ page, account }) => {
	const { api, workspaceId } = account
	const note = await api.createFile(workspaceId, {
		name: 'notes.md',
		mime_type: 'text/markdown',
		content: '# Notes',
	})
	await page.goto(`/${workspaceId}/files/${note.id}`)
	await expect(
		page
			.getByRole('button', { name: 'Toggle annotate mode' })
			.or(page.getByRole('heading', { name: 'Notes' })),
	).toBeVisible({ timeout: 15000 })
	await expect(page.getByRole('button', { name: 'Sign this PDF' })).toHaveCount(0)
})
