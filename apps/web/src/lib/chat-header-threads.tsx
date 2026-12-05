import { createContext, useContext } from 'react'

/**
 * The flag chat-header-threads, read once in the Chats route layout and handed down, so the
 * header, the thread rows and pill and the three pickers share one boundary instead of each
 * reading the flag. False outside the layout (tests, previews), which is today's look.
 */
const ChatHeaderThreadsContext = createContext(false)

export const ChatHeaderThreadsProvider = ChatHeaderThreadsContext.Provider

export function useChatHeaderThreads(): boolean {
	return useContext(ChatHeaderThreadsContext)
}
