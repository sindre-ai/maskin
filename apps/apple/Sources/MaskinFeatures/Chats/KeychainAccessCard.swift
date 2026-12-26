import MaskinCore
import MaskinDesign
import MaskinUI
import SwiftUI

/// An agent's ask to use a credential from the Keychain (the web's `KeychainAccessRequestCard`).
/// Allow in this chat / Always allow / Not now. Whether it was already answered is read from the
/// credential's grants, so a card scrolled back to says so instead of offering the buttons again.
/// Allow stops the agent's idle session and the reply message starts a fresh one with the
/// credential in its environment; the agent never sees the value.
struct KeychainAccessCard: View {
	let request: KeychainAccessRequest
	let agentID: String
	let conversationID: String
	/// The card's own message id, so a decline can be recorded against it.
	let messageID: Int?
	/// How the card was already answered (read from the chat), so it says so after a reload.
	var answered: ChatCardAnswer.Outcome?
	/// Posts the person's reply into the chat; it is hidden from the chat, as on the web.
	let onReply: (String, ChatSendMetadata) -> Void

	@Environment(AppRuntime.self) private var runtime: AppRuntime?
	@State private var state: KeychainAccessState = .unknown
	@State private var busy = false
	@State private var error: String?
	@State private var declinedNow = false
	@State private var stillRunning = false

	var body: some View {
		VStack(alignment: .leading, spacing: MaskinSpace.s6) {
			if let line = settledLine {
				HStack(alignment: .firstTextBaseline, spacing: MaskinSpace.s3) {
					Image(systemName: "lock.fill").foregroundStyle(MaskinColor.ink4).accessibilityHidden(true)
					Text(line).maskinText(.subhead).foregroundStyle(MaskinColor.ink3)
				}
				.accessibilityElement(children: .combine)
				if stillRunning {
					Text(
						request.replyToSession
							? L10n.tr("Saved, but the agent didn't pick it up. Ask it to carry on from its own thread.")
							: L10n.tr(
								"The agent is still running without it. Stop it from the chat, then send a message to start it again with the credential."
							))
						.maskinText(.caption).foregroundStyle(MaskinColor.ink4)
				}
			} else {
				VStack(alignment: .leading, spacing: MaskinSpace.s2) {
					Text("Let this agent use \(request.credentialName)?")
						.maskinText(.headline).foregroundStyle(MaskinColor.ink)
						.fixedSize(horizontal: false, vertical: true)
					Text(explanation).maskinText(.caption).foregroundStyle(MaskinColor.ink4)
						.fixedSize(horizontal: false, vertical: true)
				}
				if let error {
					Text(error).maskinText(.caption).foregroundStyle(MaskinColor.ink3)
				}
				VStack(spacing: MaskinSpace.s4) {
					// A helper another agent started has no chat of its own to scope an Allow to.
					if !request.replyToSession { choice("Allow in this chat", primary: true) { await allow(.chat) } }
					choice("Always allow", primary: request.replyToSession) { await allow(.always) }
					choice("Not now", primary: false) { await decline() }
				}
			}
		}
		.padding(MaskinSpace.s8)
		.frame(maxWidth: .infinity, alignment: .leading)
		.background(MaskinSurface.card, in: shape)
		.overlay(shape.strokeBorder(MaskinSurface.line, lineWidth: 1))
		.padding(.top, MaskinSpace.s3)
		.accessibilityElement(children: .contain)
		.task(id: request.integrationID) { await refresh() }
	}

	private var shape: RoundedRectangle {
		RoundedRectangle(cornerRadius: MaskinRadius.cardXl, style: .continuous)
	}

	private var declined: Bool { declinedNow || answered == .declined }

	private var explanation: String {
		let hint = request.hint.map { $0 + " " } ?? ""
		return hint + L10n.tr("It stays in your encrypted vault and the agent never sees the value in the chat.")
	}

