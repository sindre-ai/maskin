import Foundation
import Testing

@testable import MaskinCore

@Suite("ProfileStatLabel")
struct ProfileStatLabelTests {
	@Test func agentsWorkingFollowsTheCount() {
		#expect(ProfileStatLabel.agentsWorking(0) == "agents working")
		#expect(ProfileStatLabel.agentsWorking(1) == "agent working")
		#expect(ProfileStatLabel.agentsWorking(2) == "agents working")
	}

	@Test func flowsOwnedFollowsTheCount() {
		#expect(ProfileStatLabel.flowsOwned(0) == "flows you own")
		#expect(ProfileStatLabel.flowsOwned(1) == "flow you own")
		#expect(ProfileStatLabel.flowsOwned(3) == "flows you own")
	}
}
