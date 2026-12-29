import Foundation
import Testing

@testable import MaskinCore

private final class FakeBillingOwnerAPI: BillingOwnerAPI, @unchecked Sendable {
	private let lock = NSLock()
	private var _transfers: [String] = []
	var failure: SettingsError?
	var transfers: [String] { lock.withLock { _transfers } }

	func transfer(workspaceId: String, newOwnerActorId: String, idempotencyKey: String) async throws {
		lock.withLock { _transfers.append(newOwnerActorId) }
		if let failure { throw failure }
	}
}

@MainActor
@Suite("Make billing owner")
struct BillingOwnerTests {
	private func make(
		billingOwner: String?, me: String = "me", api: FakeBillingOwnerAPI = FakeBillingOwnerAPI(),
		refreshed: RefreshCounter = RefreshCounter()
	) async -> MembersStore {
		let fake = FakeSettings()
		fake.members = [
			member("me", "Me Myself", .owner), member("m", "Mo Member"),
			member("a", "Ari Admin", .admin), member("ag", "Relay", .member, agent: true),
		]
		let store = MembersStore(
			api: fake, workspaceId: "ws", currentRole: .owner, currentActorId: me,
			billingOwnerId: billingOwner, billingOwnerAPI: api,
			refreshWorkspaces: { refreshed.count += 1 })
		await store.load()
		return store
	}

	private func person(_ store: MembersStore, _ id: String) -> WorkspaceMember {
		store.members.first { $0.id == id }!
	}

	@Test("the billing owner sees the action on another person, not on themselves or an agent")
	func shownToBillingOwner() async {
		let store = await make(billingOwner: "me")
		#expect(store.canMakeBillingOwner(person(store, "m")))
		#expect(store.canMakeBillingOwner(person(store, "a")))
		#expect(!store.canMakeBillingOwner(person(store, "me")))
		#expect(!store.canMakeBillingOwner(person(store, "ag")))
	}

	@Test("nobody else sees it, and nobody does when no one holds billing")
	func hiddenForOthers() async {
		let other = await make(billingOwner: "a")
		#expect(other.members.allSatisfy { !other.canMakeBillingOwner($0) })
		let none = await make(billingOwner: nil)
		#expect(none.members.allSatisfy { !none.canMakeBillingOwner($0) })
	}

	@Test("a successful transfer moves the billing owner and refreshes the workspaces")
	func transfers() async {
		let api = FakeBillingOwnerAPI()
		let refreshed = RefreshCounter()
		let store = await make(billingOwner: "me", api: api, refreshed: refreshed)
		#expect(await store.makeBillingOwner(person(store, "m")) == true)
		#expect(api.transfers == ["m"])
		#expect(store.isBillingOwner(person(store, "m")))
		#expect(!store.isBillingOwner(person(store, "me")))
		#expect(!store.canMakeBillingOwner(person(store, "a")))
		#expect(refreshed.count == 1)
		#expect(store.actionError == nil)
	}

	@Test("the server's refusal text is shown and billing stays put")
	func refused() async {
		let api = FakeBillingOwnerAPI()
		api.failure = SettingsError("Mo is already at the owner limit of the plan.")
		let store = await make(billingOwner: "me", api: api)
		#expect(await store.makeBillingOwner(person(store, "m")) == false)
		#expect(store.actionError == "Mo is already at the owner limit of the plan.")
		#expect(store.isBillingOwner(person(store, "me")))
	}

	@Test("a gated call makes no request")
	func gatedNoRequest() async {
		let api = FakeBillingOwnerAPI()
		let store = await make(billingOwner: "a", api: api)
		#expect(await store.makeBillingOwner(person(store, "m")) == false)
		#expect(api.transfers.isEmpty)
	}

	@Test("the words match the web button")
	func copy() {
		#expect(BillingOwnerCopy.action == "Make billing owner")
		#expect(BillingOwnerCopy.firstName("Mo Member") == "Mo")
		#expect(
			BillingOwnerCopy.confirmation(firstName: "Mo")
				== "Mo becomes the billing owner and you stop being it. The card on file stays yours until it is changed in Stripe.")
		#expect(
			BillingOwnerCopy.explainer(firstName: "Mo")
				== "Make Mo the billing owner of this workspace. This does not move the card: it stays on your account and keeps paying until it is changed in Stripe.")
		#expect(BillingOwnerCopy.currentOwner(name: "Me Myself", isYou: true) == "You're the billing owner for this workspace.")
		#expect(BillingOwnerCopy.currentOwner(name: "Mo Member", isYou: false) == "Mo Member is the billing owner for this workspace.")
	}
}

@MainActor
private final class RefreshCounter {
	var count = 0
}
