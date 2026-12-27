import MaskinCore
import MaskinDesign
import SwiftUI

#if canImport(WebKit)
import WebKit
#endif

/// An HTML page rendered in the same locked-down web view the file viewer uses, with no review
/// pins on top: scripts run, the network and navigation don't. Used wherever a page is presented
/// rather than annotated (the Outcomes feed and its full-screen presenter). A person's tap on an
/// http or https link hands the link to the system browser; the page itself never navigates.
struct PresentedHTMLView: View {
	let html: String
	var revision = 0
	/// A preview inside a card passes `false` so a tap opens the page instead of scrolling it.
	var isInteractive = true
	/// Lets a caller drive the page (a deck's cards) from outside.
	var probe: HTMLProbe?

	var body: some View {
		HTMLWebView(html: html, revision: revision, probe: probe)
			.allowsHitTesting(isInteractive)
	}
}

#if canImport(WebKit)
/// Shared by the iOS and macOS wrappers.
@MainActor
private func makeSandboxedWebView() -> WKWebView {
	let configuration = WKWebViewConfiguration()
	// Nothing the page does is remembered, and it cannot open windows.
	configuration.websiteDataStore = .nonPersistent()
	configuration.preferences.javaScriptCanOpenWindowsAutomatically = false
	return WKWebView(frame: .zero, configuration: configuration)
}

/// Lets only the initial document load happen. Scripted navigation and form posts are refused,
/// matching the web's `sandbox="allow-scripts"` frame (no top navigation). The one exception is
/// a person's tap on an http or https link: the web view still does not navigate, the link goes to
/// the system browser instead.
final class HTMLWebCoordinator: NSObject, WKNavigationDelegate {
	var loadedRevision = -1
	/// Told when the page has loaded, so a card asked for meanwhile is shown.
	weak var probe: HTMLProbe?
	/// Where a tapped link goes (the SwiftUI `openURL` action, set by the wrapper).
	var openExternally: ((URL) -> Void)?
	private var preparing: Task<Void, Never>?

	/// Cleans the page off the main thread, then loads it. A newer page replaces one still being
	/// cleaned, so only the latest is ever loaded.
	@MainActor
	func load(_ html: String, into view: WKWebView) {
		preparing?.cancel()
		preparing = Task { [weak view] in
			let page = await MiniAppHTML.prepareInBackground(html)
			guard !Task.isCancelled, let view else { return }
			view.loadHTMLString(page, baseURL: nil)
		}
	}

	func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
		guard let probe else { return }
		Task { @MainActor in await probe.pageDidFinishLoading() }
	}

	func webView(
		_ webView: WKWebView, decidePolicyFor navigationAction: WKNavigationAction,
		decisionHandler: @escaping @MainActor @Sendable (WKNavigationActionPolicy) -> Void
	) {
		let url = navigationAction.request.url?.absoluteString ?? "about:blank"
		let initial = navigationAction.navigationType == .other && (url == "about:blank" || url.isEmpty)
		// Only a real tap counts (`.linkActivated`), never a load, redirect or script.
		if navigationAction.navigationType == .linkActivated, let link = Self.externalLink(navigationAction.request.url) {
			openExternally?(link)
		}
		decisionHandler(initial ? .allow : .cancel)
	}

	/// The URL when it is an http or https link, else nil (mailto, tel, javascript, file and
	/// in-page anchors stay refused).
	static func externalLink(_ url: URL?) -> URL? {
		guard let url, let scheme = url.scheme?.lowercased(), scheme == "http" || scheme == "https" else { return nil }
		return url
	}
}

#if canImport(UIKit)
struct HTMLWebView: UIViewRepresentable {
	let html: String
	let revision: Int
	let probe: HTMLProbe?
	@Environment(\.openURL) private var openURL

	func makeCoordinator() -> HTMLWebCoordinator { HTMLWebCoordinator() }

	func makeUIView(context: Context) -> WKWebView {
		let view = makeSandboxedWebView()
		view.navigationDelegate = context.coordinator
		context.coordinator.probe = probe
		context.coordinator.openExternally = { openURL($0) }
		// A page is drawn on fixed light paper in both modes: one that sets no colours of its own takes the
		// browser defaults (black text), unreadable on a dark card. Forcing the light scheme also makes the
		// page's own prefers-color-scheme rules resolve light.
		view.overrideUserInterfaceStyle = .light
		view.isOpaque = true
		view.backgroundColor = UIColor(MaskinSurface.paper)
		view.scrollView.backgroundColor = UIColor(MaskinSurface.paper)
		probe?.webView = view
		return view
	}

	func updateUIView(_ view: WKWebView, context: Context) {
		probe?.webView = view
		context.coordinator.openExternally = { openURL($0) }
		guard context.coordinator.loadedRevision != revision else { return }
		context.coordinator.loadedRevision = revision
		context.coordinator.load(html, into: view)
	}
}
#else
struct HTMLWebView: NSViewRepresentable {
	let html: String
	let revision: Int
	let probe: HTMLProbe?
	@Environment(\.openURL) private var openURL

	func makeCoordinator() -> HTMLWebCoordinator { HTMLWebCoordinator() }

	func makeNSView(context: Context) -> WKWebView {
		let view = makeSandboxedWebView()
		view.appearance = NSAppearance(named: .aqua)
		view.navigationDelegate = context.coordinator
		context.coordinator.probe = probe
		context.coordinator.openExternally = { openURL($0) }
		probe?.webView = view
		return view
	}

	func updateNSView(_ view: WKWebView, context: Context) {
		probe?.webView = view
		context.coordinator.openExternally = { openURL($0) }
		guard context.coordinator.loadedRevision != revision else { return }
		context.coordinator.loadedRevision = revision
		context.coordinator.load(html, into: view)
	}
}
#endif
#else
/// tvOS ships no WebKit: say so instead of rendering the page.
struct HTMLWebView: View {
	let html: String
	let revision: Int
	let probe: HTMLProbe?

	var body: some View {
		Text("Open this page on iPhone, iPad or Mac.").foregroundStyle(.secondary)
	}
}
#endif
