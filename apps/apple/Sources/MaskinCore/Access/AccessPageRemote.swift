import Foundation
import MaskinAPI

/// A plain, user-facing failure of an access page call.
public struct AccessPageError: Error, Equatable, Sendable {
	public var message: String
	public init(_ message: String) { self.message = message }
}

/// The two routes behind the access page.
public protocol AccessPageRemote: Sendable {
	/// `GET /api/mandates/grants-page`: agents, things, one rung per agent and thing, the floors.
	func page() async throws -> AccessPageSnapshot
	/// `PUT /api/integrations/:thing/grants/:agent`: saves the rung as the integration level, which
	/// is where the gates read it until the grants table takes over. Applies to new sessions.
	func setRung(thing: String, agent: String, rung: AccessRung) async throws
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

	private func send(path: String, method: String, body: Data?) async throws -> Data {
		guard let creds = await credentials(), let workspace = creds.workspaceId else {
			throw AccessPageError("Sign in again to see this.")
		}
		var request = URLRequest(url: baseURL.appendingPathComponent(path))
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
