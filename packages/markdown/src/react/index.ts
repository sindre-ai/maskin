// Read-only surface. Zero Tiptap deps — this is the entry point safe to import
// statically from a marketing/feed/notification path. The heavier
// `<MarkdownEditor>` (Tiptap) lives at `@maskin/markdown/react/editor` and MUST
// be dynamic-imported by callers so it never bundles into a read chunk.

export { MARKDOWN_CARD_PROSE_CLASS, MarkdownRenderer } from './renderer'
export type {
	ComponentOverridesContext,
	MarkdownRendererProps,
	MarkdownRendererSize,
	RenderCodeBlockArgs,
	RenderImageArgs,
} from './renderer'
export { MentionedText } from './mentioned-text'
export type { MentionActor } from './mentioned-text'
