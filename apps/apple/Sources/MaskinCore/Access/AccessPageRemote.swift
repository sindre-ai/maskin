import Foundation
import MaskinAPI

/// A plain, user-facing failure of an access page call.
public struct AccessPageError: Error, Equatable, Sendable {
	public var message: String
	public init(_ message: String) { self.message = message }
}

/// The routes behind the access page.
public protocol AccessPageRemote: Sendable {
	/// `GET /api/mandates/grants-page`: agents, things, one rung per agent and thing, the floors.
	func page() async throws -> AccessPageSnapshot
	/// `PUT /api/integrations/:thing/grants/:agent`: saves the rung as the integration level, which
	/// is where the gates read it until the grants table takes over. Applies to new sessions.
	func setRung(thing: String, agent: String, rung: AccessRung) async throws
	/// `GET /api/mandates/who-may?thing=`: the rules that narrow one thing, each with its sentence.
	func whoMay(thing: String) async throws -> WhoMaySheetData
	/// `POST /api/mandates/rows`: sets one rule. A second write for the same scope replaces it.
	func saveRule(_ draft: WhoMayRuleDraft) async throws
	/// `DELETE /api/mandates/rows/:id`: removes one rule.
	func removeRule(id: String) async throws
	/// `GET /api/held-sends`: the actions waiting in their window, then those that settled in the last 7 days.
	func heldActions() async throws -> [HeldAction]
	/// `POST /api/held-sends/:id/cancel`: cancels an action that is still waiting. A person only.
	func cancelHeldAction(id: String) async throws
	/// `POST /api/held-sends/:id/not-gone`: Mark wrong on an action that went out. A person only.
	func markHeldActionWrong(id: String) async throws
	/// `GET /api/access/agents/:id/activity-today`: what one agent did today against its caps and
	/// what waits to go out. Any member may read it.
	func activityToday(agent: String) async throws -> AgentActivityToday
	/// `PUT /api/access/agents/:id/limits`: the send cap, spend cap and cancel window of one agent.
	/// A person who is an admin or owner only. Answers with the refreshed activity.
	func setAgentLimits(agent: String, limits: AgentLimitsDraft) async throws -> AgentActivityToday
	/// `POST /api/access/stop`: stops one agent, or every agent when `agent` is nil. A person only.
	func stop(agent: String?) async throws
	/// `POST /api/access/resume`: resumes one agent, or the workspace Stop when `agent` is nil.
	func resume(agent: String?) async throws
	/// `GET /api/access/protections`: the switches of the new protections with their 30-day counts.
	/// Only a person who is an admin or owner may read it.
	func protections() async throws -> [AccessProtection]
	/// `PUT /api/access/protections`: one switch on, or back to counting only.
	func setProtection(_ protection: String, on: Bool) async throws
	/// `POST /api/access/protections/turn-all-on`.
	func turnAllProtectionsOn() async throws
	/// `POST /api/mandates/tools/:thing/approve-changes`: a person approves the changed tool
	/// definitions of one tool server. It changes no rung.
	func approveToolChanges(thing: String) async throws
	/// `POST /api/mandates/tools/:thing/trust`: a person trusts a tool server as it is now.
	func trustToolServer(thing: String) async throws
	/// `POST /api/mandates/tools/:thing/flag`: blocks the changed or new tools (or a whole server).
	func flagToolServer(thing: String) async throws
	/// `POST /api/mandates/tools/:thing/lift-flag`: a person lifts a flag. It does not approve.
	func liftToolFlag(thing: String) async throws
}

/// Production `AccessPageRemote`. Hand-rolled over `URLSession` because the generated client does
/// not carry the page route; the credentials stay here.
public struct URLSessionAccessPage: AccessPageRemote {
	private let baseURL: URL
	private let clientSource: String
	private let credentials: MaskinCredentialsProvider
	private let session: URLSession

	static let timeout: TimeInterval = 30

