#if os(iOS)
	import AVFoundation

	/// How the phone's audio session is set up while it listens for dictation.
	///
	/// Two things were wrong with the old setup (record, measurement mode, duck others):
	/// - No Bluetooth option, so a paired headset's microphone was never offered and the phone's own
	///   microphone was used while the person talked into their headphones.
	/// - Measurement mode switches off the system's automatic gain and noise handling, which leaves
	///   speech from arm's length quiet. The default mode keeps them on, like the browser does.
	public enum DictationAudioSession {
		public static let mode: AVAudioSession.Mode = .default
		public static let options: AVAudioSession.CategoryOptions = [.duckOthers, .allowBluetoothHFP]

		/// Sets the category and activates the session. Call before the engine's input format is read:
		/// a Bluetooth headset microphone has its own sample rate.
		public static func activate() throws {
			let session = AVAudioSession.sharedInstance()
			try session.setCategory(.record, mode: mode, options: options)
			try session.setActive(true, options: .notifyOthersOnDeactivation)
		}
	}
#endif
