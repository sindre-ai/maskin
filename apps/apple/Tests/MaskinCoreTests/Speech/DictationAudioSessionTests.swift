#if os(iOS)
	import AVFoundation
	import Testing

	@testable import MaskinCore

	@Suite("Dictation audio session") struct DictationAudioSessionTests {
		@Test func offersTheBluetoothHeadsetMicrophone() {
			#expect(DictationAudioSession.options.contains(.allowBluetoothHFP))
		}

		@Test func keepsDuckingOtherAudio() {
			#expect(DictationAudioSession.options.contains(.duckOthers))
		}

		@Test func keepsAutomaticGainAndNoiseHandlingOn() {
			#expect(DictationAudioSession.mode != .measurement)
		}
	}
#endif
