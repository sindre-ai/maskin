import Foundation

#if canImport(AppIntents)
	import AppIntents
	#if canImport(CoreSpotlight) && (os(iOS) || os(macOS))
		import CoreSpotlight
	#endif

	// The Siri / Shortcuts / Spotlight surface. Every intent is a thin shell over `IntentsService`
	// (unit-tested); nothing here decides anything.
	//
	// WHERE THEY RUN: intents declared in the app bundle run in the app process, started in the
	// background by the system with no UI. `MaskinIntentsPackage` makes them discoverable from the
	// app target, and an extension that links MaskinCore can include the same package, because the
	// service reads its own session from the shared Keychain and needs no app state.

	/// Process-wide access to the service. `configure` is called once by the host (the app reads
	/// its API origin from Info.plist); an intent that runs before that falls back to production.
	public enum MaskinIntentsContext {
		private static let lock = NSLock()
		nonisolated(unsafe) private static var service: IntentsService?

		/// Sign-out: drop the cached agents, thread links and Spotlight entries.
		public static func wipe() async { await current.wipe() }

		public static func configure(baseURL: URL, clientSource: String = "ios") {
			lock.withLock { service = .live(baseURL: baseURL, clientSource: clientSource) }
		}

		/// What the "What needs me?" snippet shows, for intents that live in the app target (the
		/// snippet is SwiftUI, which this module does not import).
		public static func whatNeedsMe() async -> NeedsMeSummary { await current.whatNeedsMe() }

		static var current: IntentsService {
			lock.withLock {
				if let service { return service }
				let raw = Bundle.main.object(forInfoDictionaryKey: "MaskinAPIBaseURL") as? String
				let url = raw.flatMap(URL.init(string:)) ?? URL(string: "https://maskin.io")!
				let made = IntentsService.live(baseURL: url)
				service = made
				return made
			}
		}
	}

	public struct MaskinIntentsPackage: AppIntentsPackage {}

	// MARK: Entity

	public struct AgentEntity: AppEntity {
		public static let typeDisplayRepresentation = TypeDisplayRepresentation(name: "Agent")
		public static let defaultQuery = AgentEntityQuery()

		public var id: String
		public var name: String
		public var role: String

		public init(_ agent: IntentAgent) {
			id = agent.id
			name = agent.name
			role = agent.role
		}

		public var displayRepresentation: DisplayRepresentation {
			DisplayRepresentation(title: "\(name)", subtitle: "\(role)")
		}
	}

	public struct AgentEntityQuery: EntityStringQuery {
		public init() {}

		public func entities(for identifiers: [String]) async throws -> [AgentEntity] {
			await MaskinIntentsContext.current.agents(ids: identifiers).map(AgentEntity.init)
		}

		public func entities(matching string: String) async throws -> [AgentEntity] {
			await MaskinIntentsContext.current.agents(matching: string).map(AgentEntity.init)
		}

		public func suggestedEntities() async throws -> [AgentEntity] {
			await MaskinIntentsContext.current.agents().map(AgentEntity.init)
		}
	}

	// MARK: Decision and task entities

	// What Siri and Spotlight can name besides agents. The query reads the same cache the agents
	// use (see `IntentsService.items`), so a saved Shortcut resolves offline.

	/// A decision an agent is waiting on. The id is the object's id.
	public struct DecisionEntity: AppEntity {
		public static let typeDisplayRepresentation = TypeDisplayRepresentation(name: "Decision")
		public static let defaultQuery = DecisionEntityQuery()

		public var id: String
		public var title: String
		/// The agent that asked, when its name could be resolved.
		public var agentName: String?

		public init(_ item: IntentItem) {
			id = item.id
			title = item.title
			agentName = item.subtitle
		}

		public var displayRepresentation: DisplayRepresentation {
			if let agentName { return DisplayRepresentation(title: "\(title)", subtitle: "\(agentName)") }
			return DisplayRepresentation(title: "\(title)")
		}
	}

	public struct DecisionEntityQuery: EntityStringQuery {
		public init() {}

		public func entities(for identifiers: [String]) async throws -> [DecisionEntity] {
			await MaskinIntentsContext.current.items(.decision, ids: identifiers).map(DecisionEntity.init)
		}

		public func entities(matching string: String) async throws -> [DecisionEntity] {
			await MaskinIntentsContext.current.items(.decision, matching: string).map(DecisionEntity.init)
		}

		public func suggestedEntities() async throws -> [DecisionEntity] {
			await MaskinIntentsContext.current.items(.decision).map(DecisionEntity.init)
		}
	}

	/// An open task. The id is the object's id.
	public struct TaskEntity: AppEntity {
		public static let typeDisplayRepresentation = TypeDisplayRepresentation(name: "Task")
		public static let defaultQuery = TaskEntityQuery()

		public var id: String
		public var title: String
		/// Where the task is: "In progress", "In review".
		public var status: String?

		public init(_ item: IntentItem) {
			id = item.id
			title = item.title
			status = item.subtitle
		}

		public var displayRepresentation: DisplayRepresentation {
			if let status { return DisplayRepresentation(title: "\(title)", subtitle: "\(status)") }
			return DisplayRepresentation(title: "\(title)")
		}
	}

	public struct TaskEntityQuery: EntityStringQuery {
		public init() {}

		public func entities(for identifiers: [String]) async throws -> [TaskEntity] {
			await MaskinIntentsContext.current.items(.task, ids: identifiers).map(TaskEntity.init)
		}

		public func entities(matching string: String) async throws -> [TaskEntity] {
			await MaskinIntentsContext.current.items(.task, matching: string).map(TaskEntity.init)
		}

		public func suggestedEntities() async throws -> [TaskEntity] {
			await MaskinIntentsContext.current.items(.task).map(TaskEntity.init)
		}
	}

	#if canImport(CoreSpotlight) && (os(iOS) || os(macOS))
		// Indexable: `SpotlightAgentIndex.replaceItems` donates them to Spotlight, which is what
		// lets Siri find one from a vague description. Title and subtitle come from `displayRepresentation`.
		@available(iOS 18.0, macOS 15.0, *)
		extension DecisionEntity: IndexedEntity {}
		@available(iOS 18.0, macOS 15.0, *)
		extension TaskEntity: IndexedEntity {}
	#endif

	// MARK: Open a thread

	/// Hands a `maskin://` link to the app. The app registers `handler` once its router exists;
	/// a link that arrives earlier (an intent that launched the app cold) waits in `pending`.
	@MainActor
	public enum IntentDeepLinkRelay {
		public private(set) static var pending: URL?
		private static var handler: ((URL) -> Void)?
		private static var agentHandler: ((String) -> Void)?

		/// `openAgent` is where a tapped agent with no direct thread lands (its detail).
		public static func attach(
			openAgent: @escaping (String) -> Void = { _ in }, _ handler: @escaping (URL) -> Void
		) {
			self.handler = handler
			self.agentHandler = openAgent
			if let url = pending {
				pending = nil
				handler(url)
			}
		}

		public static func open(_ url: URL) {
			if let handler { handler(url) } else { pending = url }
		}

		/// A tapped decision or task: its object page.
		public static func openObject(id: String) {
			if let link = MaskinIntentsContext.current.objectLink(id: id) { open(link.url) }
		}

		/// A tapped Spotlight result for an agent. Resolves the agent's direct thread, then opens it.
		public static func openSpotlight(identifier: String) async {
			guard let agentID = SpotlightAgentLink.agentID(fromIdentifier: identifier) else { return }
			// No direct thread yet (or the lookup failed): show the agent rather than do nothing.
			if let link = try? await MaskinIntentsContext.current.threadLink(agentID: agentID) {
				open(link.url)
			} else {
				agentHandler?(agentID)
			}
		}
	}

	// MARK: Intents

	public struct WhatNeedsMeIntent: AppIntent {
		public static let title: LocalizedStringResource = "What needs me?"
		public static let description = IntentDescription(
			"Tells you how many decisions your agents are waiting on, and the most urgent one.",
			categoryName: "For you")
		/// Decision titles are private: don't read them out on a locked device.
		public static let authenticationPolicy: IntentAuthenticationPolicy = .requiresAuthentication

		public init() {}

		public func perform() async throws -> some IntentResult & ReturnsValue<String> & ProvidesDialog {
			let summary = await MaskinIntentsContext.current.whatNeedsMe()
			return .result(value: summary.detail, dialog: IntentDialog(stringLiteral: summary.spoken))
		}
	}

	/// "The overnight brief": opens For You, where the briefing stories are. It opens the app
	/// rather than reading the brief aloud (there is no spoken-brief source yet).
	public struct OvernightBriefIntent: AppIntent {
		public static let title: LocalizedStringResource = "Overnight brief"
		public static let description = IntentDescription(
			"Opens your briefing: what your agents did overnight.", categoryName: "For you")
		public static let openAppWhenRun = true

		public init() {}

		@MainActor
		public func perform() async throws -> some IntentResult {
			if let link = MaskinIntentsContext.current.forYouLink() { IntentDeepLinkRelay.open(link.url) }
			return .result()
		}
	}

	public struct AskAgentIntent: AppIntent {
		public static let title: LocalizedStringResource = "Ask an agent"
		public static let description = IntentDescription(
			"Sends a message to one of your agents. It is queued, so it goes out even if you are offline.",
			categoryName: "Team")

		@Parameter(title: "Agent", requestValueDialog: "Which agent?")
		public var agent: AgentEntity

		@Parameter(title: "Message", requestValueDialog: "What do you want to ask?")
		public var message: String

		public static var parameterSummary: some ParameterSummary {
			Summary("Ask \(\.$agent) \(\.$message)")
		}

		public init() {}

		public init(agent: AgentEntity, message: String) {
			self.agent = agent
			self.message = message
		}

		public func perform() async throws -> some IntentResult & ProvidesDialog {
			do {
				let outcome = try await MaskinIntentsContext.current.ask(agentID: agent.id, message: message)
				let line =
					switch outcome {
					case .queued:
						L10n.tr("Queued your message for {{agent}}. It sends as soon as you're online.", ["agent": agent.name])
					case .started: L10n.tr("Started a conversation with {{agent}}.", ["agent": agent.name])
					}
				return .result(dialog: IntentDialog(stringLiteral: line))
			} catch let error as IntentsError {
				throw AgentIntentError(error.message)
			}
		}
	}

	public struct RunAgentIntent: AppIntent {
		public static let title: LocalizedStringResource = "Run an agent"
		public static let description = IntentDescription(
			"Starts one of your agents, optionally with a prompt.", categoryName: "Agents")

		@Parameter(title: "Agent", requestValueDialog: "Which agent should run?")
		public var agent: AgentEntity

		@Parameter(title: "Prompt")
		public var prompt: String?

		public static var parameterSummary: some ParameterSummary {
			Summary("Run \(\.$agent) with \(\.$prompt)")
		}

		public init() {}

		public init(agent: AgentEntity, prompt: String? = nil) {
			self.agent = agent
			self.prompt = prompt
		}

		public func perform() async throws -> some IntentResult & ProvidesDialog {
			do {
				try await MaskinIntentsContext.current.run(agentID: agent.id, prompt: prompt)
				return .result(dialog: IntentDialog(stringLiteral: L10n.tr("{{agent}} is on it.", ["agent": agent.name])))
			} catch let error as IntentsError {
				throw AgentIntentError(error.message)
			}
		}
	}

	public struct OpenAgentThreadIntent: AppIntent {
		public static let title: LocalizedStringResource = "Open an agent's chat"
		public static let description = IntentDescription(
			"Opens your conversation with an agent in Maskin.", categoryName: "Team")
		public static let openAppWhenRun = true

		@Parameter(title: "Agent", requestValueDialog: "Which agent?")
		public var agent: AgentEntity

		public static var parameterSummary: some ParameterSummary {
			Summary("Open \(\.$agent)")
		}

		public init() {}

		public init(agent: AgentEntity) { self.agent = agent }

		@MainActor
		public func perform() async throws -> some IntentResult {
			let link: DeepLink?
			do {
				link = try await MaskinIntentsContext.current.threadLink(agentID: agent.id)
			} catch let error as IntentsError {
				throw AgentIntentError(error.message)
			}
			guard let link else {
				throw AgentIntentError(
					L10n.tr("You haven't talked to {{agent}} yet. Ask them something first.", ["agent": agent.name]))
			}
			IntentDeepLinkRelay.open(link.url)
			return .result()
		}
	}

	/// What Spotlight runs when a decision is tapped in the results.
	public struct OpenDecisionIntent: OpenIntent {
		public static let title: LocalizedStringResource = "Open a decision"
		public static let description = IntentDescription(
			"Opens a decision your agents are waiting on in Maskin.", categoryName: "For you")
		public static let openAppWhenRun = true

		@Parameter(title: "Decision", requestValueDialog: "Which decision?")
		public var target: DecisionEntity

		public init() {}

		public init(target: DecisionEntity) { self.target = target }

		@MainActor
		public func perform() async throws -> some IntentResult {
			IntentDeepLinkRelay.openObject(id: target.id)
			return .result()
		}
	}

	/// What Spotlight runs when a task is tapped in the results.
	public struct OpenTaskIntent: OpenIntent {
		public static let title: LocalizedStringResource = "Open a task"
		public static let description = IntentDescription("Opens a task in Maskin.", categoryName: "Work")
		public static let openAppWhenRun = true

		@Parameter(title: "Task", requestValueDialog: "Which task?")
		public var target: TaskEntity

		public init() {}

		public init(target: TaskEntity) { self.target = target }

		@MainActor
		public func perform() async throws -> some IntentResult {
			IntentDeepLinkRelay.openObject(id: target.id)
			return .result()
		}
	}

	/// An error whose text Siri speaks and Shortcuts shows.
	public struct AgentIntentError: Error, CustomLocalizedStringResourceConvertible {
		let text: String
		init(_ text: String) { self.text = text }
		public var localizedStringResource: LocalizedStringResource { "\(text)" }
	}
#endif
