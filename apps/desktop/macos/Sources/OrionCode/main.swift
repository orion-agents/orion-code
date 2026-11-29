import AppKit
import WebKit

/// v0.4.0 M0 — minimal Swift/WKWebView shell.
///
/// This is a reproducibility probe, not the shipping app: it loads the URL in
/// `ORION_DESKTOP_URL` (default `http://127.0.0.1:4242/`) in a WKWebView so M0
/// can prove that a Finder-launched .app can render the existing Workbench.
/// M1 will replace the URL with a parent-child handshake (instance id, port,
/// host/api version, short-lived ticket); M2 will add workspace selection,
/// approvals and history.
class AppDelegate: NSObject, NSApplicationDelegate {
  private var window: NSWindow!
  private var webView: WKWebView!

  func applicationDidFinishLaunching(_ notification: Notification) {
    let urlString = ProcessInfo.processInfo.environment["ORION_DESKTOP_URL"]
      ?? "http://127.0.0.1:4242/"
    guard let url = URL(string: urlString), url.scheme == "http", url.host == "127.0.0.1" else {
      fatalError("ORION_DESKTOP_URL must be an http://127.0.0.1 URL")
    }

    let configuration = WKWebViewConfiguration()
    configuration.allowsAirPlayForMediaPlayback = false
    webView = WKWebView(frame: NSRect(x: 0, y: 0, width: 1280, height: 800), configuration: configuration)

    window = NSWindow(
      contentRect: NSRect(x: 0, y: 0, width: 1280, height: 800),
      styleMask: [.titled, .closable, .miniaturizable, .resizable],
      backing: .buffered,
      defer: false
    )
    window.title = "Orion Code"
    window.contentView = webView
    window.center()
    window.makeKeyAndOrderFront(nil)
    webView.load(URLRequest(url: url))
  }

  func applicationShouldTerminateAfterLastWindowClosed(_ sender: NSApplication) -> Bool {
    true
  }
}

let app = NSApplication.shared
let delegate = AppDelegate()
app.delegate = delegate
app.setActivationPolicy(.regular)
app.run()

