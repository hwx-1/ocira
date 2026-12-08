import Foundation

enum RelayConnectionState: Equatable {
    case disconnected
    case connecting
    case connected
}

/// 云端中继 WSS 客户端：/v1/relay/client?token=<accessToken>
/// 信封契约见 protocol-sdk/cloud.ts —— 只发 {kind:"rpc"}，收 welcome / rpc.response / event / devices / error
@MainActor
final class RelayClient {
    var onEvent: ((_ deviceId: String, _ event: [String: Any]) -> Void)?
    var onDevices: (([CloudDevice]) -> Void)?
    var onStateChange: ((RelayConnectionState) -> Void)?
    /// welcome 到达（首连或重连成功）→ 上层做断线补拉
    var onReady: (() -> Void)?

    private let api: CloudAPI
    private let urlSession: URLSession
    private var socket: URLSessionWebSocketTask?
    private var receiveTask: Task<Void, Never>?
    private var reconnectTask: Task<Void, Never>?
    private var pending: [String: CheckedContinuation<[String: Any], Error>] = [:]
    private var nextId = 1
    private var reconnectDelay: Double = 1
    private var stopped = true

    private(set) var state: RelayConnectionState = .disconnected {
        didSet { if state != oldValue { onStateChange?(state) } }
    }

    init(api: CloudAPI) {
        self.api = api
        let config = URLSessionConfiguration.default
        config.timeoutIntervalForRequest = 60
        self.urlSession = URLSession(configuration: config)
    }

    // MARK: - 生命周期

    func start() {
        guard stopped else { return }
        stopped = false
        reconnectDelay = 1
        connect()
    }

    func stop() {
        stopped = true
        reconnectTask?.cancel()
        reconnectTask = nil
        receiveTask?.cancel()
        receiveTask = nil
        socket?.cancel(with: .goingAway, reason: nil)
        socket = nil
        failAllPending(message: "连接已关闭")
        state = .disconnected
    }

    /// 网络切换 / 前台回归：强制重建连接
    func restart() {
        stop()
        start()
    }

    // MARK: - 连接

    private func connect() {
        guard !stopped else { return }
        state = .connecting
        receiveTask = Task { [weak self] in
            guard let self else { return }
            do {
                let token = try await self.api.validAccessToken()
                guard !self.stopped else { return }
                guard var comps = URLComponents(url: self.api.baseURL, resolvingAgainstBaseURL: false) else {
                    throw RpcError(code: -32603, message: "服务器地址不合法")
                }
                comps.scheme = (comps.scheme == "https") ? "wss" : "ws"
                comps.path = "/v1/relay/client"
                comps.queryItems = [URLQueryItem(name: "token", value: token)]
                guard let url = comps.url else {
                    throw RpcError(code: -32603, message: "中继地址不合法")
                }
                let socket = self.urlSession.webSocketTask(with: url)
                self.socket = socket
                socket.resume()
                await self.receiveLoop(socket)
            } catch {
                guard !self.stopped else { return }
                self.handleDisconnect(forceTokenRefresh: false)
            }
        }
    }

