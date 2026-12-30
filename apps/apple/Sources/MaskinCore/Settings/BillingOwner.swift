import Foundation

/// `POST /api/workspaces/{id}/transfer-ownership`: the billing owner hands billing to another
/// human member. The server decides who may (owner only, human target, plan cap) and says why
/// when it refuses; that text is shown as is.
public protocol BillingOwnerAPI: Sendable {
	func transfer(workspaceId: String, newOwnerActorId: String, idempotencyKey: String) async throws
}

public struct APIBillingOwnerSource: BillingOwnerAPI {
	private let http: SettingsHTTP
	public init(http: SettingsHTTP) { self.http = http }

	public func transfer(workspaceId: String, newOwnerActorId: String, idempotencyKey: String)
		async throws
	{
		let body = try JSONEncoder().encode(["new_owner_actor_id": newOwnerActorId])
		let (data, status) = try await http.send(
			"POST", "api/workspaces/\(workspaceId)/transfer-ownership", body: body, key: idempotencyKey)
		guard status == 200 else {
			switch status {
			case 400, 403, 404, 409:
				throw SettingsError(
					SettingsHTTP.serverMessage(data) ?? "Couldn't make this person the billing owner.")
			default:
				throw SettingsHTTP.error(
					status: status, data: data, fallback: "Couldn't make this person the billing owner.")
			}
		}
	}
}

/// The words of the Make billing owner action. Same sentences as the web button.
public enum BillingOwnerCopy {
	public static let action = "Make billing owner"

	public static func firstName(_ name: String) -> String {
		name.split(separator: " ").first.map(String.init) ?? name
	}

	/// Under the action, before the person taps it.
	public static func explainer(firstName: String) -> String {
		"Make \(firstName) the billing owner of this workspace. This does not move the card: it stays on your account and keeps paying until it is changed in Stripe."
	}

	/// In the confirm step.
	public static func confirmation(firstName: String) -> String {
		"\(firstName) becomes the billing owner and you stop being it. The card on file stays yours until it is changed in Stripe."
	}

	/// On the page of the person who holds billing now.
	public static func currentOwner(name: String, isYou: Bool) -> String {
		"\(isYou ? "You're" : "\(name) is") the billing owner for this workspace."
	}
}