	public init(
		baseURL: URL, clientSource: String, credentials: @escaping MaskinCredentialsProvider,
		session: URLSession = .shared
	) {
		self.baseURL = baseURL
		self.clientSource = clientSource
		self.credentials = credentials
		self.session = session
	}

	public func page() async throws -> AccessPageSnapshot {
		let data = try await send(path: "api/mandates/grants-page", method: "GET", body: nil)
		do {
			return try JSONDecoder().decode(AccessPageSnapshot.self, from: data)
		} catch {
			throw AccessPageError("The server's answer could not be read.")
		}
	}

	public func setRung(thing: String, agent: String, rung: AccessRung) async throws {
		guard let access = rung.integrationAccess else {
			throw AccessPageError("That rung is not available here.")
		}
		let body = try JSONSerialization.data(withJSONObject: ["access": access])
		_ = try await send(path: "api/integrations/\(thing)/grants/\(agent)", method: "PUT", body: body)
	}

	public func whoMay(thing: String) async throws -> WhoMaySheetData {
		let data = try await send(
			path: "api/mandates/who-may", method: "GET", body: nil,
			query: [URLQueryItem(name: "thing", value: thing)])
		do {
			return try JSONDecoder().decode(WhoMaySheetData.self, from: data)
		} catch {
			throw AccessPageError("The server's answer could not be read.")
		}
	}

	public func protections() async throws -> [AccessProtection] {
		let data = try await send(path: "api/access/protections", method: "GET", body: nil)
		do {
			return try JSONDecoder().decode(AccessProtectionsResponse.self, from: data).protections
		} catch {
			throw AccessPageError("The server's answer could not be read.")
		}
	}

	public func heldActions() async throws -> [HeldAction] {
		let data = try await send(path: "api/held-sends", method: "GET", body: nil)
		do {
			return try JSONDecoder().decode(HeldActionsResponse.self, from: data).heldSends
		} catch {
			throw AccessPageError("The server's answer could not be read.")
		}
	}

	public func activityToday(agent: String) async throws -> AgentActivityToday {
		let data = try await send(
			path: "api/access/agents/\(agent)/activity-today", method: "GET", body: nil)
		return try Self.decodeActivity(data)
	}

	public func setAgentLimits(agent: String, limits: AgentLimitsDraft) async throws
		-> AgentActivityToday
	{
		let body = try JSONSerialization.data(withJSONObject: limits.body)
		let data = try await send(
			path: "api/access/agents/\(agent)/limits", method: "PUT", body: body)
		return try Self.decodeActivity(data)
	}

	static func decodeActivity(_ data: Data) throws -> AgentActivityToday {
		do {
			return try JSONDecoder().decode(AgentActivityToday.self, from: data)
		} catch {
			throw AccessPageError("The server's answer could not be read.")
		}
	}

	public func cancelHeldAction(id: String) async throws {
		let body = try JSONSerialization.data(withJSONObject: [String: String]())
		_ = try await send(path: "api/held-sends/\(id)/cancel", method: "POST", body: body)
	}

	public func markHeldActionWrong(id: String) async throws {
		let body = try JSONSerialization.data(withJSONObject: [String: String]())
		_ = try await send(path: "api/held-sends/\(id)/not-gone", method: "POST", body: body)
	}

	public func saveRule(_ draft: WhoMayRuleDraft) async throws {
		var object: [String: Any] = ["kind": draft.kind, "tier": draft.tier]
		object["agent_id"] = draft.agentId ?? NSNull()
		object["audience"] = draft.audience ?? NSNull()
		object["initiator"] = draft.initiator ?? NSNull()
		object["max_amount"] = draft.maxAmount ?? NSNull()
		object["max_per_day"] = draft.maxPerDay ?? NSNull()
		object["action_types"] = draft.actionTypes ?? NSNull()
		let body = try JSONSerialization.data(withJSONObject: object)
		_ = try await send(path: "api/mandates/rows", method: "POST", body: body)
	}

