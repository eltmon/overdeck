// Ported from t3code (MIT, Copyright (c) 2026 T3 Tools Inc.)
// upstream: apps/mobile/modules/t3-preview-tunnel/ios/T3SocksListener.swift @ a86e3007ef
import Foundation
import Network

/// A SOCKS5 listener on 127.0.0.1 for "Open on this device" (PAN-6051 D-12). The preview
/// WebView's data store proxies only the stand-in host `ovdk.test` here. Each CONNECT goes to
/// JavaScript (`onConnect`), whose byte pump opens a tunnel to the machine through the secure
/// channel and answers with `connectResult`; then the page's bytes go to JavaScript (`onData`)
/// and the machine's bytes arrive through `write`.
///
/// Ported from t3code's `T3SocksListener.swift` (the `NWListener`, the SOCKS5 greeting and CONNECT
/// parsing, the host swap, the one-chunk-at-a-time pumping). Adaptations: the tunnel is
/// JavaScript's, not a `URLSessionWebSocketTask`; only the stand-in host is accepted; `write`
/// completes once the bytes are written to the page's connection, which gives the pump its
/// backpressure. The swap runs both ways for the life of a plain-HTTP connection, within each
/// chunk, as t3code's `T3HostSwap` does; a TLS connection (first byte 0x16) is left alone.
final class LocalPreviewSocksListener {
    static let standInHost = "ovdk.test"

    struct Bridge {
        let onConnect: (_ connectionId: String, _ host: String, _ port: UInt16) -> Void
        let onData: (_ connectionId: String, _ data: Data) -> Void
        let onEnd: (_ connectionId: String) -> Void
    }

    private let queue = DispatchQueue(label: "ai.overdeck.local-preview")
    private let bridge: Bridge
    private var listener: NWListener?
    private var connections: [String: LocalPreviewSocksConnection] = [:]
    private var failure: String?
    /// Unique for the app process: the JavaScript pump outlives one screen's listener.
    private static var nextId = 1
    private static let idLock = NSLock()

    /// The last refusal JavaScript gave, for the screen's error line.
    var lastFailure: String? { queue.sync { failure } }

    init(bridge: Bridge) {
        self.bridge = bridge
    }

    var isListening: Bool { listener?.state == .ready }

    /// `port` asks for a specific port, so a restarted listener keeps the address WebKit was given.
    func start(port: UInt16? = nil, onReady: @escaping (UInt16) -> Void, onFailed: @escaping () -> Void = {}) {
        let parameters = NWParameters.tcp
        parameters.allowLocalEndpointReuse = true
        parameters.requiredLocalEndpoint = .hostPort(host: "127.0.0.1", port: port.flatMap(NWEndpoint.Port.init(rawValue:)) ?? .any)
        guard let listener = try? NWListener(using: parameters) else { return onFailed() }
        self.listener = listener
        listener.stateUpdateHandler = { [weak listener] state in
            switch state {
            case .ready: if let port = listener?.port?.rawValue { onReady(port) }
            case .failed: onFailed()
            default: break
            }
        }
        listener.newConnectionHandler = { [weak self] connection in
            guard let self else { return connection.cancel() }
            Self.idLock.lock()
            let id = "c\(Self.nextId)"
            Self.nextId += 1
            Self.idLock.unlock()
            let socks = LocalPreviewSocksConnection(id: id, connection: connection, queue: self.queue, bridge: self.bridge) { [weak self] id in
                self?.connections.removeValue(forKey: id)
            }
            self.connections[id] = socks
            socks.start()
        }
        listener.start(queue: queue)
    }

    func stop() {
        queue.async { [self] in
            listener?.cancel()
            listener = nil
            for socks in connections.values { socks.close() }
            connections.removeAll()
        }
    }

    /// JavaScript's answer to a connect.
    func connectResult(_ connectionId: String, ok: Bool, message: String?) {
        queue.async { [self] in
            failure = ok ? nil : (message ?? failure)
            connections[connectionId]?.answer(ok)
        }
    }

