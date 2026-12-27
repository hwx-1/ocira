const { getDefaultConfig } = require("expo/metro-config");
const mobileMetro = require("../../packages/mobile-shared/metro.cjs");

module.exports = mobileMetro(getDefaultConfig(__dirname), __dirname);
