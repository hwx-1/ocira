import SwiftUI

struct AuthView: View {
    @Environment(AppModel.self) private var model

    private enum Mode: String, CaseIterable { case login = "登录", register = "注册" }
    private enum Stage { case credentials, verify }

    @State private var mode: Mode = .login
    @State private var stage: Stage = .credentials
    @State private var email = ""
    @State private var password = ""
    @State private var displayName = ""
    @State private var code = ""
    @State private var serverURL = ""
    @State private var showServer = false
    @State private var loading = false
    @State private var errorText: String?
    @State private var infoText: String?

    var body: some View {
        ScrollView {
            VStack(spacing: 28) {
                header
                if stage == .credentials { credentialsForm } else { verifyForm }
                serverSection
            }
            .padding(.horizontal, 28)
            .padding(.top, 72)
            .padding(.bottom, 40)
        }
        .scrollDismissesKeyboard(.interactively)
        .background(Color(.systemBackground))
        .onAppear { serverURL = model.api.baseURL.absoluteString }
    }

    private var header: some View {
        VStack(spacing: 14) {
            RoundedRectangle(cornerRadius: 18, style: .continuous)
                .fill(Color.primary)
                .frame(width: 72, height: 72)
                .overlay {
                    Image(systemName: "terminal")
                        .font(.system(size: 30, weight: .semibold))
                        .foregroundStyle(Color(.systemBackground))
                }
            Text("Ocira")
                .font(.system(size: 34, weight: .bold))
            Text("一个账号通 Web · 桌面端 · 手机端\n手机端只做对话，本机文件读写请用桌面端")
                .font(.subheadline)
                .foregroundStyle(.secondary)
                .multilineTextAlignment(.center)
        }
    }

    private var credentialsForm: some View {
        VStack(spacing: 14) {
            Picker("", selection: $mode) {
                ForEach(Mode.allCases, id: \.self) { Text($0.rawValue).tag($0) }
            }
            .pickerStyle(.segmented)

            field("邮箱", text: $email, keyboard: .emailAddress)
                .accessibilityIdentifier("auth.email")
            SecureField("密码（至少 8 位）", text: $password)
                .modifier(FieldStyle())
                .accessibilityIdentifier("auth.password")
            if mode == .register {
                field("昵称（可选）", text: $displayName)
            }

            if let errorText {
                Text(errorText).font(.footnote).foregroundStyle(.red)
                    .frame(maxWidth: .infinity, alignment: .leading)
            }

            Button {
                submitCredentials()
            } label: {
                Group {
                    if loading { ProgressView().tint(Color(.systemBackground)) }
                    else { Text(mode == .login ? "登录" : "创建账号").fontWeight(.semibold) }
                }
                .frame(maxWidth: .infinity)
                .padding(.vertical, 14)
            }
            .buttonStyle(.borderedProminent)
            .tint(.primary)
            .clipShape(Capsule())
            .disabled(loading || email.isEmpty || password.isEmpty)
            .accessibilityIdentifier("auth.submit")
        }
    }

    private var verifyForm: some View {
        VStack(spacing: 14) {
            Text("验证邮箱")
                .font(.title3.bold())
                .frame(maxWidth: .infinity, alignment: .leading)
            Text("验证码已发送至 \(email)")
                .font(.footnote)
                .foregroundStyle(.secondary)
                .frame(maxWidth: .infinity, alignment: .leading)

            field("6 位验证码", text: $code, keyboard: .numberPad)

            if let errorText {
                Text(errorText).font(.footnote).foregroundStyle(.red)
                    .frame(maxWidth: .infinity, alignment: .leading)
            }
            if let infoText {
                Text(infoText).font(.footnote).foregroundStyle(.green)
                    .frame(maxWidth: .infinity, alignment: .leading)
            }

            Button {
                submitVerify()
            } label: {
                Group {
                    if loading { ProgressView().tint(Color(.systemBackground)) }
                    else { Text("验证并登录").fontWeight(.semibold) }
                }
                .frame(maxWidth: .infinity)
                .padding(.vertical, 14)
            }
            .buttonStyle(.borderedProminent)
            .tint(.primary)
            .clipShape(Capsule())
            .disabled(loading || code.count != 6)

            HStack {
                Button("重新发送") { resend() }
                    .font(.footnote)
                Spacer()
                Button("返回修改") {
                    stage = .credentials
                    errorText = nil
                    infoText = nil
                }
                .font(.footnote)
            }
            .tint(.primary)

            Text("开发环境：验证码输出在 cloud-relay 控制台日志中")
                .font(.caption2)
                .foregroundStyle(.tertiary)
                .frame(maxWidth: .infinity, alignment: .leading)
        }
    }

    private var serverSection: some View {
        VStack(alignment: .leading, spacing: 8) {
            Button {
                withAnimation(.snappy) { showServer.toggle() }
            } label: {
                Label("服务器地址", systemImage: showServer ? "chevron.down" : "chevron.right")
                    .font(.caption)
                    .foregroundStyle(.secondary)
            }
            if showServer {
                TextField("http://127.0.0.1:9600", text: $serverURL)
                    .modifier(FieldStyle())
                    .autocorrectionDisabled()
                    .textInputAutocapitalization(.never)
                    .keyboardType(.URL)
                Button("保存地址") {
                    model.updateServerURL(serverURL)
                    serverURL = model.api.baseURL.absoluteString
                    infoText = "已保存"
                }
                .font(.caption)
                .tint(.primary)
                Text("模拟器可用 127.0.0.1 直连本机服务；真机填 Mac 的局域网 / Tailscale IP 或公网 HTTPS 域名")
                    .font(.caption2)
                    .foregroundStyle(.tertiary)
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }

    private func field(_ placeholder: String, text: Binding<String>, keyboard: UIKeyboardType = .default) -> some View {
        TextField(placeholder, text: text)
            .modifier(FieldStyle())
            .keyboardType(keyboard)
            .autocorrectionDisabled()
            .textInputAutocapitalization(.never)
    }

    // MARK: - 动作

    private func submitCredentials() {
        loading = true
        errorText = nil
        infoText = nil
        model.updateServerURL(serverURL)
        Task {
            defer { loading = false }
            do {
                if mode == .login {
                    try await model.api.login(email: email.trimmingCharacters(in: .whitespaces), password: password)
                } else {
                    let result = try await model.api.register(
                        email: email.trimmingCharacters(in: .whitespaces),
                        password: password,
                        displayName: displayName.isEmpty ? nil : displayName
                    )
                    if result.verificationRequired {
                        withAnimation(.snappy) { stage = .verify }
                    }
                }
            } catch {
                errorText = error.localizedDescription
            }
        }
    }

    private func submitVerify() {
        loading = true
        errorText = nil
        Task {
            defer { loading = false }
            do {
                try await model.api.verifyEmail(email: email.trimmingCharacters(in: .whitespaces), code: code)
            } catch {
                errorText = error.localizedDescription
            }
        }
    }

    private func resend() {
        Task {
            do {
                try await model.api.resendCode(email: email.trimmingCharacters(in: .whitespaces))
                infoText = "验证码已重新发送"
            } catch {
                errorText = error.localizedDescription
            }
        }
    }
}

struct FieldStyle: ViewModifier {
    func body(content: Content) -> some View {
        content
            .padding(.horizontal, 14)
            .padding(.vertical, 12)
            .background(RoundedRectangle(cornerRadius: 12, style: .continuous).fill(Color(.secondarySystemBackground)))
    }
}