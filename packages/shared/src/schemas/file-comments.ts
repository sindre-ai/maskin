import { z } from 'zod'
import { COMMENT_MAX_ATTACHMENTS } from './events'

// { x, y } in [0, 1] of the natural document dimensions — NOT viewport
// fractions. Legacy pins ported from files.annotations preserve their pre-
// refactor viewport-fraction values verbatim under the same schema (drift
// on legacy pins is accepted per spec §Research notes).
export const positionDocSchema = z.object({
	x: z.number().min(0).max(1),
	y: z.number().min(0).max(1),
})

export type PositionDoc = z.infer<typeof positionDocSchema>

export const MAX_FILE_COMMENT_BODY = 4000

// Text comments anchor to the quoted passage plus a little context on each
// side (about 24 characters) so a duplicate quote can be told apart. The
// context fields are capped so the jsonb column stays bounded.
export const MAX_TEXT_ANCHOR_QUOTE = 500
export const MAX_TEXT_ANCHOR_CONTEXT = 100

export const textAnchorSchema = z.object({
	quote: z.string().min(1).max(MAX_TEXT_ANCHOR_QUOTE),
	prefix: z.string().max(MAX_TEXT_ANCHOR_CONTEXT),
	suffix: z.string().max(MAX_TEXT_ANCHOR_CONTEXT),
})

export type TextAnchor = z.infer<typeof textAnchorSchema>

// Design mode: a comment on a whole element of an HTML mockup. The full element path goes
// in the existing `selector` column; the rest lives in one jsonb column (design_mark).
// Everything is capped so the column stays small on every comments read. There is no
// picture: a cropped image needs a stored file, so it is not part of this shape yet.
export const MAX_DESIGN_MARK_TEXT = 300
export const MAX_DESIGN_MARK_PAGE = 200
export const MAX_DESIGN_MARK_PATH = 1000

// Where the page id came from, in order of preference: a hash in the mockup's address, a
// data-screen attribute on the visible screen, else the visible heading text.
export const DESIGN_MARK_PAGE_SOURCES = ['hash', 'data-screen', 'heading'] as const

// comment: a note on the element. edit, remove and duplicate are changes the reviewer made in the
// mockup itself: they are saved into the file as one new version when the round is sent, and the
// round lists them so the agent knows what already changed.
export const DESIGN_MARK_KINDS = ['comment', 'edit', 'remove', 'duplicate'] as const
// The old and new text of an edit. Longer than elementText because the new text is whatever the
// reviewer typed, and it has to reach the agent whole.
export const MAX_DESIGN_MARK_EDIT_TEXT = 1000

const boundsNumber = z.number().min(-10).max(10)

export const designMarkSchema = z
	.object({
		kind: z.enum(DESIGN_MARK_KINDS),
		// Null for a single-page mockup. Items with no known page show under "No page".
		pageId: z.string().min(1).max(MAX_DESIGN_MARK_PAGE).nullable(),
		pageSource: z.enum(DESIGN_MARK_PAGE_SOURCES).nullable(),
		// Human name of the page for the panel heading and the round comment.
		pageName: z.string().max(MAX_DESIGN_MARK_PAGE).nullable().optional(),
		elementText: z.string().max(MAX_DESIGN_MARK_TEXT),
		// Only on kind edit.
		oldText: z.string().max(MAX_DESIGN_MARK_EDIT_TEXT).optional(),
		newText: z.string().max(MAX_DESIGN_MARK_EDIT_TEXT).optional(),
		// Fractions of the natural document size, like positionDoc.
		bounds: z.object({ x: boundsNumber, y: boundsNumber, w: boundsNumber, h: boundsNumber }),
	})
	.strict()

export type DesignMark = z.infer<typeof designMarkSchema>

// Files and items a reviewer attached to a comment (the composer's plus button, paste and drop).
// The files are already uploaded to the workspace. The comment stores their ids only (the input
// shape); a read adds each file's name, type and size and each item's title and type from the
// workspace (the output shape), and leaves out anything that has since been deleted. Capped so
// the jsonb column stays small on every comments read.
export const MAX_FILE_COMMENT_REFS = 20

export const fileCommentAttachmentsInputSchema = z
	.object({
		files: z.array(z.object({ fileId: z.string().uuid() }).strict()).max(COMMENT_MAX_ATTACHMENTS),
		refs: z.array(z.object({ id: z.string().uuid() }).strict()).max(MAX_FILE_COMMENT_REFS),
	})
	.strict()

export type FileCommentAttachmentsInput = z.infer<typeof fileCommentAttachmentsInputSchema>

export const fileCommentFileSchema = z.object({
	fileId: z.string().uuid(),
	name: z.string(),
	mimeType: z.string().nullable().optional(),
	sizeBytes: z.number().int().nonnegative().optional(),
})

export const fileCommentRefSchema = z.object({
	id: z.string().uuid(),
	title: z.string(),
	type: z.string(),
})

export const fileCommentAttachmentsSchema = z.object({
	files: z.array(fileCommentFileSchema),
	refs: z.array(fileCommentRefSchema),
})

export type FileCommentAttachments = z.infer<typeof fileCommentAttachmentsSchema>

export const createFileCommentSchema = z.object({
	body: z.string().min(1).max(MAX_FILE_COMMENT_BODY),
	page: z.number().int().nonnegative().nullable().optional(),
	positionDoc: positionDocSchema,
	selector: z.string().max(1000).nullable().optional(),
	textAnchor: textAnchorSchema.nullable().optional(),
	designMark: designMarkSchema.nullable().optional(),
	attachments: fileCommentAttachmentsInputSchema.nullable().optional(),
	parentId: z.string().uuid().nullable().optional(),
})

