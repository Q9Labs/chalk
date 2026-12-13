import Foundation
import Network
import React

/// Names the host app for Chalk's logs, and tells the SDK when the device moves to another network path
/// (Wi-Fi to cellular, another interface, or an IPv4 to IPv6 swap) so media restarts ICE at once.
@objc(ChalkHostAppModule)
final class ChalkHostAppModule: RCTEventEmitter {
  private let eventName = "ChalkNetworkPathChanged"
  private let queue = DispatchQueue(label: "ai.q9labs.chalk.network-path")
  private var monitor: NWPathMonitor?

  override class func requiresMainQueueSetup() -> Bool {
    false
  }

  override func constantsToExport() -> [AnyHashable: Any]! {
    [
      "eventName": eventName,
      "hostAppId": Bundle.main.bundleIdentifier ?? NSNull(),
      "appVersion": Bundle.main.object(forInfoDictionaryKey: "CFBundleShortVersionString") ?? NSNull(),
    ]
  }

  override func supportedEvents() -> [String]! {
    [eventName]
  }

  override func startObserving() {
    let monitor = NWPathMonitor()
    // The first usable path is the baseline; an unchanged or unusable path is not a move.
    var last: String?
    monitor.pathUpdateHandler = { [weak self] path in
      guard path.status == .satisfied else { return }
      let key = Self.key(path)
      if let previous = last, previous != key, let self {
        self.sendEvent(withName: self.eventName, body: nil)
      }
      last = key
    }
    monitor.start(queue: queue)
    self.monitor = monitor
  }

  override func stopObserving() {
    monitor?.cancel()
    monitor = nil
  }

  deinit {
    monitor?.cancel()
  }

  /// The interfaces in preference order and the address families, so a new preferred interface counts as a move.
  private static func key(_ path: NWPath) -> String {
    let interfaces = path.availableInterfaces.map { "\($0.type):\($0.name)" }.joined(separator: ",")
    return "\(interfaces)|v4=\(path.supportsIPv4)|v6=\(path.supportsIPv6)"
  }
}