    /// The machine's bytes for the page; `completion(true)` once they are written.
    func write(_ connectionId: String, data: Data, completion: @escaping (Bool) -> Void) {
        queue.async { [self] in
            guard let socks = connections[connectionId] else { return completion(false) }
            socks.writeToPage(data, completion: completion)
        }
    }

    /// The machine closed its side: the page reads what is left, then sees the end.
    func end(_ connectionId: String) {
        queue.async { [self] in connections[connectionId]?.endToPage() }
    }
}

private let replySucceeded: UInt8 = 0
private let replyFailure: UInt8 = 1
private let replyNotAllowed: UInt8 = 2
private let replyCommandNotSupported: UInt8 = 7
private let replyAddressNotSupported: UInt8 = 8

private func socksReply(_ code: UInt8) -> Data { Data([5, code, 0, 1, 0, 0, 0, 0, 0, 0]) }

enum LocalPreviewSocksRequest: Equatable {
    case connect(host: String, port: UInt16, consumed: Int)
    case refuse(UInt8)
}

/// Nil until the whole request has arrived. Only the stand-in host, as a domain name, is accepted.
func parseLocalPreviewConnect(_ data: [UInt8]) -> LocalPreviewSocksRequest? {
    guard data.count >= 5 else { return nil }
    let hostLength: Int
    switch data[3] {
    case 1: hostLength = 4
    case 4: hostLength = 16
    case 3: hostLength = 1 + Int(data[4])
    default: return .refuse(replyAddressNotSupported)
    }
    let end = 4 + hostLength + 2
    guard data.count >= end else { return nil }
    guard data[0] == 5, data[1] == 1 else { return .refuse(replyCommandNotSupported) }
    guard data[3] == 3 else { return .refuse(replyNotAllowed) }
    var host = String(decoding: data[5..<(4 + hostLength)], as: UTF8.self).lowercased()
    if host.hasSuffix(".") { host.removeLast() }
    guard host == LocalPreviewSocksListener.standInHost else { return .refuse(replyNotAllowed) }
    let port = UInt16(data[end - 2]) << 8 | UInt16(data[end - 1])
    return .connect(host: host, port: port, consumed: end)
}

/// Swaps one string for another of the same length within each chunk. Holding back a partial
/// match could stall a reply ending in its first letters, so one split across chunks is missed;
/// the Host header always arrives whole. (t3code's `T3HostSwap`.)
struct LocalPreviewHostSwap {
    private let from: [UInt8]
    private let to: [UInt8]
    private(set) var isDecided = false
    private(set) var isEnabled = false

    init(from: String, to: String) {
        self.from = Array(from.utf8)
        self.to = Array(to.utf8)
        precondition(self.from.count == self.to.count, "a swap must keep message lengths")
    }

    mutating func decide(_ enabled: Bool) {
        isDecided = true
        isEnabled = enabled
    }

    func apply(_ data: Data) -> Data {
        var bytes = [UInt8](data)
        var index = 0
        while index + from.count <= bytes.count {
            if bytes[index..<(index + from.count)].elementsEqual(from) {
                bytes.replaceSubrange(index..<(index + from.count), with: to)
                index += from.count
            } else {
                index += 1
            }
        }
        return Data(bytes)
    }
}

private final class LocalPreviewSocksConnection {
    let id: String
    private let connection: NWConnection
    private let queue: DispatchQueue
    private let bridge: LocalPreviewSocksListener.Bridge
    private let onClose: (String) -> Void
    private var received: [UInt8] = []
    private var greeted = false
    private var answered = false
    private var closed = false
    private var toServer = LocalPreviewHostSwap(from: LocalPreviewSocksListener.standInHost, to: "localhost")
    private var toPage = LocalPreviewHostSwap(from: "localhost", to: LocalPreviewSocksListener.standInHost)

