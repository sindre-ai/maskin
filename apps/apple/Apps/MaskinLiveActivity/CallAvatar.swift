import CoreGraphics
import ImageIO
import MaskinCore
import MaskinDesign
import SwiftUI

/// The agent on the call card and in the Dynamic Island: the picture the app saved for the call
/// (`CallAvatarFile`), as a rounded square like the in-app dock's avatar, or the agent's initial tile
/// when there is no picture. Never a blank orb. A Live Activity cannot animate, so the call's phase
/// shows as opacity, and a ring in the signal colour while the agent speaks.
struct CallAvatar: View {
	let name: String
	/// The saved picture's bytes, or nil for the initial tile. Read by the caller, so a test can hand one in.
	let picture: Data?
	let phase: LiveCallActivityState.Phase
	var size: CGFloat = 36

	var body: some View {
		face
			.frame(width: size, height: size)
			.opacity(Self.opacity(for: phase))
			.overlay {
				if phase == .speaking {
					RoundedRectangle(cornerRadius: size * Self.cornerRatio, style: .continuous)
						.strokeBorder(MaskinColor.sig, lineWidth: size <= 20 ? 1.5 : 2)
				}
			}
			.accessibilityHidden(true)
	}

	@ViewBuilder
	private var face: some View {
		if let image = Self.image(from: picture) {
			image
				.resizable()
				.scaledToFill()
				.frame(width: size, height: size)
				.clipShape(RoundedRectangle(cornerRadius: size * Self.cornerRatio, style: .continuous))
		} else {
			LiveActivityAgentTile(name: name, size: size)
		}
	}

	/// The tile's corner radius, as a share of its size (`LiveActivityAgentTile` uses the same 30%).
	static let cornerRatio: CGFloat = 0.3

	/// Speaking is full; listening and thinking sit back; muted and the connection states are dim.
	static func opacity(for phase: LiveCallActivityState.Phase) -> Double {
		switch phase {
		case .speaking: 1
		case .listening, .thinking: 0.8
		case .muted, .connecting, .reconnecting: 0.4
		}
	}

	/// The picture as an image, or nil when there is none or the bytes are not an image.
	static func image(from data: Data?) -> Image? {
		guard let data, let source = CGImageSourceCreateWithData(data as CFData, nil),
			let cgImage = CGImageSourceCreateImageAtIndex(source, 0, nil)
		else { return nil }
		return Image(decorative: cgImage, scale: 1)
	}
}
