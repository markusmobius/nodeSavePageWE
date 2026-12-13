/************************************************************************/
/*                                                                      */
/*      save-page-we - save a web page as a single HTML file            */
/*                                                                      */
/*      Based on: Save Page WE - Generic WebExtension - Background Page */
/*      Copyright (C) 2016-2023 DW-dev                                  */
/*                                                                      */
/*      Adapted for Node/Puppeteer by Markus Mobius                     */
/*      markusmobius@gmail.com                                          */
/*                                                                      */
/*      Distributed under the GNU General Public License version 2      */
/*      See LICENSE file and http://www.gnu.org/licenses/               */
/*                                                                      */
/************************************************************************/

const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const { loadAdblocker, isBlockedResource } = require('./adblock');
const { version } = require('../package.json');

// Scripts injected into the page being saved (see lib/page/)
const SAVE_PAGE_SCRIPT = path.join(__dirname, 'page', 'save-page.js');
const CAPTURE_FRAME_EXPRESSION = '(function () {\n' + fs.readFileSync(path.join(__dirname, 'page', 'capture-frame.js'), 'utf8') + '\nreturn savepage_captureFrame();\n})()';

// Web security is disabled so that the page script can fetch cross-origin resources and read
// cross-origin frames. Chrome only honours one --disable-features switch, so all features are in one.
const BROWSER_ARGS = [
    '--disable-web-security',
    '--disable-features=IsolateOrigins,site-per-process,BlockInsecurePrivateNetworkRequests',
    '--disable-site-isolation-trials',
    '--proxy-server=direct://',
    '--proxy-bypass-list=*'
];

const DEFAULTS = {
    timeout: 300000,            // overall time limit for one page (ms)
    navigationTimeout: 180000,  // time limit for page.goto (ms)
    waitUntil: null,            // puppeteer waitUntil for page.goto - null: DOMContentLoaded, then wait up to loadTimeout for the load event
    loadTimeout: 30000,         // max time to wait for the load event after DOMContentLoaded (ms)
    fontTimeout: 10000,         // max time to wait for document.fonts.ready (ms)
    imageTimeout: 10000,        // max time to wait for images to finish loading before saving (ms)
    frameTimeout: 10000,        // max time to capture each frame (ms)
    delay: 0,                   // extra time to wait before saving (ms)
    viewport: { width: 1600, height: 10000 },
    userAgent: null,            // null: the browser's own user agent without "Headless"
    adblock: 'annoyances',      // 'none', 'annoyances' (cookie notices and pop-ups, ads kept), 'simple' (ads and trackers) or 'extended' (all, plus the StevenBlack hosts list)
    beforeLoad: null            // async page => {}: called before the page is loaded, e.g. to block requests or turn JavaScript off
};

// Options that apply to loading the page, which save() can't change
const LOAD_OPTIONS = new Set(['url', 'browser', 'timeout', 'navigationTimeout', 'waitUntil', 'loadTimeout', 'fontTimeout', 'delay', 'viewport', 'userAgent', 'adblock', 'beforeLoad']);

const CLOSE_TIMEOUT = 10000;  // max time to close a page or browser after saving (ms)
const CLOSE_RETRY_TIMEOUT = 5000;  // a page whose close hasn't finished by then is closed again (ms)

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

