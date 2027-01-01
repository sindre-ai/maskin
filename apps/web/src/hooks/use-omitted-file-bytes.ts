import { type FileDetail, api } from '@/lib/api'
import { bytesToBase64 } from '@/lib/file-utils'
import { MAX_INLINE_FILE_SIZE_BYTES } from '@maskin/shared'
import { useEffect, useState } from 'react'

type State =
	| { status: 'ready'; file: FileDetail }
	| { status: 'loading' }
	| { status: 'unavailable' }

/** Media and pictures stream from `downloadUrl` themselves; every other type needs the bytes in hand. */
function needsBytes(mimeType: string): boolean {
	return !/^(video|audio|image)\//.test(mimeType)
}

/**
 * A read leaves the content out of a file above 10 MB. This fills it back in for the viewer by
 * streaming the bytes from the API, up to the 50 MB the API will inline elsewhere. A bigger file,
 * or one whose bytes cannot be read, comes back as `unavailable` so the viewer keeps its
 * download-only state. A file that arrived with its content is returned untouched.
 */
export function useOmittedFileBytes(file: FileDetail): State {
	const wanted =
		file.contentOmitted === true &&
		needsBytes(file.mimeType) &&
		file.sizeBytes <= MAX_INLINE_FILE_SIZE_BYTES
	const [state, setState] = useState<State>({ status: 'loading' })
	// A new version of the file (new hash or timestamp) must be fetched again.
	const version = file.contentHash ?? file.updatedAt

	// biome-ignore lint/correctness/useExhaustiveDependencies: refetch only when the file or its version changes, not on every read of it
	useEffect(() => {
		if (!wanted) return
		const controller = new AbortController()
		setState({ status: 'loading' })
		api.files
			.raw(file.workspaceId, file.id, controller.signal)
			.then((buffer) => {
				setState({
					status: 'ready',
					file: {
						...file,
						content: bytesToBase64(new Uint8Array(buffer)),
						encoding: 'base64',
						contentOmitted: false,
					},
				})
			})
			.catch(() => {
				if (!controller.signal.aborted) setState({ status: 'unavailable' })
			})
		return () => controller.abort()
	}, [wanted, file.id, file.workspaceId, version])

	if (!wanted) return { status: 'ready', file }
	// A different file than the one fetched (the viewer was reused): wait for its own bytes.
	if (state.status === 'ready' && state.file.id !== file.id) return { status: 'loading' }
	return state
}
