import Foundation

// ============================================================
// Swift 侧契约模型 —— 与 packages/protocol-sdk 唯一真源逐字段对齐
// 对齐文件：cloud.ts（账号会话）+ 云网关 /v1/ai/*（OpenAI 兼容）
// 修改协议时必须同步更新本文件
// ============================================================

// MARK: - 账号（cloud.ts）

struct CloudUser: Codable, Equatable {
    let id: String
    let email: String
    let emailVerified: Bool
    let displayName: String
    let createdAt: Double
}

struct CloudSession: Codable, Equatable {
    let accessToken: String
    let refreshToken: String
    /// 毫秒时间戳
    let accessExpiresAt: Double
    let refreshExpiresAt: Double
    let user: CloudUser
}

struct CloudRegisterResult: Codable {
    let email: String
    let verificationRequired: Bool
}

/// CLOUD_ERRORS（-33001 ~ -33009）
enum CloudErrorCode {
    static let emailTaken = -33001
    static let emailNotVerified = -33002
    static let invalidCredentials = -33003
    static let invalidCode = -33004
    static let rateLimited = -33005
    static let unauthorized = -33006
    static let invalidRefreshToken = -33009
}

// MARK: - 云网关模型目录（/v1/ai/models）

struct CloudModel: Equatable, Identifiable {
    let id: String
    let displayName: String
    let inputPer1k: Double
    let outputPer1k: Double

    var isFree: Bool { inputPer1k == 0 && outputPer1k == 0 }

    var priceText: String {
        if isFree { return "免费" }
        return "\(Self.format(inputPer1k)) / \(Self.format(outputPer1k)) 点每千 token"
    }

    private static func format(_ value: Double) -> String {
        value == value.rounded() ? String(Int(value)) : String(format: "%.2f", value)
    }
}

// MARK: - 对话消息

struct ChatMessage: Identifiable, Equatable {
    enum Role: String {
        case user
        case assistant
    }

    let id = UUID()
    let role: Role
    var content: String
    var modelId: String?
}

// MARK: - JSON 工具

enum JSONUtil {
    /// [String: Any]（JSONSerialization 产物）→ Decodable
    static func decode<T: Decodable>(_ type: T.Type, from dict: Any) throws -> T {
        let data = try JSONSerialization.data(withJSONObject: dict)
        return try JSONDecoder().decode(T.self, from: data)
    }

    static func string(_ dict: [String: Any], _ key: String) -> String? {
        dict[key] as? String
    }

    static func int(_ dict: [String: Any], _ key: String) -> Int? {
        if let v = dict[key] as? Int { return v }
        if let v = dict[key] as? Double { return Int(v) }
        return nil
    }

    static func double(_ dict: [String: Any], _ key: String) -> Double? {
        if let v = dict[key] as? Double { return v }
        if let v = dict[key] as? Int { return Double(v) }
        return nil
    }
}

struct RpcError: Error, LocalizedError {
    let code: Int
    let message: String
    var errorDescription: String? { message }
}
