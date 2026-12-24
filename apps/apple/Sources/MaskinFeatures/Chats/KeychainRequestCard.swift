import MaskinCore
import MaskinDesign
import MaskinUI
import SwiftUI

/// An agent's ask for a secret it doesn't have (the web's `KeychainRequestCard`). The person types
/// the key, or the username and password, into the card and it goes straight to the encrypted
/// vault: the value never passes through the agent or the message. It is shared with the agents in
/// this chat. Saving stops the agent's idle session and the reply message starts a fresh one that
/// has the credential in its environment.
struct KeychainRequestCard: View {
	let request: KeychainCredentialRequest
	let messageCreatedAt: Date?
	/// The agents in this chat: all may use it unless one is unticked.
	let agents: [ChatParticipant]
	/// Posts the person's reply into the chat; it is hidden from the chat, as on the web.
	let onReply: (String, ChatSendMetadata) -> Void

	@Environment(AppRuntime.self) private var runtime: AppRuntime?
	@State private var name: String
	@State private var secret = ""
	@State private var username = ""
	@State private var password = ""
	@State private var unselected: Set<String> = []
	@State private var busy = false
	@State private var error: String?
	@State private var savedName: String?
	@State private var stillRunning = false
	@State private var dismissed = false
	@State private var changingAgents = false

	init(
		request: KeychainCredentialRequest, messageCreatedAt: Date?, agents: [ChatParticipant],
		onReply: @escaping (String, ChatSendMetadata) -> Void
	) {
		self.request = request
		self.messageCreatedAt = messageCreatedAt
		self.agents = agents
		self.onReply = onReply
		_name = State(initialValue: request.suggestedName ?? "")
	}

