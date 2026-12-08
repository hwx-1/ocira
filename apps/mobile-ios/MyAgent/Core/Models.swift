import Foundation

// ============================================================
// Swift 侧契约模型 —— 与 packages/protocol-sdk 唯一真源逐字段对齐
// 对齐文件：cloud.ts / rpc.ts / dag.ts + daemon db/sqlite.ts TaskRow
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

struct CloudDevice: Codable, Equatable, Identifiable {
    let id: String
    let deviceName: String
    let platform: String
    let createdAt: Double
    let lastOnlineAt: Double?
    let online: Bool
}

/// CLOUD_ERRORS（-33001 ~ -33010）
enum CloudErrorCode {
    static let emailTaken = -33001
    static let emailNotVerified = -33002
    static let invalidCredentials = -33003
    static let invalidCode = -33004
    static let rateLimited = -33005
    static let unauthorized = -33006
    static let deviceOffline = -33007
    static let invalidRefreshToken = -33009
    static let deviceNotFound = -33010
}

// MARK: - 任务（daemon TaskRow / rpc.ts）

struct TaskRow: Codable, Equatable, Identifiable {
    let id: String
    let prompt: String
    let workspacePath: String
    var status: String            // queued | running | completed | failed | cancelled | interrupted
    let isolation: String         // local | worktree
    let worktreePath: String?
    let branchName: String?
    let baseRef: String?
    var worktreeState: String?    // active | applied | discarded
    var round: Int
    let createdAt: Double
    var updatedAt: Double

    var isActive: Bool { status == "running" || status == "queued" }
    var workspaceName: String {
        let trimmed = workspacePath.hasSuffix("/") ? String(workspacePath.dropLast()) : workspacePath
        return (trimmed as NSString).lastPathComponent
    }
}

// MARK: - DAG（dag.ts）

struct DagNodePlan: Codable, Equatable, Identifiable {
    let id: String
    let title: String
    let expertId: String
    let instruction: String
    let dependsOn: [String]
    let isVerificationStep: Bool
}

struct DagPlan: Codable, Equatable {
    let goalSummary: String
    let nodes: [DagNodePlan]
}

// MARK: - 审批（rpc.ts approval.required 事件 + approval.list 结果）

struct ApprovalPayload: Codable, Equatable {
    let command: String?
    let filePath: String?
    let unifiedDiff: String?
}

struct ApprovalItem: Codable, Equatable, Identifiable {
    var id: String { approvalId }
    let approvalId: String
    let taskId: String
    let actionType: String        // pty.execCommand | fs.writeFile
    let summary: String
    let payload: ApprovalPayload
    /// approval.required 事件携带；approval.list 补拉时缺省
    var riskLevel: String?
    /// approval.list 携带；实时事件缺省
    var createdAt: Double?
    /// 客户端本地状态：resolved 后保留在时间线中展示结论
    var resolved: Bool? = nil
    var approved: Bool? = nil

    var isHighRisk: Bool { riskLevel == "high" }
}

// MARK: - 工作树 Diff（rpc.ts WorktreeDiffResult）

struct WorktreeDiffResult: Codable, Equatable {
    let taskId: String
    let branch: String
    let baseRef: String
    let worktreePath: String
    let state: String
    let changedFiles: Int
    let diffStat: String
    let diff: String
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
}

struct RpcError: Error, LocalizedError {
    let code: Int
    let message: String
    var errorDescription: String? { message }
}