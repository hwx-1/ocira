module.exports = ({ config }) => {
  // Keep the EAS file secret out of the JS extras.
  const googleServicesFile = process.env.OCIRA_ANDROID_GOOGLE_SERVICES?.trim();
  return {
    ...config,
    android: {
      ...config.android,
      ...(googleServicesFile ? { googleServicesFile } : {})
    },
    extra: { ...config.extra, androidRemoteNotifications: Boolean(googleServicesFile) }
  };
};
