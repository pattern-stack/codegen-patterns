// Opens a page in the WebKit of this Mac, in a window nobody sees, until it is ended. `run.ts` starts it.
import AppKit
import WebKit

final class Popups: NSObject, WKUIDelegate {
  var open: [WKWebView] = []
  func webView(
    _ view: WKWebView, createWebViewWith configuration: WKWebViewConfiguration, for action: WKNavigationAction,
    windowFeatures: WKWindowFeatures
  ) -> WKWebView? {
    let popup = WKWebView(frame: view.frame, configuration: configuration)
    popup.uiDelegate = self
    open.append(popup)
    return popup
  }
}

let app = NSApplication.shared
app.setActivationPolicy(.prohibited)
let configuration = WKWebViewConfiguration()
configuration.websiteDataStore = .nonPersistent()
configuration.mediaTypesRequiringUserActionForPlayback = []
configuration.preferences.javaScriptCanOpenWindowsAutomatically = true
// Nobody sees this page, and macOS would put it to sleep once its sound is paused, timers and all.
configuration.preferences.inactiveSchedulingPolicy = .none
let size = NSRect(x: 0, y: 0, width: 800, height: 600)
let view = WKWebView(frame: size, configuration: configuration)
let popups = Popups()
view.uiDelegate = popups
let window = NSWindow(contentRect: size, styleMask: [.borderless], backing: .buffered, defer: false)
window.contentView = view
view.load(URLRequest(url: URL(string: CommandLine.arguments[1])!))
app.run()
