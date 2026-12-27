const path = require("node:path");
const { getDefaultConfig } = require("expo/metro-config");

const config = getDefaultConfig(__dirname);
// Resolve the same dependency-free portrait IDs as desktop without bundling the SDK.
config.watchFolders.push(path.resolve(__dirname, "../../packages/protocol-sdk/src"));
module.exports = config;
