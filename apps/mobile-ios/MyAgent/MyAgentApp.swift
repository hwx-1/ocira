import SwiftUI

@main
struct MyAgentApp: App {
    @State private var model = AppModel()

    var body: some Scene {
        WindowGroup {
            RootView()
                .environment(model)
        }
    }
}

struct RootView: View {
    @Environment(AppModel.self) private var model
    @Environment(\.scenePhase) private var scenePhase
    @AppStorage("appearance") private var appearance = "system"

    var body: some View {
        Group {
            if model.session == nil {
                AuthView()
            } else {
                HomeView()
            }
        }
        .overlay(alignment: .top) {
            if let banner = model.banner {
                HStack(spacing: 8) {
                    Image(systemName: "info.circle.fill")
                        .font(.footnote)
                    Text(banner)
                        .font(.footnote.weight(.medium))
                }
                .foregroundStyle(.white)
                .padding(.horizontal, 16)
                .padding(.vertical, 10)
                .background(Capsule().fill(Color.black.opacity(0.85)))
                .padding(.top, 8)
                .transition(.move(edge: .top).combined(with: .opacity))
                .zIndex(10)
            }
        }
        .animation(.snappy, value: model.banner)
        .animation(.snappy, value: model.session == nil)
        .preferredColorScheme(colorScheme)
        .onChange(of: scenePhase) { _, phase in
            if phase == .active { model.handleForeground() }
        }
    }

    private var colorScheme: ColorScheme? {
        switch appearance {
        case "light": return .light
        case "dark": return .dark
        default: return nil
        }
    }
}