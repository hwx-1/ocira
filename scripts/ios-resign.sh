#!/bin/bash
# ios-resign.sh — 模拟器构建后重签，注入 Keychain 所需 entitlements
#
# 背景：Xcode 对模拟器 ad-hoc 签名（Sign to Run Locally）会剥离 entitlements
# （即使设置了 CODE_SIGN_ENTITLEMENTS / DEVELOPMENT_TEAM），导致 Keychain
# 静默失败 errSecMissingEntitlement(-34018)、重启丢会话。
# 模拟器不校验 provisioning profile，构建后手动 codesign 注入即可。
#
# 注意：entitlements 只放 com.apple.application-identifier；
# 无 Team 前缀的 keychain-access-groups 会导致 SpringBoard 拒绝启动。
# 真机发布走 Xcode 自动签名，无需本脚本。
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
APP="$ROOT/apps/mobile-ios/build/DerivedData/Build/Products/Debug-iphonesimulator/MyAgent.app"
ENT="$ROOT/apps/mobile-ios/MyAgent/MyAgent.entitlements"
[ -d "$APP" ] || { echo "[ios-resign] 未找到构建产物，先运行 pnpm ios:build" >&2; exit 1; }
codesign --force --sign - --entitlements "$ENT" --timestamp=none --generate-entitlement-der "$APP"
echo "[ios-resign] 已注入 application-identifier entitlement"