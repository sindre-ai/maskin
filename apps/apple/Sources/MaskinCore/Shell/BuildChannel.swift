import Foundation

/// Where this build came from, so the switches only the team uses (Settings > Advanced > Preview)
/// show in debug builds and on TestFlight, and never in an App Store build.
///
/// A debug build is known at compile time. A TestFlight install carries a receipt named
/// `sandboxReceipt`; an App Store install carries one named `receipt`. Reading the name is local and
/// works offline. Apple does not promise the name, so it must be confirmed on a real TestFlight
/// build before the App Store release; the fallback is `AppTransaction`, which needs the network.
public enum BuildChannel {
	/// The decision, apart from where the two facts come from, so a test can state it.
	public static func allowsDeveloperSwitches(isDebug: Bool, receiptName: String?) -> Bool {
		isDebug || receiptName == "sandboxReceipt"
	}

	/// True in a debug build and on TestFlight; false on the App Store. One check for iPhone and iPad.
	public static var showsDeveloperSwitches: Bool {
		#if DEBUG
			return true
		#else
			return allowsDeveloperSwitches(isDebug: false, receiptName: Bundle.main.appStoreReceiptURL?.lastPathComponent)
		#endif
	}
}