export type CreateFileCommentInput = z.infer<typeof createFileCommentSchema>

// PATCH body: `body`, or resolve/reopen. `resolved: true` writes resolvedAt +
// resolvedBy; `resolved: false` clears them. Either or both fields may be
// present; at least one must be, so a body-less no-op PATCH is rejected.
export const updateFileCommentSchema = z
	.object({
		body: z.string().min(1).max(MAX_FILE_COMMENT_BODY).optional(),
		resolved: z.boolean().optional(),
		// Design mode: where the element sits in the file after the round's edits were saved.
		// Author only, and only until the comment is in a round.
		selector: z.string().max(1000).nullable().optional(),
	})
	.refine(
		(o) => o.body !== undefined || o.resolved !== undefined || o.selector !== undefined,
		'At least one of body, resolved or selector must be provided',
	)

export type UpdateFileCommentInput = z.infer<typeof updateFileCommentSchema>

// POST /files/:id/comments/rounds — client generates `roundId` at draft time
// so a retried Send from a wobbly client is a no-op after the first success.
//
// `targetObjectId` is the id of whatever receives the round, named by `targetKind`: a bet or task
// the file is attached to (the default, as before), a flow it is pinned to, or the chat it was
// made in. The name stays so a client that sends no kind keeps working.
//
// `agent` is a round with no bet, task, flow or chat to land on: `targetObjectId` is the agent the
// reviewer picked, and the round goes to the sender's direct chat with that agent. On an `object`
// or `flow` round, `mentionAgentId` names a picked agent to wake in place of the item's driver.
export const roundTargetKindSchema = z.enum(['object', 'flow', 'chat', 'agent'])

export type RoundTargetKind = z.infer<typeof roundTargetKindSchema>

export const sendRoundSchema = z.object({
	roundId: z.string().uuid(),
	targetObjectId: z.string().uuid(),
	targetKind: roundTargetKindSchema.optional(),
	mentionAgentId: z.string().uuid().optional(),
	commentIds: z.array(z.string().uuid()).min(1).max(200),
})

export type SendRoundInput = z.infer<typeof sendRoundSchema>

// GET /files/:id/comments/receivers — the flow and chat a round can go to besides the bet or task
// the file is attached to. `receiver*` is who gets it: the flow's driver, or the agent that wrote
// the file.
export const fileRoundReceiverSchema = z.object({
	kind: z.enum(['flow', 'chat']),
	id: z.string().uuid(),
	title: z.string(),
	receiverId: z.string().uuid().nullable(),
	receiverName: z.string().nullable(),
	receiverType: z.enum(['human', 'agent']).nullable(),
})

export type FileRoundReceiver = z.infer<typeof fileRoundReceiverSchema>

export const fileRoundReceiversResponseSchema = z.object({
	receivers: z.array(fileRoundReceiverSchema),
})

export const fileCommentSchema = z.object({
	id: z.string().uuid(),
	fileId: z.string().uuid(),
	page: z.number().int().nullable(),
	positionDoc: positionDocSchema,
	selector: z.string().nullable(),
	// Always present in API responses (null for pin comments); optional in the
	// type so existing DTO fixtures stay valid.
	textAnchor: textAnchorSchema.nullable().optional(),
	// Always present in API responses (null unless made in design mode).
	designMark: designMarkSchema.nullable().optional(),
	// Always present in API responses (null when nothing was attached).
	attachments: fileCommentAttachmentsSchema.nullable().optional(),
	authorId: z.string().uuid(),
	body: z.string(),
	parentId: z.string().uuid().nullable(),
	roundId: z.string().uuid().nullable(),
	resolvedAt: z.string().nullable(),
	resolvedBy: z.string().uuid().nullable(),
	createdAt: z.string(),
	updatedAt: z.string(),
})

export type FileCommentDto = z.infer<typeof fileCommentSchema>

export const sendRoundResponseSchema = z.object({
	roundId: z.string().uuid(),
	count: z.number().int().nonnegative(),
	rollupEventId: z.number().int().nonnegative(),
	comments: z.array(fileCommentSchema),
})

export type SendRoundResponse = z.infer<typeof sendRoundResponseSchema>

// Error codes returned by the round endpoint's attaching-object validation
// (spec §Attaching-object lookup rules).
export const FILE_COMMENTS_ROUND_ERROR_CODES = {
	NO_ATTACHER: 'NO_ATTACHER',
	WRONG_TARGET: 'WRONG_TARGET',
	TARGET_ARCHIVED: 'TARGET_ARCHIVED',
	RATE_LIMITED: 'RATE_LIMITED',
	// One or more of the listed comments is gone, belongs to another file, or
	// was already sent — the client's view of the panel is out of date.
	STALE_COMMENTS: 'STALE_COMMENTS',
	// The agent a round was addressed to is not an agent of this workspace (or is the sender).
	UNKNOWN_AGENT: 'UNKNOWN_AGENT',
} as const

export type FileCommentsRoundErrorCode =
	(typeof FILE_COMMENTS_ROUND_ERROR_CODES)[keyof typeof FILE_COMMENTS_ROUND_ERROR_CODES]

// Rate limit — 10 rounds per user per rolling 60s window on the round
// endpoint, so a single wobbly client can't spam the driver's For You feed.
export const ROUND_RATE_LIMIT_PER_MINUTE = 10
export const ROUND_RATE_LIMIT_WINDOW_MS = 60_000