	public func removeRule(id: String) async throws {
		_ = try await send(path: "api/mandates/rows/\(id)", method: "DELETE", body: nil)
	}

	public func stop(agent: String?) async throws {
		_ = try await send(path: "api/access/stop", method: "POST", body: Self.agentBody(agent))
	}

	public func resume(agent: String?) async throws {
		_ = try await send(path: "api/access/resume", method: "POST", body: Self.agentBody(agent))
	}

	/// `{"agent_id": "<id>"}` for one agent, `{}` for the whole workspace (the server reads a left
	/// out agent as the whole workspace).
	static func agentBody(_ agent: String?) throws -> Data {
		var body: [String: String] = [:]
		if let agent { body["agent_id"] = agent }
		return try JSONSerialization.data(withJSONObject: body)
	}

	public func setProtection(_ protection: String, on: Bool) async throws {
		let body = try JSONSerialization.data(withJSONObject: [
			"protection": protection, "mode": on ? "on" : "shadow",
		])
		_ = try await send(path: "api/access/protections", method: "PUT", body: body)
	}

	public func turnAllProtectionsOn() async throws {
		let body = try JSONSerialization.data(withJSONObject: [String: String]())
		_ = try await send(path: "api/access/protections/turn-all-on", method: "POST", body: body)
	}

	public func approveToolChanges(thing: String) async throws {
		_ = try await send(path: "api/mandates/tools/\(thing)/approve-changes", method: "POST", body: nil)
	}

	public func trustToolServer(thing: String) async throws {
		_ = try await send(path: "api/mandates/tools/\(thing)/trust", method: "POST", body: nil)
	}

	public func flagToolServer(thing: String) async throws {
		let body = try JSONSerialization.data(withJSONObject: [String: String]())
		_ = try await send(path: "api/mandates/tools/\(thing)/flag", method: "POST", body: body)
	}

	public func liftToolFlag(thing: String) async throws {
		let body = try JSONSerialization.data(withJSONObject: [String: String]())
		_ = try await send(path: "api/mandates/tools/\(thing)/lift-flag", method: "POST", body: body)
	}

	private func send(
		path: String, method: String, body: Data?, query: [URLQueryItem] = []
	) async throws -> Data {
		guard let creds = await credentials(), let workspace = creds.workspaceId else {
			throw AccessPageError("Sign in again to see this.")
		}
		var components = URLComponents(
			url: baseURL.appendingPathComponent(path), resolvingAgainstBaseURL: false)
		if !query.isEmpty { components?.queryItems = query }
		guard let url = components?.url else { throw AccessPageError("Couldn't load the page.") }
		var request = URLRequest(url: url)
		request.httpMethod = method
		request.setValue("Bearer \(creds.apiKey)", forHTTPHeaderField: "Authorization")
		request.setValue(workspace, forHTTPHeaderField: "X-Workspace-Id")
		request.setValue(clientSource, forHTTPHeaderField: "X-Client-Source")
		request.setValue("application/json", forHTTPHeaderField: "Accept")
		if let body {
			request.httpBody = body
			request.setValue("application/json", forHTTPHeaderField: "Content-Type")
			request.setValue(UUID().uuidString, forHTTPHeaderField: "Idempotency-Key")
		}
		request.timeoutInterval = Self.timeout
		let data: Data
		let response: URLResponse
		do {
			(data, response) = try await session.data(for: request)
		} catch {
			throw AccessPageError("Couldn't reach the server. Check your connection.")
		}
		guard let http = response as? HTTPURLResponse else {
			throw AccessPageError("Couldn't load the page.")
		}
		guard (200..<300).contains(http.statusCode) else {
			throw AccessPageError(Self.message(status: http.statusCode))
		}
		return data
	}

	static func message(status: Int) -> String {
		switch status {
		case 401: "Sign in again to see this."
		case 403: "Only a person who is an admin or owner can change this."
		default: "Couldn't save that. Nothing changed."
		}
	}
}
