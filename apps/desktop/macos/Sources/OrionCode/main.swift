import AppKit
import WebKit
import Foundation

/// v0.4.0 M2 — Orion Code desktop shell.
///
/// The shell spawns a managed Host child (bundled Node) and waits for its
/// structured `ORION_DESKTOP_READY <json>` line on stdout. It loads the
/// documented loopback URL in WKWebView, injects the per-instance connection
/// ticket as an HTTP header, and terminates only the Host processes it owns.
/// M0 probe fallback: ORION_DESKTOP_URL can point at an already-running Host.

/// Global reference so the signal handler can stop the owned Host process.
/// signal() handlers must be async-signal-safe; Process.terminate() is not
/// strictly async-signal-safe, but this is the only portable way to reclaim
/// the child on SIGTERM and matches the app's single-host ownership model.
private var sharedSupervisor: HostSupervisor?

struct HostReady: Decodable {
  let schemaVersion: Int
  let kind: String
  let instanceId: String
  let host: String
  let port: Int
  let url: String
  let hostVersion: String
  let apiVersion: Int
  let ticket: String
  let pid: Int
}

final class HostSupervisor: NSObject {
  private var child: Process?
  private let readySemaphore = DispatchSemaphore(value: 0)
  private(set) var ready: HostReady?
  private(set) var lastError: String?

  func start(bundleRoot: URL) -> Bool {
    let node = bundleRoot.appendingPathComponent("node")
    let app = bundleRoot.appendingPathComponent("app")
    guard FileManager.default.isExecutableFile(atPath: node.path) else {
      lastError = "Bundled Node missing: \(node.path)"; return false
    }
    let process = Process()
    process.executableURL = node
    // v0.4.0 M2 fix: use an ephemeral loopback port. A fixed 4242 collides with
    // a normal `orion web` instance and the Host exits before the ready line.
    process.arguments = [app.appendingPathComponent("dist/cli.js").path, "web", "--port", "0", "--no-open"]
    process.currentDirectoryURL = app
    process.environment = ProcessInfo.processInfo.environment.merging([
      "ORION_DESKTOP_MANAGED": "1",
      "ORION_DESKTOP_INSTANCE": "host-" + UUID().uuidString.replacingOccurrences(of: "-", with: "")
    ]) { _, new in new }

    let pipe = Pipe()
    process.standardOutput = pipe
    process.standardError = pipe
    child = process
    do { try process.run() } catch { lastError = "Host start failed: \(error)"; return false }

    var buffer = ""
    pipe.fileHandleForReading.readabilityHandler = { handle in
      let chunk = String(decoding: handle.availableData, as: UTF8.self)
      buffer += chunk
      for rawLine in buffer.split(separator: "\n", omittingEmptySubsequences: false) {
        let line = String(rawLine)
        let prefix = "ORION_DESKTOP_READY "
        guard line.hasPrefix(prefix) else { continue }
        let json = String(line.dropFirst(prefix.count))
        if let data = json.data(using: .utf8),
           let decoded = try? JSONDecoder().decode(HostReady.self, from: data),
           decoded.schemaVersion == 1, decoded.kind == "orion.desktop.host-ready",
           decoded.host == "127.0.0.1", decoded.apiVersion == 1 {
          self.ready = decoded
          self.readySemaphore.signal()
        }
      }
      if buffer.count > 1_000_000 { buffer = "" }
    }
    if readySemaphore.wait(timeout: .now() + 20) == .timedOut {
      lastError = "Host ready timeout"; return false
    }
    return true
  }

  func stop() {
    guard let process = child, process.isRunning else { return }
    process.terminate()
  }
}

class AppDelegate: NSObject, NSApplicationDelegate {
  private var window: NSWindow!
  private var webView: WKWebView!
  private let supervisor = HostSupervisor()

  override init() {
    sharedSupervisor = supervisor
  }

  func applicationDidFinishLaunching(_ notification: Notification) {
    let resources = Bundle.main.bundleURL.appendingPathComponent("Contents/Resources")
    var target: URL?

    if ProcessInfo.processInfo.environment["ORION_DESKTOP_URL"] != nil {
      target = URL(string: ProcessInfo.processInfo.environment["ORION_DESKTOP_URL"]!)
    } else if supervisor.start(bundleRoot: resources), let ready = supervisor.ready {
      target = URL(string: ready.url)
    }

    guard let url = target, url.scheme == "http", url.host == "127.0.0.1" else {
      let alert = NSAlert()
      alert.messageText = "Orion Code could not start"
      alert.informativeText = supervisor.lastError ?? "Invalid loopback Host URL"
      alert.runModal()
      NSApp.terminate(nil)
      return
    }

    let configuration = WKWebViewConfiguration()
    configuration.allowsAirPlayForMediaPlayback = false
    webView = WKWebView(frame: NSRect(x: 0, y: 0, width: 1280, height: 800), configuration: configuration)
    var request = URLRequest(url: url)
    if let ticket = supervisor.ready?.ticket {
      request.setValue(ticket, forHTTPHeaderField: "x-orion-desktop-ticket")
    }
    webView.load(request)

    window = NSWindow(
      contentRect: NSRect(x: 0, y: 0, width: 1280, height: 800),
      styleMask: [.titled, .closable, .miniaturizable, .resizable],
      backing: .buffered, defer: false
    )
    window.title = "Orion Code"
    window.contentView = webView
    window.center()
    window.makeKeyAndOrderFront(nil)
  }

  func applicationWillTerminate(_ notification: Notification) { supervisor.stop() }
  func applicationShouldTerminateAfterLastWindowClosed(_ sender: NSApplication) -> Bool { true }
}

// Reclaim the owned Host on terminal signals, which bypass
// applicationWillTerminate. Exit immediately after cleanup.
func handleTerminate(_ signum: Int32) {
  sharedSupervisor?.stop()
  _exit(0)
}
signal(SIGTERM, handleTerminate)
signal(SIGINT, handleTerminate)

let app = NSApplication.shared
let delegate = AppDelegate()
app.delegate = delegate
app.setActivationPolicy(.regular)
app.run()
