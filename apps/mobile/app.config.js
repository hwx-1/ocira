module.exports = ({ config }) => {
  const iosRemoteNotifications = process.env.OCIRA_IOS_APNS === "1";
  // EAS file secret or local path. Neither the file nor its contents belong in JS extras.
  const googleServicesFile = process.env.OCIRA_ANDROID_GOOGLE_SERVICES?.trim();
  return {
    ...config,
    android: {
      ...config.android,
      ...(googleServicesFile ? { googleServicesFile } : {})
    },
    extra: {
      ...config.extra,
      iosRemoteNotifications,
      androidRemoteNotifications: Boolean(googleServicesFile)
    },
    plugins: config.plugins.map((plugin) =>
      Array.isArray(plugin) && plugin[0] === "expo-notifications"
        ? [plugin[0], { ...plugin[1], enableRemoteNotifications: iosRemoteNotifications }]
        : plugin
    )
  };
};
