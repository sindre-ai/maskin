import { Server } from '@modelcontextprotocol/sdk/server/index.js'
import {
	CallToolRequestSchema,
	type CallToolResult,
	ListToolsRequestSchema,
} from '@modelcontextprotocol/sdk/types.js'
import type { CallerIds } from './events.js'
import { type ToolDefinition, explainFailure } from './tools.js'

/** One server per request, like the other small tool servers. Holds nothing between calls. */
export function buildServer(toolList: ToolDefinition[], header: CallerIds): Server {
	const tools = new Map(toolList.map((t) => [t.name, t]))
	const server = new Server(
		{ name: 'web-front-door-mcp', version: '0.1.0' },
		{ capabilities: { tools: {} } },
	)

	server.setRequestHandler(ListToolsRequestSchema, async () => ({
		tools: [...tools.values()].map((t) => ({
			name: t.name,
			description: t.description,
			inputSchema: t.inputSchema as { type: 'object' },
		})),
	}))

	server.setRequestHandler(CallToolRequestSchema, async (request): Promise<CallToolResult> => {
		const tool = tools.get(request.params.name)
		if (!tool) return { content: [{ type: 'text', text: 'Unknown tool' }], isError: true }
		try {
			const result = await tool.handler(request.params.arguments ?? {}, header)
			return { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }] }
		} catch (err) {
			return { content: [{ type: 'text', text: explainFailure(err) }], isError: true }
		}
	})

	return server
}
