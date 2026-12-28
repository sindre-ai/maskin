import Foundation

/// The caption under a Profile stat tile. Reads "1 agent working" and "2 agents working", the same way the
/// workspace line above the tiles counts. The tile's accessibility label is built from the caption, so it follows.
public enum ProfileStatLabel {
	public static func flowsOwned(_ count: Int) -> String {
		count == 1 ? "flow you own" : "flows you own"
	}

	public static func agentsWorking(_ count: Int) -> String {
		count == 1 ? "agent working" : "agents working"
	}
}
