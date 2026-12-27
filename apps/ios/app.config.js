module.exports = ({ config }) => {
  const iosRemoteNotifications = process.env.OCIRA_IOS_APNS === "1";
  return {
    ...config,
    extra: { ...config.extra, iosRemoteNotifications },
    plugins: config.plugins.map((plugin) =>
      Array.isArray(plugin) && plugin[0] === "expo-notifications"
        ? [plugin[0], { ...plugin[1], enableRemoteNotifications: iosRemoteNotifications }]
        : plugin
    )
  };
};
