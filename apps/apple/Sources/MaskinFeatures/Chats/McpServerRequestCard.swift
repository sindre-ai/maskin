import MaskinCore
import MaskinDesign
import MaskinUI
import SwiftUI

/// An agent's ask to add a tool (MCP) server (the web's `McpServerRequestCard`). It shows exactly
/// what would run or be reached, and a field for each secret the server needs. Add saves the server,
/// gives it to the agent the person picked (the one that asked, unless they pick another), stops that
/// agent's idle session and posts a hidden reply to the asker (which starts a fresh session with the
/// server attached when the asker is the one it was given to). The secrets are typed here and go
/// straight into the server's settings: they never pass through the agent or the message.
struct McpServerRequestCard: View {
	let request: McpServerRequest
	/// The agent that asked: the one the server is given to, unless the person picks another.
	let agentID: String
	/// Who asked, for the title and the settled line. Nil reads "this agent".
	var agentName: String?
	let messageCreatedAt: Date?
	/// The card's own message id, so the answer can be recorded against it.
	let messageID: Int?
	/// How the card was already answered (read from the chat), so it says so after a reload.
	var answered: ChatCardAnswer.Outcome?
	/// Posts the person's reply into the chat; it is hidden from the chat, as on the web.
	let onReply: (String, ChatSendMetadata) -> Void

	@Environment(AppRuntime.self) private var runtime: AppRuntime?
	@State private var name: String
	/// The agent the person picked on the card; nil is the one that asked.
	@State private var pickedAgentID: String?
	@State private var agents: [AutomationActor] = []
	@State private var secretEnv: [String: String] = [:]
	@State private var secretHeaders: [String: String] = [:]
	@State private var busy = false
	@State private var error: String?
	/// Saved but not yet given to the agent (the second step failed): a retry only gives access.
	@State private var savedID: String?
	@State private var addedName: String?
	/// Added earlier (a reload, another device) and whether the agent has it: see `addedServer`.
	@State private var earlier: AddedMcpServer?
	@State private var declinedNow = false
	@State private var stillRunning = false

	init(
		request: McpServerRequest, agentID: String, agentName: String? = nil, messageCreatedAt: Date?, messageID: Int?,
		answered: ChatCardAnswer.Outcome?, onReply: @escaping (String, ChatSendMetadata) -> Void
	) {
		self.request = request
		self.agentID = agentID
		self.agentName = agentName
		self.messageCreatedAt = messageCreatedAt
		self.messageID = messageID
		self.answered = answered
		self.onReply = onReply
		_name = State(initialValue: request.name)
	}

