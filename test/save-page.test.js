const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const puppeteer = require('puppeteer');

const { savePage, withPage, scrape, launch } = require('..');
const { startFixture } = require('./fixture/server');
const { inspectSaved } = require('./fixture/inspect');

let site, checker, browser;

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

before(async () => {
    site = await startFixture();
    checker = await puppeteer.launch({ headless: true });
    browser = await launch();
});

after(async () => {
    await browser?.close();
    await checker?.close();
    await site?.close();
});

// What a complete save of the fixture page looks like when opened offline, with the default adblock: 'annoyances'
// (the cookie banner is hidden, the ads on ads.localhost are kept)
const COMPLETE = {
    cssInJs: true, webFont: true, cssBackgroundImage: true,
    adoptedStyleSheet: true, adoptedBackgroundImage: true, shadowAdoptedStyleSheet: true, closedShadowDom: true,
    img_normal: true, img_slow: true, img_hotlink: true, img_lazy: true, img_datasrc: true,
    manyImages: '40/40', canvas: true,
    frameSaved: true, frameCssInJs: true, frameImg: true, dollarText: true, dollarImg: true, nestedFrameImg: true,
    srcdocFrame: 'saved', strayFrameText: false,
    adImg: 'saved', adFrame: 'saved', cookieBanner: 'hidden', chromeErrorPage: false,
    externalRequests: []
};

function assertSaved(saved, overrides = {}) {
    const expected = { ...COMPLETE, ...overrides };
    for (const [key, value] of Object.entries(expected)) {
        if (value !== undefined) assert.deepEqual(saved[key], value, key);
    }
}

test('saves a complete, self-contained page', async () => {
    const file = path.join(os.tmpdir(), `save-page-we-test-${process.pid}.html`);
    try {
        const result = await savePage(site.base + '/', { path: file });

        assert.equal(fs.readFileSync(file, 'utf8'), result.html);
        assert.deepEqual(result.failed, [{ url: site.base + '/missing.css', reason: 'load:404' }]);
        assert.deepEqual(result.skipped, []);
        assert.equal(result.blockedRequests, 0);
        assert.ok(result.resources > 40);

        const saved = await inspectSaved(checker, result.html);
        assertSaved(saved, { frameSandboxed: false });
        assert.equal(saved.title, 'Fixture "quoted" title');
        assert.match(saved.version, /^save-page-we \d+\.\d+\.\d+/);
    }
    finally {
        fs.rmSync(file, { force: true });
    }
});

test('saves cross-origin frames in a browser with normal web security', async () => {
    const secure = await puppeteer.launch({ headless: true });
    try {
        const result = await savePage({ url: site.base + '/', browser: secure });

        assert.equal(secure.connected, true, 'a supplied browser is left open');

        // Cross-origin frames are captured separately and saved sandboxed, as in the extension.
        // The ad.localhost image and frame are not checked: with web security on they are fetched
        // from Node, which (unlike Chrome) does not resolve *.localhost host names.
        assertSaved(await inspectSaved(checker, result.html), { frameSandboxed: true, adImg: undefined, adFrame: undefined });
    }
    finally {
        await secure.close();
    }
});

test('reuses a browser from launch(), supports scrape() and caps lazy loading of infinite pages', async () => {
    const start = Date.now();
    const result = await scrape({ url: site.base + '/infinite', browser, lazyload: true, lazyLoadMaxTime: 3, viewport: { width: 1200, height: 800 } });

    assert.match(result.html, /start/);
    assert.ok(Date.now() - start < 30000, 'lazy loading stops after lazyLoadMaxTime');

    const second = await savePage(site.base + '/', { browser, loadLazyContent: true });
    assertSaved(await inspectSaved(checker, second.html));
    assert.equal(browser.connected, true);
});

test("adblock: 'none' saves the page exactly as displayed", async () => {
    const result = await savePage(site.base + '/', { browser, adblock: 'none' });

    assertSaved(await inspectSaved(checker, result.html), { cookieBanner: 'shown' });
    assert.equal(result.blockedRequests, 0);
});

