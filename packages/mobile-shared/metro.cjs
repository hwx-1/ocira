const path = require("node:path");

// Shared source is outside the app. Its bare imports must resolve from this
// app, even when the shared package also has its test dependencies installed.
module.exports = function mobileMetro(config, appRoot) {
  config.watchFolders.push(__dirname, path.resolve(__dirname, "../protocol-sdk/src"));
  const resolve = config.resolver.resolveRequest;
  config.resolver.resolveRequest = (context, name, platform) => {
    if (context.originModulePath.startsWith(__dirname + path.sep) &&
        !name.startsWith(".") && !path.isAbsolute(name)) {
      context = { ...context, originModulePath: path.join(appRoot, "package.json") };
    }
    return (resolve ?? context.resolveRequest)(context, name, platform);
  };
  return config;
};