    private func receiveLoop(_ socket: URLSessionWebSocketTask) async {
        while !stopped && self.socket === socket {
            do {
                let message = try await socket.receive()
                guard case .string(let text) = message else { continue }
                guard let data = text.data(using: .utf8),
                      let json = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any] else { continue }
                handleEnvelope(json)
            } catch {
                guard !stopped && self.socket === socket else { return }
                // 4401：accessToken 过期/无效 → 强制刷新后重连
                let unauthorized = socket.closeCode.rawValue == 4401
                handleDisconnect(forceTokenRefresh: unauthorized)
                return
            }
        }
    }

    private func handleDisconnect(forceTokenRefresh: Bool) {
        socket = nil
        failAllPending(message: "中继连接已断开")
        state = .disconnected
        guard !stopped else { return }
        let delay = reconnectDelay
        reconnectDelay = min(reconnectDelay * 2, 30)
        reconnectTask?.cancel()
        reconnectTask = Task { [weak self] in
            try? await Task.sleep(nanoseconds: UInt64(delay * 1_000_000_000))
            guard let self, !self.stopped else { return }
            if forceTokenRefresh {
                do { try await self.api.refreshSession(force: true) } catch {
                    // 刷新失败（会话被吊销）：CloudAPI 已清会话，上层回登录页
                    return
                }
            }
            self.connect()
        }
    }

    // MARK: - 信封处理

    private func handleEnvelope(_ json: [String: Any]) {
        switch JSONUtil.string(json, "kind") {
        case "welcome":
            reconnectDelay = 1
            state = .connected
            if let raw = json["devices"] {
                if let devices = try? JSONUtil.decode([CloudDevice].self, from: raw) {
                    onDevices?(devices)
                }
            }
            onReady?()
        case "rpc.response":
            guard let response = json["response"] as? [String: Any] else { return }
            resumePending(response: response)
        case "event":
            let deviceId = JSONUtil.string(json, "deviceId") ?? ""
            if let event = json["event"] as? [String: Any] {
                onEvent?(deviceId, event)
            }
        case "devices":
            if let raw = json["devices"], let devices = try? JSONUtil.decode([CloudDevice].self, from: raw) {
                onDevices?(devices)
            }
        case "error":
            let code = JSONUtil.int(json, "code") ?? -32603
            let message = JSONUtil.string(json, "message") ?? "中继错误"
            if let rid = json["requestId"] {
                let key = String(describing: rid)
                if let cont = pending.removeValue(forKey: key) {
                    cont.resume(throwing: RpcError(code: code, message: message))
                }
            } else {
                // 无关联请求的信封级错误：作为系统事件抛给上层提示
                onEvent?("", ["type": "relay.error", "message": message, "code": code])
            }
        default:
            break
        }
    }

    private func resumePending(response: [String: Any]) {
        guard let id = response["id"] else { return }
        let key = String(describing: id)
        guard let cont = pending.removeValue(forKey: key) else { return }
        if let err = response["error"] as? [String: Any] {
            cont.resume(throwing: RpcError(code: JSONUtil.int(err, "code") ?? -32603,
                                           message: JSONUtil.string(err, "message") ?? "未知错误"))
        } else {
            cont.resume(returning: response)
        }
    }

    private func failAllPending(message: String) {
        let all = pending
        pending.removeAll()
        for (_, cont) in all {
            cont.resume(throwing: RpcError(code: -32603, message: message))
        }
    }

    // MARK: - RPC 调用

    /// 发送业务 RPC 并等待结果（返回完整 JSON-RPC response，result 字段由上层解码）
    @discardableResult
    func call(_ method: String, params: [String: Any] = [:], deviceId: String) async throws -> [String: Any] {
        guard state == .connected, let socket else {
            throw RpcError(code: -32603, message: "中继未连接，请稍后重试")
        }
        let id = "ios_\(nextId)"
        nextId += 1
        let envelope: [String: Any] = [
            "kind": "rpc",
            "deviceId": deviceId,
            "request": ["jsonrpc": "2.0", "id": id, "method": method, "params": params],
        ]
        let data = try JSONSerialization.data(withJSONObject: envelope)
        guard let text = String(data: data, encoding: .utf8) else {
            throw RpcError(code: -32603, message: "请求序列化失败")
        }

        return try await withCheckedThrowingContinuation { cont in
            pending[id] = cont
            socket.send(.string(text)) { [weak self] error in
                guard let error else { return }
                Task { @MainActor [weak self] in
                    guard let self, let cont = self.pending.removeValue(forKey: id) else { return }
                    cont.resume(throwing: RpcError(code: -32603, message: "发送失败: \(error.localizedDescription)"))
                }
            }
            // 本地兜底超时（中继侧 rid 120s 超时通常先回错误）
            Task { [weak self] in
                try? await Task.sleep(nanoseconds: 130_000_000_000)
                guard let self, let cont = self.pending.removeValue(forKey: id) else { return }
                cont.resume(throwing: RpcError(code: -32603, message: "请求超时"))
            }
        }
    }

    /// 便捷方法：直接取 result 字典 / 数组
    func callResult(_ method: String, params: [String: Any] = [:], deviceId: String) async throws -> Any {
        let response = try await call(method, params: params, deviceId: deviceId)
        guard let result = response["result"] else {
            throw RpcError(code: -32603, message: "响应缺少 result")
        }
        return result
    }
}