	var body: some View {
		VStack(alignment: .leading, spacing: MaskinSpace.s6) {
			if let savedName {
				HStack(alignment: .firstTextBaseline, spacing: MaskinSpace.s3) {
					Image(systemName: "lock.fill").foregroundStyle(MaskinColor.ink4).accessibilityHidden(true)
					Text("Saved \(savedName) to the Keychain.").maskinText(.subhead).foregroundStyle(MaskinColor.ink3)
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
			} else if dismissed {
				RequestCardDeclined(
					symbol: "lock", text: notSavedLine, onAskAgain: { dismissed = false })
			} else {
				form
			}
		}
		.padding(MaskinSpace.s8)
		.frame(maxWidth: .infinity, alignment: .leading)
		.background(MaskinSurface.card, in: shape)
		.overlay(shape.strokeBorder(MaskinSurface.line, lineWidth: 1))
		.padding(.top, MaskinSpace.s3)
		.accessibilityElement(children: .contain)
		.task(id: request.sessionID) {
			guard let source = source() else { return }
			if let earlier = await source.savedName(for: request, after: messageCreatedAt) { savedName = earlier }
		}
	}

	private var shape: RoundedRectangle {
		RoundedRectangle(cornerRadius: MaskinRadius.cardXl, style: .continuous)
	}

	/// "Developer needs GITHUB_TOKEN" when the agent and the key's name are known; otherwise what the
	/// card adds.
	private var title: String {
		if let agent = agents.first?.name, agents.count == 1, let key = request.suggestedName, !key.isEmpty {
			return L10n.tr("{{agent}} needs {{key}}", ["agent": agent, "key": key])
		}
		return isLogin ? L10n.tr("Add a login to your Keychain") : L10n.tr("Add a key to your Keychain")
	}

	private var isLogin: Bool { request.kind == .login }

	/// The hint the agent gave, then what the card does with the value, one sentence after another.
	private var subtitle: String {
		var parts: [String] = []
		if let hint = request.hint { parts.append(hint) }
		if agents.count == 1 { parts.append(L10n.tr("Stored in your Keychain. Only this agent can read it.")) }
		parts.append(L10n.tr("Goes to your encrypted vault. The agent never sees it in the chat."))
		return parts.joined(separator: " ")
	}

	@ViewBuilder
	private var form: some View {
		RequestCardTitle(
			title: title,
			subtitle: subtitle,
			symbol: "lock")
		// The name stands in the title when the agent suggested a valid one; otherwise it is a field.
		if !suggestedNameIsValid {
			field("Name") {
				TextField("e.g. e-conomic", text: $name)
					.plainInput()
			}
		}
		if isLogin {
			field("Username") {
				TextField("Username", text: $username)
					.plainInput()
			}
			field("Password") {
				SecureField("Password", text: $password)
			}
		} else {
			field("Key") {
				SecureField("Paste the key", text: $secret)
			}
		}
		if !agents.isEmpty { sharedRow }
		if let message = error ?? nameProblem {
			Text(message).maskinText(.caption).foregroundStyle(MaskinColor.ink3)
		}
		VStack(spacing: MaskinSpace.s4) {
			RequestCardButton(title: busy ? "Saving…" : "Save to Keychain", primary: true, disabled: !canSave) {
				Task { await save() }
			}
			RequestCardButton(title: "Not now", disabled: busy) { dismissed = true }
		}
	}

	/// The agents that may use it, as one summary line; Change opens the per-agent toggles.
	private var sharedRow: some View {
		VStack(alignment: .leading, spacing: MaskinSpace.s2) {
			HStack(alignment: .firstTextBaseline, spacing: MaskinSpace.s4) {
				Text("Shared").maskinText(.microLabel).foregroundStyle(MaskinColor.ink4)
				Text(Self.summary(of: agents.filter { !unselected.contains($0.id) }.map(\.name)))
					.maskinText(.subhead).foregroundStyle(MaskinColor.ink2)
					.lineLimit(1)
				Spacer(minLength: MaskinSpace.s3)
				if agents.count > 1 {
					Button(changingAgents ? L10n.tr("Done") : L10n.tr("Change")) {
						withAnimation(MaskinMotion.quick) { changingAgents.toggle() }
					}
					.maskinText(.subhead).fontWeight(.semibold)
					.foregroundStyle(MaskinColor.sigInk)
					.buttonStyle(.maskinPressed)
				}
			}
			if changingAgents {
				ForEach(agents) { agent in
					Toggle(agent.name, isOn: binding(for: agent.id))
						.maskinText(.subhead).foregroundStyle(MaskinColor.ink2)
				}
			}
		}
	}

	/// "Developer, Code Reviewer, +1": the first two names and how many more.
	static func summary(of names: [String]) -> String {
		guard !names.isEmpty else { return L10n.tr("No one") }
		let shown = names.prefix(2).joined(separator: ", ")
		return names.count > 2 ? "\(shown), +\(names.count - 2)" : shown
	}

	private var suggestedNameIsValid: Bool {
		guard let suggested = request.suggestedName?.trimmingCharacters(in: .whitespaces), !suggested.isEmpty else { return false }
		return KeychainCredentialName.problem(suggested) == nil
	}

	/// Said once the card is dismissed: the name when the agent suggested a valid one, else what it asked for.
	private var notSavedLine: String {
		if suggestedNameIsValid { return L10n.tr("{{name}} not saved.", ["name": name.trimmingCharacters(in: .whitespaces)]) }
		return isLogin ? L10n.tr("The login not saved.") : L10n.tr("The key not saved.")
	}

	private func field<Content: View>(_ title: String, @ViewBuilder _ content: () -> Content) -> some View {
		VStack(alignment: .leading, spacing: MaskinSpace.s2) {
			Text(L10n.tr(title)).maskinText(.microLabel).foregroundStyle(MaskinColor.ink4)
			content()
				.maskinText(.body)
				.padding(.horizontal, MaskinSpace.s6)
				.frame(minHeight: MaskinSpace.touchMin)
				.background(MaskinSurface.grouped, in: RoundedRectangle(cornerRadius: MaskinRadius.cardXl, style: .continuous))
		}
	}

	private func binding(for id: String) -> Binding<Bool> {
		Binding(
			get: { !unselected.contains(id) },
			set: { on in if on { unselected.remove(id) } else { unselected.insert(id) } })
	}

	private var selectedIDs: [String] { agents.map(\.id).filter { !unselected.contains($0) } }

	private var nameProblem: String? {
		name.trimmingCharacters(in: .whitespaces).isEmpty ? nil : KeychainCredentialName.problem(name)
	}

	private var hasValue: Bool {
		isLogin ? !username.trimmingCharacters(in: .whitespaces).isEmpty && !password.isEmpty : !secret.isEmpty
	}

	private var canSave: Bool {
		!busy && hasValue && !selectedIDs.isEmpty && !name.trimmingCharacters(in: .whitespaces).isEmpty
			&& nameProblem == nil
	}

	private func source() -> KeychainCapturing? {
		guard let runtime, let workspaceID = runtime.environment.workspaceId else { return nil }
		let env = runtime.environment
		return APIKeychainCaptureSource(
			client: env.client, workspaceID: workspaceID, baseURL: env.baseURL, clientSource: env.clientSource,
			credentials: env.auth.credentialsProvider)
	}

	private func helper() -> HelperSessionReplying? {
		guard let runtime, let workspaceID = runtime.environment.workspaceId else { return nil }
		return APIHelperSessionSource(client: runtime.environment.client, workspaceID: workspaceID)
	}

	private func save() async {
		guard canSave, let source = source() else { return }
		busy = true
		error = nil
		defer { busy = false }
		let displayName = name.trimmingCharacters(in: .whitespacesAndNewlines)
		let value: KeychainCredentialInput.Value =
			isLogin
			? .login(username: username.trimmingCharacters(in: .whitespaces), password: password)
			: .apiKey(secret)
		do {
			let relaunched = try await source.save(
				KeychainCredentialInput(displayName: displayName, value: value, agentIDs: selectedIDs), for: request)
			// The value is gone from the screen the moment it is saved.
			secret = ""
			password = ""
			username = ""
			savedName = displayName
			if relaunched {
				let reply = request.savedReply(name: displayName)
				if request.replyToSession {
					do {
						guard let helper = helper() else { throw KeychainAccessError(L10n.tr("Couldn't reach the agent.")) }
						try await helper.continueSession(sessionID: request.sessionID, content: reply)
					} catch {
						// The credential is saved; only the agent's restart failed.
						stillRunning = true
					}
				} else {
					onReply(reply, ChatSendMetadata(hiddenFromChat: true))
				}
			} else {
				// The idle session could not be stopped, so it still has no credential.
				stillRunning = true
			}
		} catch let failure as KeychainAccessError {
			error = failure.message
		} catch {
			self.error = L10n.tr("Couldn't save. Check the name and the value, then try again.")
		}
	}
}

private extension View {
	/// No auto-capitalisation or correction (iOS only; the modifiers don't exist on macOS).
	@ViewBuilder
	func plainInput() -> some View {
		#if os(iOS)
		self.textInputAutocapitalization(.never).autocorrectionDisabled()
		#else
		self.autocorrectionDisabled()
		#endif
	}
}
