// Seams for unit tests of chat surfaces that were written against the plain message box and an
// immediate send. The formatting box (a rich editor) does not run in jsdom, and undo send holds a
// send for five seconds. Both have their own tests; these keep the rest of the composer tests on
// the plain box and a send that posts at once.
import type { ComponentProps } from 'react'

type ChatModule = typeof import('@/components/chat/chat')
type UndoSendModule = typeof import('@/hooks/use-undo-send')

export function withPlainComposer(actual: ChatModule): ChatModule {
	const { Composer } = actual
	return {
		...actual,
		Composer: (props: ComponentProps<typeof Composer>) => <Composer {...props} richText={false} />,
	}
}

export function withSendAtOnce(actual: UndoSendModule): UndoSendModule {
	return {
		...actual,
		useUndoSend: (scopeKey?: string) => ({
			...actual.useUndoSend(scopeKey),
			hold: async (next: { send: () => Promise<unknown> }) => {
				await next.send()
			},
		}),
	}
}