test('a page that reloads itself during the save is still saved', async () => {
    const result = await savePage(site.base + '/reloading', { browser });

    assert.match(result.html, /Page that reloads itself/);
    assert.match(result.html, /<img id="slowimg"[^>]* src="data:image\/png;base64,/);
});

test('maxFrameDepth: 0 keeps frame content out of the saved page', async () => {
    const result = await savePage(site.base + '/', { browser, maxFrameDepth: 0 });
    const saved = await inspectSaved(checker, result.html);

    assert.equal(saved.frameSaved, false);
    assert.equal(saved.srcdocFrame, 'blanked');
    assert.deepEqual(saved.externalRequests, []);
});

test('executeScripts: true keeps scripts and event handlers active', async () => {
    const result = await savePage(site.base + '/', { browser, executeScripts: true });
    const saved = await inspectSaved(checker, result.html);

    // The <body onload> handler loads a beacon image from the original site
    assert.ok(saved.externalRequests.some(url => url.includes('/img/beacon.png')), JSON.stringify(saved.externalRequests));
});

test('maxResourceSize reports resources that are too large', async () => {
    const result = await savePage(site.base + '/', { browser, maxResourceSize: 0.01 });

    assert.ok(result.failed.some(failure => failure.url.endsWith('/font/testfont.woff2') && failure.reason === 'maxsize'), JSON.stringify(result.failed));
});

test('withPage() hands over the loaded page, which save() saves', async () => {
    const file = path.join(os.tmpdir(), `save-page-we-withpage-${process.pid}.html`);
    try {
        let screenshot, result;
        const value = await withPage(site.base + '/', { browser, path: file }, async (page, save) => {
            screenshot = await page.screenshot({ clip: { x: 0, y: 0, width: 200, height: 100 } });
            result = await save();
            return 'returned by the callback';
        });

        assert.equal(value, 'returned by the callback');
        assert.ok(screenshot.length > 0);
        assert.equal(fs.readFileSync(file, 'utf8'), result.html);
        assertSaved(await inspectSaved(checker, result.html));
    }
    finally {
        fs.rmSync(file, { force: true });
    }
});

test('the style elements the ad blocker adds are marked when they are added', async () => {
    const added = await withPage(site.base + '/', {
        browser,
        // Records each <style> added to the page, with whether it had the mark at that moment
        beforeLoad: page => page.evaluateOnNewDocument(() => {
            window.addedStyles = [];
            new MutationObserver(records => {
                for (const record of records) {
                    for (const node of record.addedNodes) {
                        if (node.nodeName === 'STYLE') window.addedStyles.push({ marked: node.hasAttribute('data-savepage-adblock'), important: node.textContent.includes('!important'), css: node.textContent.slice(0, 100) });
                    }
                }
            }).observe(document, { childList: true, subtree: true });
        })
    }, page => page.evaluate(() => window.addedStyles));

    // The page's own style elements have no !important rules, the ad blocker's hide elements with them
    const blockerStyles = added.filter(style => style.important);
    assert.ok(blockerStyles.length > 0, JSON.stringify(added));
    assert.deepEqual(blockerStyles.filter(style => !style.marked), []);
});

test('beforeLoad can block requests and turn JavaScript off, and such pages are saved', async () => {
    const { live, result, javaScriptAfterSave } = await withPage(site.base + '/', {
        browser,
        beforeLoad: async page => {
            await page.setJavaScriptEnabled(false);
            // Cooperative interception: a priority above save-page-we's (0) decides
            page.on('request', request => {
                if (!request.isInterceptResolutionHandled() && request.url().endsWith('/img/normal.png')) request.abort('blockedbyclient', 1).catch(() => { });
            });
        }
    }, async (page, save) => {
        const live = await page.evaluate(() => document.getElementById('normal').naturalWidth);
        const result = await save();
        return { live, result, javaScriptAfterSave: page.isJavaScriptEnabled() };
    });

    assert.equal(live, 0, 'the image was blocked while the page loaded');
    assert.equal(javaScriptAfterSave, false, 'JavaScript is turned off again after saving');

    // What the page's scripts would have added is missing; everything else is saved
    assertSaved(await inspectSaved(checker, result.html), {
        cssInJs: false, adoptedStyleSheet: false, adoptedBackgroundImage: false, shadowAdoptedStyleSheet: false, closedShadowDom: false, frameCssInJs: false
    });
});

test('a browser context can be passed as the browser', async () => {
    const context = await browser.createBrowserContext();
    try {
        const result = await savePage(site.base + '/nested', { browser: context });

        assert.match(result.html, /Nested frame/);
        assert.deepEqual(await context.pages(), [], 'the page is closed');
    }
    finally {
        await context.close();
    }
});

test('withPage() rejects misuse and closes the page after errors and timeouts', { timeout: 60000 }, async () => {
    const page = site.base + '/nested';

    await assert.rejects(withPage(page, { browser }), /withPage: callback must be a function/);
    await assert.rejects(withPage({ browser }, () => 1), /withPage: url is required/);
    await assert.rejects(withPage(page, { browser, beforeLoad: true }, () => 1), /beforeLoad must be a function/);
    await assert.rejects(withPage(page, { browser }, async () => { throw new Error('callback failed'); }), /callback failed/);
    await assert.rejects(withPage(page, { browser }, async (p, save) => { await save(); await save(); }), /save\(\) can only be called once/);
    await assert.rejects(withPage(page, { browser }, (p, save) => save({ viewport: { width: 800, height: 600 } })), /'viewport' applies to loading the page/);
    await assert.rejects(withPage(page, { browser, timeout: 5000 }, () => new Promise(() => { })), /withPage: timed out after 5000 ms/);

    let pages;
    for (let wait = 0; wait < 30 && (pages = await browser.pages()).length > 1; wait++) await new Promise(resolve => setTimeout(resolve, 1000));
    assert.equal(pages.length, 1, 'pages are closed after errors');
});

test('a page created only after the time limit expired is closed, and nothing is loaded into it', { timeout: 60000 }, async () => {
    // Creating a page can take longer than the clean-up waits for it (10 s) on a busy machine
    let created = null;
    const slowBrowser = { newPage: () => sleep(10500).then(() => browser.newPage()).then(page => (created = page)) };

    await assert.rejects(savePage(site.base + '/', { browser: slowBrowser, timeout: 50 }), /timed out after 50 ms/);

    for (let wait = 0; wait < 100 && !created?.isClosed(); wait++) await sleep(200);
    assert.ok(created, 'the page was created');
    assert.equal(created.isClosed(), true, 'and closed');
    assert.equal(created.url(), 'about:blank');
});

test('a page whose close never finishes is closed again', { timeout: 60000 }, async () => {
    // As with Chrome on Linux when a page is closed just as it starts loading the URL: the first close is lost
    let closes = 0, closed = false;
    const page = {
        browser: () => ({ userAgent: () => new Promise(() => { }) }),  // loading gets no further, so the time limit expires
        close: () => ++closes === 1 ? new Promise(() => { }) : (closed = true, Promise.resolve()),
        isClosed: () => closed
    };
    const start = Date.now();

    await assert.rejects(savePage(site.base + '/', { browser: { newPage: async () => page }, timeout: 50, adblock: 'none' }), /timed out after 50 ms/);

    assert.equal(closes, 2);
    assert.equal(closed, true);
    assert.ok(Date.now() - start < 9000, 'closed again after 5 s, not after 10 s');
});

test('rejects invalid input and failed saves with clear errors', { timeout: 60000 }, async () => {
    await assert.rejects(savePage(), /url is required/);
    await assert.rejects(savePage({ path: 'x.html' }), /url is required/);
    await assert.rejects(savePage(site.base + '/', { browser, savedItems: 'standard' }), /Option 'savedItems' must be a number/);
    await assert.rejects(savePage(site.base + '/', { browser, adblock: true }), /adblock must be one of/);
    await assert.rejects(savePage(site.base + '/', { browser, maxTotalSize: 0.001 }), /exceeds maxTotalSize/);
    await assert.rejects(savePage(site.base + '/', { browser, timeout: 50 }), /timed out after 50 ms/);

    assert.equal(browser.connected, true);

    // Closing a page that was still being set up can take a few seconds on slow machines
    let pages;
    for (let wait = 0; wait < 30 && (pages = await browser.pages()).length > 1; wait++) await new Promise(resolve => setTimeout(resolve, 1000));
    assert.equal(pages.length, 1, 'pages are closed after errors');
});
