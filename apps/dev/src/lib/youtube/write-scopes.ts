import type { Database } from '@maskin/db'
import { YoutubeError } from '../integrations/providers/youtube/errors'
import { parseScopes } from '../integrations/scope-drift'
import type { YoutubeActionKind } from './actions'
import { readYoutubeGrantedScope } from './granted-scope'

const SCOPE_BASE = 'https://www.googleapis.com/auth/'
const UPLOAD = `${SCOPE_BASE}youtube.upload`
const FORCE_SSL = `${SCOPE_BASE}youtube.force-ssl`
const MANAGE = `${SCOPE_BASE}youtube`

/**
 * The Google scope each write needs, as the provider config explains it: uploads need
 * youtube.upload, comments, playlists, captions, video edits and deletes need youtube.force-ssl,
 * and likes and thumbnails need youtube.
 */
export const YOUTUBE_WRITE_SCOPE: Record<YoutubeActionKind, string> = {
	upload_video: UPLOAD,
	publish_video: FORCE_SSL,
	update_video_metadata: FORCE_SSL,
	delete_video: FORCE_SSL,
	set_thumbnail: MANAGE,
	like: MANAGE,
	create_playlist: FORCE_SSL,
	add_to_playlist: FORCE_SSL,
	remove_from_playlist: FORCE_SSL,
	delete_playlist: FORCE_SSL,
	post_comment: FORCE_SSL,
	reply_to_comment: FORCE_SSL,
	delete_comment: FORCE_SSL,
	moderate_comment: FORCE_SSL,
	upload_caption: FORCE_SSL,
	replace_caption: FORCE_SSL,
	delete_caption: FORCE_SSL,
}

/**
 * Refuse a write the stored grant cannot do, before an approval card exists. Without this a person
 * approves a card and the write then ends as failed with Google's 403.
 */
export async function assertYoutubeWriteScope(
	db: Database,
	params: { workspaceId: string; integrationId: string; actorId: string; kind: YoutubeActionKind },
): Promise<void> {
	const granted = await readYoutubeGrantedScope(
		db,
		params.workspaceId,
		params.integrationId,
		params.actorId,
	)
	if (granted === undefined) return
	const needed = YOUTUBE_WRITE_SCOPE[params.kind]
	if (parseScopes(granted).has(needed)) return
	const permission = needed === UPLOAD ? 'upload' : 'manage'
	throw new YoutubeError({
		code: 'RECONSENT_REQUIRED',
		message: `The connected YouTube account has not allowed this change (missing ${needed.replace(SCOPE_BASE, '')}). Reconnect YouTube and allow ${permission} access.`,
		integration_id: params.integrationId,
		hint: 'Ask a workspace member to reconnect YouTube in Settings → Integrations and allow upload and manage access. No approval card was created.',
	})
}
