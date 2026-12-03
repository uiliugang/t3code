const fs = require("node:fs/promises");
const path = require("node:path");
const { withDangerousMod } = require("expo/config-plugins");

module.exports = function withAndroidGeistLicense(config) {
  return withDangerousMod(config, [
    "android",
    async (config) => {
      const { platformProjectRoot, projectRoot } = config.modRequest;
      const assetDir = path.join(platformProjectRoot, "app/src/main/assets/fonts");
      await fs.mkdir(assetDir, { recursive: true });
      await fs.copyFile(
        path.join(projectRoot, "assets/fonts/Geist-OFL.txt"),
        path.join(assetDir, "Geist-OFL.txt"),
      );
      return config;
    },
  ]);
};
