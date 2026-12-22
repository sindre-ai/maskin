import MaskinCore
import MaskinDesign
import MaskinUI

extension ChatStore {
	/// Saves taking a link preview off one of your messages, or putting it back. Nil until the message is saved on the
	/// server (it has no number yet) or where there is no app to talk to (previews, snapshots). The chat and its reply
	/// threads both pass this to `MessageRow`, so the same message has Remove preview and Undo in either place.
	func previewRemover(for message: ChatMessage, runtime: AppRuntime?) -> (@MainActor (String, Bool) async -> Bool)? {
		guard let env = runtime?.environment, let messageID = message.serverID else { return nil }
		let previews = APILinkPreviews(
			baseURL: env.baseURL, clientSource: env.clientSource, credentials: env.auth.credentialsProvider)
		let conversationID = conversationID
		return { address, removed in
			do {
				try await previews.setRemoved(
					conversationID: conversationID, messageID: messageID, address: address, removed: removed)
				return true
			} catch {
				MaskinHaptics.play(.warning)
				return false
			}
		}
	}
}