	/// What to say once the card has been answered (or its credential is gone); nil while it asks.
	private var settledLine: String? {
		if declined { return L10n.tr("Declined {{name}}.", ["name": request.credentialName]) }
		switch state {
		case .allowed(.chat):
			return L10n.tr("Allowed {{name}} for this agent in this chat only.", ["name": request.credentialName])
		case .allowed(.always):
			return L10n.tr(
				"Allowed {{name}} for this agent. It stays until you remove it.", ["name": request.credentialName])
		case .gone: return L10n.tr("{{name}} is no longer in the Keychain.", ["name": request.credentialName])
		case .unknown, .ask: return nil
		}
	}

	private func choice(_ title: String, primary: Bool, action: @escaping () async -> Void) -> some View {
		Button {
			MaskinHaptics.play(.light)
			Task { await action() }
		} label: {
			Text(L10n.tr(title))
				.maskinText(.subhead).fontWeight(.semibold)
				.foregroundStyle(primary ? MaskinSurface.onInverse : MaskinColor.ink)
				.frame(maxWidth: .infinity, minHeight: MaskinSpace.touchMin)
				.background {
					if primary {
						Capsule().fill(MaskinSurface.inverse)
					} else {
						Capsule().strokeBorder(MaskinSurface.line, lineWidth: 1)
					}
				}
				.opacity(busy ? 0.35 : 1)
		}
		.buttonStyle(.maskinPressed(.shrink))
		.disabled(busy)
	}

	private func source() -> KeychainAccessing? {
		guard let runtime, let workspaceID = runtime.environment.workspaceId else { return nil }
		return APIKeychainAccessSource(client: runtime.environment.client, workspaceID: workspaceID)
	}

	private func refresh() async {
		guard let source = source() else { return }
		state = await source.state(for: request, agentID: agentID, conversationID: conversationID)
	}

	private func allow(_ scope: KeychainAccessScope) async {
		guard let source = source() else { return }
		busy = true
		error = nil
		defer { busy = false }
		do {
			let relaunched = try await source.allow(request, scope: scope)
			state = .allowed(scope)
			if relaunched {
				if request.replyToSession {
					do {
						// Without a helper client the follow-up cannot go, and it must not look sent.
						guard let helper = helper() else { throw KeychainAccessError(L10n.tr("Couldn't reach the agent.")) }
						try await helper.continueSession(
							sessionID: request.sessionID, content: request.allowedReply(scope: scope))
					} catch {
						// The grant is saved; only the agent's restart failed.
						stillRunning = true
					}
				} else {
					onReply(request.allowedReply(scope: scope), ChatSendMetadata(hiddenFromChat: true))
				}
			} else {
				// The idle session could not be stopped, so it still lacks the credential.
				stillRunning = true
			}
		} catch let failure as KeychainAccessError {
			error = failure.message
		} catch {
			self.error = L10n.tr("Couldn't allow it. Try again.")
		}
	}

	private func decline() async {
		let card = messageID.map { ChatCardAnswer(messageID: $0, outcome: .declined) }
		guard request.replyToSession else {
			declinedNow = true
			onReply(request.declinedReply, ChatSendMetadata(hiddenFromChat: true, cardAnswer: card))
			return
		}
		guard let card, let helper = helper() else {
			error = L10n.tr("Couldn't tell the agent. Try again.")
			return
		}
		busy = true
		error = nil
		defer { busy = false }
		do {
			try await helper.sendInput(sessionID: request.sessionID, content: request.declinedReply, cardAnswer: card)
			declinedNow = true
		} catch let failure as KeychainAccessError {
			error = failure.message
		} catch {
			self.error = L10n.tr("Couldn't tell the agent. Try again.")
		}
	}

	private func helper() -> HelperSessionReplying? {
		guard let runtime, let workspaceID = runtime.environment.workspaceId else { return nil }
		return APIHelperSessionSource(client: runtime.environment.client, workspaceID: workspaceID)
	}
}
