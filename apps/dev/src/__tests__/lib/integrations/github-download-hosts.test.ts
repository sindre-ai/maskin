import { describe, expect, it } from 'vitest'
import { isSignedDownloadUrl } from '../../../lib/integrations/github-download-hosts'

describe('isSignedDownloadUrl', () => {
	it('accepts the Actions log storage link GitHub redirects to', () => {
		expect(
			isSignedDownloadUrl(
				'https://productionresultssa6.blob.core.windows.net/actions-results/abc/logs/job/job-logs.txt?sig=x&se=2026-12-23T03%3A00%3A00Z',
			),
		).toBe(true)
	})

	it('accepts the older Actions artifact host', () => {
		expect(
			isSignedDownloadUrl('https://pipelines.actions.githubusercontent.com/abc/_apis/x?sig=y'),
		).toBe(true)
	})

	it('refuses other hosts, look-alike hosts and plain http', () => {
		expect(isSignedDownloadUrl('https://example.com/logs.txt')).toBe(false)
		expect(isSignedDownloadUrl('https://blob.core.windows.net.evil.test/x')).toBe(false)
		expect(isSignedDownloadUrl('https://evilblob.core.windows.net.example.com/x')).toBe(false)
		expect(isSignedDownloadUrl('http://acct.blob.core.windows.net/x')).toBe(false)
	})

	it('refuses embedded credentials, ports and unparseable text', () => {
		expect(isSignedDownloadUrl('https://user:pw@acct.blob.core.windows.net/x')).toBe(false)
		expect(isSignedDownloadUrl('https://acct.blob.core.windows.net:8443/x')).toBe(false)
		expect(isSignedDownloadUrl('/api/github-proxy/git/x')).toBe(false)
		expect(isSignedDownloadUrl('')).toBe(false)
	})
})