	var body: some View {
		VStack(alignment: .leading, spacing: MaskinSpace.s6) {
			if let line = settledLine {
				RequestCardDeclined(
					symbol: "puzzlepiece.extension", text: line,
					onAskAgain: declined && addedName == nil && !request.replyToSession
						? { onReply(request.askAgainText, ChatSendMetadata()) } : nil)
				if stillRunning {
					Text("The agent is still running without it. Stop it from the chat, then send a message to start it again with the server.")
						.maskinText(.caption).foregroundStyle(MaskinColor.ink4)
				}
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
			agents = await source.agents()
			earlier = await source.addedServer(for: request, after: messageCreatedAt)
		}
	}

	private var shape: RoundedRectangle {
		RoundedRectangle(cornerRadius: MaskinRadius.cardXl, style: .continuous)
	}

	private var who: String {
		let trimmed = agentName?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
		return trimmed.isEmpty ? L10n.tr("this agent") : trimmed
	}

	/// Who gets the server: the pick, else the agent that asked.
	private var targetAgentID: String { pickedAgentID ?? agentID }

	private func nameOfAgent(_ id: String) -> String {
		if id == agentID { return who }
		return agents.first { $0.id == id }?.name ?? L10n.tr("the chosen agent")
	}

	/// The agents to choose from, A to Z; the asker is always there, even before the list has loaded.
	private var agentChoices: [AutomationActor] {
		var all = agents
		if !all.contains(where: { $0.id == agentID }) {
			all.append(AutomationActor(id: agentID, name: who, isAgent: true))
		}
		return all.sorted { $0.name.localizedCaseInsensitiveCompare($1.name) == .orderedAscending }
	}

	private var declined: Bool { declinedNow || answered == .declined }

	/// Saved but not given to the agent: only the grant is left, so no secrets are asked for again.
	private var savedServerID: String? { savedID ?? (earlier.flatMap { $0.givenToAgent ? nil : $0.id }) }

	/// What to say once the card has been answered; nil while it asks.
	private var settledLine: String? {
		if let addedName { return L10n.tr("{{name}} allowed for {{agent}}.", ["name": addedName, "agent": nameOfAgent(targetAgentID)]) }
		// Only "given" counts as done: a server saved whose grant failed offers to give it instead.
		if let earlier, let givenTo = earlier.givenTo { return L10n.tr("{{name}} allowed for {{agent}}.", ["name": earlier.name, "agent": nameOfAgent(givenTo)]) }
		if answered == .done { return L10n.tr("{{name}} allowed for {{agent}}.", ["name": request.name, "agent": nameOfAgent(targetAgentID)]) }
		if declined { return L10n.tr("{{name}} declined for {{agent}}.", ["name": request.name, "agent": who]) }
		return nil
	}

	@ViewBuilder
	private var form: some View {
		RequestCardTitle(
			title: L10n.tr("Add the {{name}} tool server?", ["name": request.name]),
			subtitle: [agentName.flatMap { $0.isEmpty ? nil : L10n.tr("Asked for by {{name}}.", ["name": $0]) }, request.hint]
				.compactMap { $0 }.joined(separator: " "),
			symbol: "puzzlepiece.extension")
		VStack(alignment: .leading, spacing: MaskinSpace.s3) {
			if let commandLine = request.commandLine {
				RequestCardRow(label: "Runs inside the agent", value: commandLine, monospaced: true)
			}
			if let url = request.url {
				RequestCardRow(label: "Connects to", value: url, monospaced: true)
			}
			ForEach(request.givenValues, id: \.self) { line in
				RequestCardRow(label: "Given", value: line, monospaced: true)
			}
			RequestCardRow(label: "Access", value: L10n.tr("Full access"))
		}
		HStack(alignment: .firstTextBaseline, spacing: MaskinSpace.s4) {
			Text("Give to").maskinText(.microLabel).foregroundStyle(MaskinColor.ink4)
			Spacer(minLength: MaskinSpace.s3)
			Picker("Give to agent", selection: Binding(get: { targetAgentID }, set: { pickedAgentID = $0 })) {
				ForEach(agentChoices) { Text($0.name).tag($0.id) }
			}
			.pickerStyle(.menu)
			.disabled(busy)
		}
		if savedServerID != nil {
			Text("The server is added. Give it to the agent you picked to finish; nothing more to type.")
				.maskinText(.caption).foregroundStyle(MaskinColor.ink4)
		} else {
			field(L10n.tr("Name")) {
				TextField("Name", text: $name).plainInput()
			}
			ForEach(request.secretEnv, id: \.self) { key in
				field(key) {
					SecureField("Paste the value", text: binding($secretEnv, key)).textContentType(.password)
				}
			}
			ForEach(request.secretHeaders, id: \.self) { key in
				field(key) {
					SecureField("Paste the value", text: binding($secretHeaders, key)).textContentType(.password)
				}
			}
			if !request.secretEnv.isEmpty || !request.secretHeaders.isEmpty {
				Text("What you type goes straight into the server's settings, so the agent never sees it.")
					.maskinText(.caption).foregroundStyle(MaskinColor.ink4)
			}
		}
		if let error {
			Text(error).maskinText(.caption).foregroundStyle(MaskinColor.ink3)
		}
		VStack(spacing: MaskinSpace.s4) {
			choice(busy ? "Adding…" : (savedServerID != nil ? "Give access" : "Add"), primary: true, enabled: canAdd) {
				await add()
			}
			choice("Not now", primary: false, enabled: !busy) { await decline() }
		}
	}

	private func field<Content: View>(_ title: String, @ViewBuilder _ content: () -> Content) -> some View {
		VStack(alignment: .leading, spacing: MaskinSpace.s2) {
			Text(title).maskinText(.microLabel).foregroundStyle(MaskinColor.ink4)
			content()
				.maskinText(.body)
				.padding(.horizontal, MaskinSpace.s6)
				.frame(minHeight: MaskinSpace.touchMin)
				.background(MaskinSurface.grouped, in: RoundedRectangle(cornerRadius: MaskinRadius.cardXl, style: .continuous))
		}
	}

	private func binding(_ values: Binding<[String: String]>, _ key: String) -> Binding<String> {
		Binding(get: { values.wrappedValue[key] ?? "" }, set: { values.wrappedValue[key] = $0 })
	}

	private func choice(
		_ title: String, primary: Bool, enabled: Bool, action: @escaping () async -> Void
	) -> some View {
		Button {
			MaskinHaptics.play(.light)
			Task { await action() }
		} label: {
			Text(LocalizedStringKey(title))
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
				.opacity(enabled ? 1 : 0.35)
		}
		.buttonStyle(.maskinPressed(.shrink))
		.disabled(!enabled)
	}

	private var canAdd: Bool {
		// Once saved the secrets are cleared, so a retry after a failed grant only needs a name.
		!busy && !name.trimmingCharacters(in: .whitespaces).isEmpty
			&& (savedServerID != nil || request.isComplete(env: secretEnv, headers: secretHeaders))
	}

	private func source() -> McpServerAdding? {
		guard let runtime, let workspaceID = runtime.environment.workspaceId else { return nil }
		let env = runtime.environment
		return APIMcpServerSource(
			client: env.client, workspaceID: workspaceID, baseURL: env.baseURL, clientSource: env.clientSource,
			credentials: env.auth.credentialsProvider)
	}

	private func helper() -> HelperSessionReplying? {
		guard let runtime, let workspaceID = runtime.environment.workspaceId else { return nil }
		return APIHelperSessionSource(client: runtime.environment.client, workspaceID: workspaceID)
	}

	private func add() async {
		guard canAdd, let source = source() else { return }
		busy = true
		error = nil
		defer { busy = false }
		let displayName = name.trimmingCharacters(in: .whitespacesAndNewlines)
		do {
			let id: String
			if let savedServerID {
				id = savedServerID
			} else {
				id = try await source.save(
					name: displayName, server: request.server(env: secretEnv, headers: secretHeaders))
				savedID = id
				// The values are gone from the screen the moment they are saved.
				secretEnv = [:]
				secretHeaders = [:]
			}
			let target = targetAgentID
			let relaunched = try await source.allow(serverID: id, for: request, agentID: target, askingAgentID: agentID)
			addedName = displayName
			guard relaunched else {
				// The idle session could not be stopped, so it still lacks the server.
				stillRunning = true
				return
			}
			// Given to someone else: the asker was not restarted, so it is told who has it and carries on.
			let givenElsewhere = target != agentID
			let reply = request.addedReply(name: displayName, givenTo: givenElsewhere ? nameOfAgent(target) : nil)
			let card = messageID.map { ChatCardAnswer(messageID: $0, outcome: .done) }
			if request.replyToSession {
				do {
					if givenElsewhere {
						guard let card, let helper = helper() else { throw KeychainAccessError("") }
						try await helper.sendInput(sessionID: request.sessionID, content: reply, cardAnswer: card)
					} else {
						try await helper()?.continueSession(sessionID: request.sessionID, content: reply)
					}
				} catch {
					// The server is added and given; only the agent's restart failed.
					stillRunning = true
				}
			} else {
				onReply(reply, ChatSendMetadata(hiddenFromChat: true, cardAnswer: card))
			}
		} catch let failure as KeychainAccessError {
			error = failure.message
		} catch {
			self.error = L10n.tr("Couldn't add. Try again.")
		}
	}

	private func decline() async {
		let card = messageID.map { ChatCardAnswer(messageID: $0, outcome: .declined) }
		guard request.replyToSession else {
			declinedNow = true
			onReply(request.declinedReply, ChatSendMetadata(hiddenFromChat: true, cardAnswer: card))
			return
		}
		guard let card, let helper = helper() else { return }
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