    init(id: String, connection: NWConnection, queue: DispatchQueue, bridge: LocalPreviewSocksListener.Bridge, onClose: @escaping (String) -> Void) {
        self.id = id
        self.connection = connection
        self.queue = queue
        self.bridge = bridge
        self.onClose = onClose
    }

    func start() {
        connection.stateUpdateHandler = { [weak self] state in
            switch state {
            case .failed, .cancelled: self?.close()
            default: break
            }
        }
        connection.start(queue: queue)
        readHandshake()
    }

    func close() {
        guard !closed else { return }
        closed = true
        connection.cancel()
        onClose(id)
    }

    /// Sends the final bytes, then closes once they are written.
    private func finish(_ data: Data?) {
        connection.send(content: data, contentContext: .finalMessage, isComplete: true, completion: .contentProcessed { [weak self] _ in
            self?.queue.async { self?.close() }
        })
    }

    private func readHandshake() {
        connection.receive(minimumIncompleteLength: 1, maximumLength: 4096) { [weak self] data, _, isComplete, error in
            guard let self, !self.closed else { return }
            if let data { self.received.append(contentsOf: data) }
            if !self.greeted {
                guard self.received.count >= 2, self.received.count >= 2 + Int(self.received[1]) else {
                    return isComplete || error != nil ? self.close() : self.readHandshake()
                }
                let methods = self.received[2..<(2 + Int(self.received[1]))]
                guard self.received[0] == 5, methods.contains(0) else { return self.finish(Data([5, 0xff])) }
                self.connection.send(content: Data([5, 0]), completion: .idempotent)
                self.received.removeFirst(2 + Int(self.received[1]))
                self.greeted = true
            }
            switch parseLocalPreviewConnect(self.received) {
            case nil:
                if isComplete || error != nil { self.close() } else { self.readHandshake() }
            case .refuse(let code):
                self.finish(socksReply(code))
            case .connect(let host, let port, let consumed):
                self.received.removeFirst(consumed)
                self.bridge.onConnect(self.id, host, port)
                // JavaScript answers within the pump's own timeouts; a page that waits too long is refused.
                self.queue.asyncAfter(deadline: .now() + 20) { [weak self] in
                    guard let self, !self.answered, !self.closed else { return }
                    self.answer(false)
                }
            }
        }
    }

    /// JavaScript's answer: reply to the page, then pump.
    func answer(_ ok: Bool) {
        guard !answered, !closed else { return }
        answered = true
        guard ok else { return finish(socksReply(replyFailure)) }
        connection.send(content: socksReply(replySucceeded), completion: .idempotent)
        if !received.isEmpty {
            let early = Data(received)
            received = []
            bridge.onData(id, swapToServer(early))
        }
        pumpFromPage()
    }

    /// The page's first bytes decide: a TLS handshake is left alone, anything else is plain HTTP.
    private func swapToServer(_ data: Data) -> Data {
        if !toServer.isDecided {
            let plain = data.first != 0x16
            toServer.decide(plain)
            toPage.decide(plain)
        }
        return toServer.isEnabled ? toServer.apply(data) : data
    }

    private func pumpFromPage() {
        connection.receive(minimumIncompleteLength: 1, maximumLength: 64 * 1024) { [weak self] data, _, isComplete, error in
            guard let self, !self.closed else { return }
            if let data, !data.isEmpty { self.bridge.onData(self.id, self.swapToServer(data)) }
            if isComplete || error != nil {
                self.bridge.onEnd(self.id)
                self.close()
            } else {
                self.pumpFromPage()
            }
        }
    }

    func writeToPage(_ data: Data, completion: @escaping (Bool) -> Void) {
        guard !closed else { return completion(false) }
        let bytes = toPage.isEnabled ? toPage.apply(data) : data
        connection.send(content: bytes, completion: .contentProcessed { [weak self] error in
            self?.queue.async {
                completion(error == nil)
                if error != nil { self?.close() }
            }
        })
    }

    func endToPage() {
        guard !closed else { return }
        finish(nil)
    }
}
