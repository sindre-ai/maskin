import { describe, expect, it } from 'vitest'
import { MCP_VIA_CLIENTS, mcpViaLabel, parseMcpVia } from '../mcp-via'
import { stripServerOwnedMetadata } from '../schemas/conversations'

describe('mcpViaLabel', () => {
	it('words every listed tool as "via <name>"', () => {
		expect(mcpViaLabel('claude_ai')).toBe('via Claude')
		expect(mcpViaLabel('claude_code')).toBe('via Claude Code')
		expect(mcpViaLabel('cursor')).toBe('via Cursor')
		expect(mcpViaLabel('other')).toBe('via MCP')
		for (const key of MCP_VIA_CLIENTS) expect(mcpViaLabel(key)).toMatch(/^via \S/)
	})

	it('shows nothing for a value that is not on the list, so caller text never reaches a screen', () => {
		expect(mcpViaLabel('<script>alert(1)</script>')).toBeNull()
		expect(mcpViaLabel('maskin_probe')).toBeNull()
		expect(mcpViaLabel(undefined)).toBeNull()
		expect(mcpViaLabel(7)).toBeNull()
		expect(parseMcpVia('')).toBeNull()
	})
})

describe('stripServerOwnedMetadata via', () => {
	it('drops a via sent by the client, for people and agents alike', () => {
		expect(stripServerOwnedMetadata({ via: 'claude_ai', mentions: ['a'] })).toEqual({
			mentions: ['a'],
		})
		expect(
			stripServerOwnedMetadata({ via: 'claude_ai', mentions: ['a'] }, { callerType: 'agent' }),
		).toEqual({ mentions: ['a'] })
	})
})
