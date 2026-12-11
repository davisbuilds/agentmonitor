const minimumVersion = [159, 0, 8154, 58];
function assertPatchedVersion(version) {
  if (!/^\d+\.\d+\.\d+\.\d+$/.test(version)) {
    throw new Error(`Cannot verify Chrome version: ${version}`);
  }
  const parts = version.split('.').map(Number);
  const comparison = parts.map((part, index) => Math.sign(part - minimumVersion[index])).find(value => value !== 0) ?? 0;
  if (comparison < 0) throw new Error(`Chrome ${version} is below the required version ${minimumVersion.join('.')}.`);
}

const browserUse = {
  channel: 'chrome',
  launchOptions: {
    executablePath: process.env.PLAYWRIGHT_CHROME_EXECUTABLE_PATH || undefined,
    chromiumSandbox: process.platform === 'darwin',
  },
};

async function launchPatchedChromium(options = {}) {
  const { chromium } = await import('@playwright/test');
  const browser = await chromium.launch({ ...options, channel: browserUse.channel, ...browserUse.launchOptions });
  try {
    assertPatchedVersion(browser.version());
    return browser;
  } catch (error) {
    await browser.close();
    throw error;
  }
}

async function checkBrowser() {
  const browser = await launchPatchedChromium();
  try { console.log(`Verified Chrome ${browser.version()} (minimum ${minimumVersion.join('.')})`); }
  finally { await browser.close(); }
}

module.exports = checkBrowser;
module.exports.assertPatchedVersion = assertPatchedVersion;
module.exports.browserUse = browserUse;
module.exports.launchPatchedChromium = launchPatchedChromium;
