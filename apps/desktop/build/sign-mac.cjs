// Signs the app for Macs again, so that newer versions count as the same app.
//
// Without a certificate from Apple, macOS would only recognize the very same build. After every
// update it would ask again whether the app may use the microphone, and it would refuse the update.
// Now it goes by the name of the app. So another program on the same Mac could claim to be this one.

const { execFileSync } = require('node:child_process');
const { join } = require('node:path');

/** `app` is the folder that ends in `.app`. */
exports.sign = (app, id) => {
  const codesign = (...args) => execFileSync('codesign', [...args, app], { stdio: 'inherit' });
  codesign('--force', '--sign', '-', '--preserve-metadata=entitlements', `-r=designated => identifier "${id}"`);
  codesign('--verify', '--deep', '--strict');
};

exports.default = ({ electronPlatformName, appOutDir, packager }) => {
  // Builds for one processor are put together before they are signed.
  if (electronPlatformName !== 'darwin' || appOutDir.endsWith('-temp')) return;
  const { id, productFilename } = packager.appInfo;
  exports.sign(join(appOutDir, `${productFilename}.app`), id);
};