function withTimeout(promise, ms, message) {
    let timer;
    const timeout = new Promise((resolve, reject) => {
        timer = setTimeout(() => reject(new Error(message)), ms);
    });
    return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

/**
 * Launch a browser configured for saving pages. Pass the result as the `browser` option
 * to save several pages without starting a new browser each time.
 *
 * If Chrome for Puppeteer is not installed, it is downloaded the first time (see downloadChrome).
 *
 * @param {object} [options] - Puppeteer launch options; `args` are added to the required Chrome flags
 */
async function launch(options = {}) {
    const puppeteer = require('puppeteer');
    const start = () => puppeteer.launch({
        headless: true,
        // No per-call protocol limit - savePage() enforces its own overall `timeout` (the 180 s default would cut long saves short)
        protocolTimeout: 0,
        ...options,
        args: [...BROWSER_ARGS, ...(options.args || [])]
    });

    try {
        return await start();
    }
    catch (e) {
        throwIfLibrariesMissing(e);
        if (!isChromeMissing(e) || options.executablePath) throw e;

        // Newer npm versions don't run the install scripts of packages, so Puppeteer's Chrome download may not have happened
        if (!/^(1|true|yes)$/i.test(process.env.PUPPETEER_SKIP_DOWNLOAD || '')) {
            try {
                await downloadChrome();
                return await start();
            }
            catch (retryError) {
                throwIfLibrariesMissing(retryError);
                if (!isChromeMissing(retryError)) throw retryError;
            }
        }

        throw cleanError('Chrome for Puppeteer is not installed. Install it with:\n\n  npx puppeteer browsers install chrome', e);
    }
}

function isChromeMissing(error) {
    return /Could not find (Chrome|Chromium)/i.test(error && error.message);
}

// On Linux (including WSL), Chrome needs system libraries that are not always installed - which needs root.
// Chrome lists the Debian/Ubuntu packages it needs in deb.deps next to its executable.
function throwIfLibrariesMissing(error) {
    const match = /\n\s*(\/\S+): error while loading shared libraries: (\S+?):/.exec(error && error.message);
    if (!match) return;

    const [, executable, library] = match;
    const deps = path.join(path.dirname(executable), 'deb.deps');
    const command = fs.existsSync(deps)
        ? `sudo apt-get satisfy -y --no-install-recommends "$(paste -sd, ${deps})"`
        : 'sudo npx puppeteer browsers install chrome --install-deps';

    throw cleanError(`Chrome can't start because the system library ${library} is missing. Install the libraries Chrome needs (one time) with:\n\n  ${command}`, error);
}

// Error with just our explanation - Puppeteer's long original error is kept as a non-enumerable property, so it
// isn't printed with the message but is still available for debugging (error.puppeteerError)
function cleanError(message, original) {
    const error = new Error(message);
    Object.defineProperty(error, 'puppeteerError', { value: original, enumerable: false });
    return error;
}

let chromeDownload = null;

// Runs Puppeteer's own installer (the install script npm skipped) - once per process, even if several launches need it.
// Its progress goes to stderr, so it doesn't mix with saved HTML written to stdout.
function downloadChrome() {
    if (!chromeDownload) {
        process.stderr.write('save-page-we: Chrome for Puppeteer is not installed - downloading it (one time, about 200 MB)...\n');

        // Puppeteer's installer reports failures but always exits with code 0 (so that npm install doesn't fail),
        // so whether Chrome is there is checked by launching it again afterwards
        chromeDownload = (async () => {
            const first = await runPuppeteerInstaller();
            if (first.code !== 0) throw new Error(`Chrome download failed (exit code ${first.code})`);

            // A download that was interrupted earlier leaves a browser folder without the browser, which the installer
            // won't overwrite - it names the folder to delete. Delete it and try once more.
            const leftovers = incompleteBrowserFolders(first.output);
            if (leftovers.length === 0) return;

            for (const folder of leftovers) {
                process.stderr.write(`save-page-we: deleting incomplete earlier download ${folder}\n`);
                fs.rmSync(folder, { recursive: true, force: true });
            }
            const second = await runPuppeteerInstaller();
            if (second.code !== 0) throw new Error(`Chrome download failed (exit code ${second.code})`);
        })();
        chromeDownload.catch(() => { chromeDownload = null; });  // allow another attempt later
    }
    return chromeDownload;
}

function runPuppeteerInstaller() {
    const installer = path.join(path.dirname(require.resolve('puppeteer/package.json')), 'install.mjs');
    return new Promise((resolve, reject) => {
        let output = '';
        // Only Chrome is needed - not chrome-headless-shell, which Puppeteer downloads too by default
        const env = { PUPPETEER_CHROME_HEADLESS_SHELL_SKIP_DOWNLOAD: 'true', ...process.env };
        const child = spawn(process.execPath, [installer], { stdio: ['ignore', 'pipe', 'pipe'], env });
        for (const stream of [child.stdout, child.stderr]) {
            stream.on('data', chunk => {
                output += chunk;
                // Hide the installer's notes about browsers it was told not to download - they only confuse
                const shown = String(chunk).split('\n').filter(line => !/^\*\*INFO\*\* Skipping .* download as instructed/.test(line)).join('\n');
                if (shown.trim()) process.stderr.write(shown);
            });
        }
        child.on('error', reject);
        child.on('close', code => resolve({ code, output }));
    });
}

// Folders named in Puppeteer's "The browser folder (...) exists but the executable (...) is missing" error.
// Only folders that look like a Puppeteer browser install (<browser>/<platform>-<version>) are returned.
function incompleteBrowserFolders(output) {
    const folders = new Set();
    for (const match of output.matchAll(/browser folder \((.+?)\) exists but the executable/g)) {
        const folder = path.resolve(match[1]);
        const isBrowserFolder = /^(linux|linux_arm|mac|mac_arm|win32|win64)-[\w.]+$/.test(path.basename(folder)) &&
            /^(chrome|chrome-headless-shell|chromedriver|chromium|firefox)$/.test(path.basename(path.dirname(folder)));
        if (isBrowserFolder && fs.existsSync(folder)) folders.add(folder);
    }
    return [...folders];
}

/**
 * Save a web page as a single self-contained HTML file.
 *
 * @param {string|object} url - URL of the page, or an options object that includes `url`
 * @param {object} [options] - { path?, browser?, adblock?, ... } (see README)
 * @returns {Promise<{html: string, resources: number, failed: Array<{url, reason}>, skipped: Array<{url, size}>, blockedRequests: number, blockedHosts: string[]}>}
 */
async function savePage(url, options = {}) {
    return openPage('savePage', taskOf(url, options), (page, save) => save());
}

/**
 * Load a web page as savePage() does and call `callback(page, save)` with the loaded Puppeteer page, for example to
 * take a screenshot of the page that is saved. `save(options)` saves the page and returns the same result as savePage().
 * The page is closed when the callback is done, also after errors, and `timeout` includes the callback.
 *
 * @param {string|object} url - URL of the page, or an options object that includes `url`
 * @param {object} [options] - the options of savePage() (can be left out)
 * @param {function} callback - async (page, save) => any
 * @returns {Promise<any>} what the callback returns
 */
async function withPage(url, options, callback) {
    if (typeof options == 'function' && callback === undefined) {
        callback = options;
        options = {};
    }
    if (typeof callback != 'function') throw new TypeError('withPage: callback must be a function');

    return openPage('withPage', taskOf(url, options), callback);
}

function taskOf(url, options) {
    return (url !== null && typeof url == 'object') ? url : { ...options, url };
}

async function openPage(caller, task, callback) {
    if (typeof task.url != 'string' || task.url == '') throw new TypeError(`${caller}: url is required`);

    const settings = { ...DEFAULTS };
    for (const [name, value] of Object.entries(task)) if (value !== undefined) settings[name] = value;

    const {
        url: pageUrl, path: outputPath, browser: suppliedBrowser,
        timeout, navigationTimeout, waitUntil, loadTimeout, fontTimeout, imageTimeout, frameTimeout, delay, viewport, userAgent, adblock, beforeLoad,
        ...clientOptions
    } = settings;

    if (beforeLoad !== null && typeof beforeLoad != 'function') throw new TypeError(`${caller}: beforeLoad must be a function`);

    clientOptions.versionString = `save-page-we ${version}`;

    // Load filter lists before starting the browser so download errors are reported straight away
    const blocker = adblock === 'none' ? null : await loadAdblocker(adblock);

    const blocked = { requests: 0, hosts: new Set() };

    // A browser from launch(), or one of its browser contexts
    const browser = suppliedBrowser || await launch();
    let page, pageCreation, stopCounting, finished = false;

    // Work left over after the time limit (which can't be cancelled) stops at the next of these checks
    const stopIfFinished = () => {
        if (finished) throw new Error(`${caller}: stopped after the time limit`);
    };

    try {
        return await withTimeout((async () => {
            pageCreation = browser.newPage();
            page = await pageCreation;
            stopIfFinished();
            const save = await load();
            stopIfFinished();
            return await callback(page, save);
        })(), timeout, `${caller}: timed out after ${timeout} ms ${caller == 'savePage' ? 'saving' : 'with'} ${pageUrl}`);
    }
    finally {
        finished = true;
        if (stopCounting) stopCounting();

        // If the timeout expired while the page was being created, close it once it exists - also when that takes
        // longer than CLOSE_TIMEOUT (it can on a busy machine), so that no page is left open in a supplied browser
        if (!page && pageCreation) {
            page = await withTimeout(pageCreation, CLOSE_TIMEOUT, 'create page').catch(() => {
                pageCreation.then(closePage).catch(() => { });
                return null;
            });
        }

        // Clean-up must not hang either (Puppeteer's own protocol timeout is disabled by launch())
        if (page) await closePage(page);
        if (!suppliedBrowser) {
            await withTimeout(browser.close(), CLOSE_TIMEOUT, 'close browser').catch(() => {
                try { browser.process()?.kill('SIGKILL'); } catch (e) { }
            });
        }
    }

    // Loads the page and returns the function that saves it
    async function load() {
        const ua = userAgent || (await page.browser().userAgent()).replace('HeadlessChrome', 'Chrome');

        await page.setUserAgent(ua);
        await page.setViewport(viewport);

        // Allow injected scripts to be executed
        await page.setBypassCSP(true);


        if (blocker) {
            stopCounting = await enableAdblock(page, blocker, blocked);
            if (finished) stopCounting();  // timed out meanwhile - don't leave listeners on the shared blocker
        }

        // Some pages reload themselves, e.g. news sites after a few minutes without user activity, which would
        // interrupt a long save - so while the page is saved, it is not allowed to navigate away
        let saving = false;
        await page.setRequestInterception(true);
        page.on('request', request => {
            if (request.isInterceptResolutionHandled()) return;

            // Cooperative interception (with priorities) so this works together with the ad blocker's request handler
            if (saving && request.isNavigationRequest() && request.frame() === page.mainFrame()) request.abort('aborted', 1).catch(() => { });
            else request.continue(request.continueRequestOverrides(), 0).catch(() => { });
        });

        // Fallback for resources the page itself cannot fetch (equivalent of the extension's background fetch).
        // Only usable while the page is being saved, not by the page's own scripts before or after.
        let nodeFetchAllowed = false;
        await page.exposeFunction('savepage_nodeFetch', async (resourceUrl, referer, maxTimeSecs, maxSizeMB, mimeType) =>
            nodeFetchAllowed ? nodeFetch(resourceUrl, referer, ua, maxTimeSecs, maxSizeMB, blocker && (target => isBlockedResource(blocker, target, pageUrl, mimeType))) : { error: 'disabled' });

        if (beforeLoad) await beforeLoad(page);

        stopIfFinished();
        await page.goto(pageUrl, { timeout: navigationTimeout, waitUntil: waitUntil || 'domcontentloaded' });

        if (!waitUntil) {
            // Wait for images and fonts referenced by the initial document - but don't fail if the page never finishes loading
            await waitForReadyState(page, loadTimeout, () => finished);
        }

        await withTimeout(page.evaluate(() => document.fonts.ready.then(() => true)), fontTimeout, 'fonts').catch(() => { });

        if (delay > 0) await sleep(delay);

        let saveCalled = false;

        return async function save(options = {}) {
            if (saveCalled) throw new Error(`${caller}: save() can only be called once`);
            saveCalled = true;
            if (finished) throw new Error(`${caller}: save() was called after the page was closed`);

            const { path: savePath = outputPath, imageTimeout: imageWait = imageTimeout, frameTimeout: frameWait = frameTimeout, ...saveOptions } = options || {};
            const pageOptions = { ...clientOptions };
            for (const [name, value] of Object.entries(saveOptions)) {
                if (LOAD_OPTIONS.has(name)) throw new TypeError(`save(): '${name}' applies to loading the page - give it to ${caller}()`);
                if (value !== undefined) pageOptions[name] = value;
            }

            // A page loaded with JavaScript turned off (see beforeLoad) needs it to run the save script. The page's own
            // scripts were skipped while it loaded and don't run now.
            const javaScriptWasOff = !page.isJavaScriptEnabled();

            saving = true;
            try {
                if (javaScriptWasOff) await page.setJavaScriptEnabled(true);

                await page.addScriptTag({ path: SAVE_PAGE_SCRIPT });

                await page.evaluate(options => savepage_prepare(options), pageOptions);

                // Lazy images released by savepage_prepare choose their final source (currentSrc) while loading
                await page.waitForFunction(() => Array.from(document.images).every(img => img.complete), { timeout: imageWait, polling: 200 }).catch(() => { });

                await exposeClosedShadowRoots(page);

                const frames = await captureFrames(page, frameWait);

                let result;
                nodeFetchAllowed = true;
                try {
                    result = await page.evaluate(frameData => savepage_save(frameData), frames);
                }
                finally {
                    nodeFetchAllowed = false;
                }

                if (savePath) await fs.promises.writeFile(savePath, result.html);

                return {
                    html: result.html,
                    ...result.report,
                    failed: result.report.failed.filter(failure => failure.reason != 'blocked'),
                    blockedRequests: blocked.requests,
                    blockedHosts: [...blocked.hosts].sort()
                };
            }
            finally {
                saving = false;
                if (javaScriptWasOff && !finished) await page.setJavaScriptEnabled(false).catch(() => { });
            }
        };
    }
}

// A close that coincides with the start of the page's navigation can be lost (seen with Chrome on Linux): it never
// finishes and the page loads anyway, but closing the page again works
async function closePage(page) {
    for (let attempt = 1; attempt <= 2 && !page.isClosed(); attempt++) {
        await withTimeout(page.close(), attempt == 1 ? CLOSE_RETRY_TIMEOUT : CLOSE_TIMEOUT, 'close page').catch(() => { });
    }
}

// Checked from Node rather than by polling in the page, which needs the page's JavaScript (turned off by some callers).
// Stops early when the save is over or the page closed, whose errors would otherwise keep it polling.
async function waitForReadyState(page, timeout, stopped) {
    const end = Date.now() + timeout;
    while (Date.now() < end && !stopped() && !page.isClosed()) {
        const complete = await withTimeout(page.evaluate(() => document.readyState === 'complete'), Math.min(5000, Math.max(1, end - Date.now())), 'readyState').catch(() => false);
        if (complete) return;
        await sleep(200);
    }
}

async function enableAdblock(page, blocker, blocked) {
    // Blocks requests (the page being saved is never blocked) and hides ad elements with injected styles, which are saved with the page
    await blocker.enableBlockingInPage(page);

    // Count requests that were blocked or replaced by a stub (e.g. a no-op ad script). The blocker is shared, so only count this page's requests.
    const count = request => {
        const details = request._originalRequestDetails;
        let frame = null;
        try { frame = details && details.frame(); } catch (e) { }
        if (!frame || frame.page() !== page) return;

        blocked.requests++;
        try { blocked.hosts.add(new URL(request.url).hostname); } catch (e) { }
    };

    blocker.on('request-blocked', count);
    blocker.on('request-redirected', count);

    return () => {
        blocker.unsubscribe('request-blocked', count);
        blocker.unsubscribe('request-redirected', count);
    };
}

// Shadow DOM created as "closed" (web components use it for content such as headline lists) can't be read by the
// page scripts that save the page. The DevTools protocol can see it, so give each closed shadow root to its host
// element as openOrClosedShadowRoot - the property the extension's save code reads (Firefox gives it to extensions).
// The page itself is not changed: its scripts still see closed shadow roots.
async function exposeClosedShadowRoots(page) {
    let cdp;
    try {
        cdp = await page.createCDPSession();
        const { root } = await cdp.send('DOM.getDocument', { depth: -1, pierce: true });

        const closed = [];
        const walk = node => {
            for (const shadow of node.shadowRoots || []) {
                if (shadow.shadowRootType === 'closed') closed.push({ host: node.backendNodeId, shadow: shadow.backendNodeId });
                walk(shadow);
            }
            for (const child of node.children || []) walk(child);
            if (node.contentDocument) walk(node.contentDocument);
        };
        walk(root);

        await Promise.all(closed.map(async ({ host, shadow }) => {
            try {
                const [{ object: hostObject }, { object: shadowObject }] = await Promise.all([
                    cdp.send('DOM.resolveNode', { backendNodeId: host }),
                    cdp.send('DOM.resolveNode', { backendNodeId: shadow })
                ]);
                await cdp.send('Runtime.callFunctionOn', {
                    objectId: hostObject.objectId,
                    functionDeclaration: 'function (shadowRoot) { Object.defineProperty(this, "openOrClosedShadowRoot", { value: shadowRoot, configurable: true }); }',
                    arguments: [{ objectId: shadowObject.objectId }]
                });
            }
            catch (e) { }  // element removed meanwhile
        }));
    }
    catch (e) { }  // closed shadow DOM is then left out, as before
    finally {
        if (cdp) await cdp.detach().catch(() => { });
    }
}

async function captureFrames(page, frameTimeout) {
    // Frames whose navigation failed or was blocked show Chrome's error page - don't save that
    const frames = page.frames().filter(frame => !frame.detached && !frame.url().startsWith('chrome-error:'));

    const results = await Promise.all(frames.map(frame =>
        withTimeout(frame.evaluate(CAPTURE_FRAME_EXPRESSION), frameTimeout, 'frame').catch(() => null)));

    return results.filter(Boolean);
}

async function nodeFetch(resourceUrl, referer, userAgent, maxTimeSecs, maxSizeMB, isBlocked) {
    if (!/^https?:/i.test(resourceUrl)) return { error: 'scheme' };

    const maxBytes = maxSizeMB * 1024 * 1024;
    const headers = { 'User-Agent': userAgent, 'Accept': '*/*' };
    if (referer) headers['Referer'] = referer;

    try {
        const signal = AbortSignal.timeout(maxTimeSecs * 1000);
        let response;

        // Follow redirects manually so that redirects to blocked resources are not followed
        for (let redirects = 0; ; redirects++) {
            if (isBlocked && isBlocked(resourceUrl)) return { error: 'blocked' };

            response = await fetch(resourceUrl, { headers, redirect: 'manual', signal });

            const location = response.headers.get('location');
            if (response.status < 300 || response.status > 399 || !location || redirects >= 10) break;

            await response.body?.cancel().catch(() => { });
            resourceUrl = new URL(location, resourceUrl).href;
            if (!/^https?:/i.test(resourceUrl)) return { error: 'scheme' };
        }

        if (response.status !== 200) {
            await response.body?.cancel().catch(() => { });
            return { status: response.status };
        }

        if (+response.headers.get('content-length') > maxBytes) {
            await response.body?.cancel().catch(() => { });
            return { error: 'maxsize' };
        }

        const buffer = Buffer.from(await response.arrayBuffer());

        if (buffer.length > maxBytes) return { error: 'maxsize' };

        return { status: 200, contentType: response.headers.get('content-type') || '', base64: buffer.toString('base64') };
    }
    catch (e) {
        return { error: (e.name === 'TimeoutError' || e.name === 'AbortError') ? 'maxtime' : 'network' };
    }
}

/**
 * Same as savePage(options) - kept for compatibility with earlier versions.
 */
function scrape(task) {
    return savePage(task);
}

module.exports = { savePage, withPage, scrape, launch };
