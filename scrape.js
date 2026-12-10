const puppeteer = require('puppeteer');
const fs = require('fs');
const path = require('path');
const readline = require('readline');

const STATES = [
    'AL','AK','AZ','AR','CA','CO','CT','DE','FL','GA',
    'HI','ID','IL','IN','IA','KS','KY','LA','ME','MD',
    'MA','MI','MN','MS','MO','MT','NE','NV','NH','NJ',
    'NM','NY','NC','ND','OH','OK','OR','PA','RI','SC',
    'SD','TN','TX','UT','VT','VA','WA','WV','WI','WY','DC'
];

// Optional Obsidian sync (local-only enhancement). Guarded so the scraper still
// runs in CI / environments where sync-obsidian.js or an Obsidian vault is absent.
let syncToObsidian = () => {};
let OBSIDIAN_DIR = '';
try {
    ({ syncToObsidian, OBSIDIAN_DIR } = require('./sync-obsidian'));
} catch (e) {
    console.log('Obsidian sync module not available — skipping local sync');
}

// Optional Gmail IMAP auto-fetch for the 2FA verification code. When configured
// (gmail-config.json or GMAIL_USER/GMAIL_APP_PASSWORD), login can self-heal
// unattended — including the local scheduled task.
let fetchLatestVerificationCode = async () => null;
let getGmailConfig = () => null;
try {
    ({ fetchLatestVerificationCode, getGmailConfig } = require('./gmail-imap'));
} catch (e) {
    console.log('Gmail IMAP module not available — 2FA auto-fetch disabled:', e.message);
}

const COOKIES_FILE = path.join(__dirname, 'cookies.json');
/** Exit code when the bizee session expired and couldn't be renewed: daily.js
 *  tells the person to run "npm run login" (see its failure alert). */
const EXIT_LOGIN_NEEDED = 2;
const OUTPUT_FILE = path.join(__dirname, 'states.json');
const LOGIN_URL = 'https://bizee.tech/login';
const BASE_URL = 'https://bizee.tech/resources-guide/?state=';

const USERNAME = process.env.BIZEE_USERNAME || '';
const PASSWORD = process.env.BIZEE_PASSWORD || '';

function prompt(question) {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
    return new Promise(resolve => rl.question(question, answer => { rl.close(); resolve(answer); }));
}

async function saveCookies(page) {
    const cookies = await page.cookies();
    fs.writeFileSync(COOKIES_FILE, JSON.stringify(cookies, null, 2));
    console.log(`Saved ${cookies.length} cookies to ${COOKIES_FILE}`);
}

async function loadCookies(page) {
    if (!fs.existsSync(COOKIES_FILE)) return false;
    try {
        const cookies = JSON.parse(fs.readFileSync(COOKIES_FILE, 'utf8'));
        await page.setCookie(...cookies);
        console.log(`Loaded ${cookies.length} cookies`);
        return true;
    } catch (e) {
        console.log('Failed to load cookies:', e.message);
        return false;
    }
}

async function login(page, interactive = false) {
    console.log('Navigating to login page...');
    await page.goto(LOGIN_URL, { waitUntil: 'domcontentloaded', timeout: 30000 });

    // Check if already logged in (redirected away from login)
    if (!page.url().includes('/login')) {
        console.log('Already logged in');
        return true;
    }

    // No saved credentials (BIZEE_USERNAME/BIZEE_PASSWORD unset): in --login
    // mode, let the person log in by hand in the opened window, 2FA and all,
    // and pick the session up once the page leaves /login. Unattended runs
    // can't do that — fail with a clear message instead of submitting an
    // empty form.
    if (!USERNAME || !PASSWORD) {
        if (!interactive) {
            console.log('Session expired and no BIZEE_USERNAME/BIZEE_PASSWORD set — run "npm run login" to log in by hand.');
            return false;
        }
        console.log('\n👉 Log in to Bizee in the browser window that just opened (including the verification code).');
        console.log('   Waiting up to 10 minutes...');
        const deadline = Date.now() + 10 * 60 * 1000;
        while (Date.now() < deadline) {
            await new Promise(r => setTimeout(r, 2000));
            const url = page.url();
            if (!url.includes('/login') && !url.includes('verif')) {
                console.log('Login successful');
                await saveCookies(page);
                return true;
            }
        }
        console.log('Timed out waiting for a manual login.');
        return false;
    }

    // Fill login form
    await page.waitForSelector('input[name="username"]', { timeout: 10000 });
    console.log('Found username field, filling form...');
    await page.type('input[name="username"]', USERNAME);
    await page.type('input[name="password"]', PASSWORD);

    // Debug: check what's on the page
    const formDebug = await page.$$eval('button, input[type="submit"]', els => els.map(e => ({ tag: e.tagName, type: e.type, text: e.textContent.trim(), visible: e.offsetParent !== null })));
    console.log('Buttons found:', JSON.stringify(formDebug));

    // Click submit - try multiple selectors. Record the time so Gmail auto-fetch
    // only accepts a code that arrived as a result of THIS login attempt.
    const codeRequestedAt = Date.now();
    const submitBtn = await page.$('button[type="submit"]') || await page.$('button.btn-success') || await page.$('button.btn');
    if (!submitBtn) {
        console.log('No submit button found, pressing Enter...');
        await page.keyboard.press('Enter');
    } else {
        await submitBtn.click();
    }
    // Wait for page to change
    await page.waitForNavigation({ waitUntil: 'domcontentloaded', timeout: 15000 }).catch(() => {});
    // Extra settle time
    await new Promise(r => setTimeout(r, 2000));

    // Check for verification code page
    const pageContent = await page.content();
    const needsVerification = pageContent.includes('verification') || pageContent.includes('Verification') || pageContent.includes('verify');

    if (needsVerification) {
        console.log('\n⚠️  Verification code required!');
        console.log('Current URL:', page.url());

        let code = null;
        const isTTY = process.stdin.isTTY;

        // 1) Explicit override always wins.
        if (process.env.VERIFICATION_CODE) {
            code = process.env.VERIFICATION_CODE.trim();
            console.log('Using verification code from VERIFICATION_CODE env var');
        }

        // 2) Auto-fetch from Gmail (works in both interactive and unattended modes,
        //    so the local scheduled task can self-heal when the session expires).
        if (!code && getGmailConfig()) {
            console.log('Fetching verification code from Gmail (no-reply@incfile.com)...');
            code = await fetchLatestVerificationCode({
                fromContains: 'incfile.com',
                sinceTs: codeRequestedAt,
                timeoutMs: 120000
            });
            if (code) {
                console.log(`Got verification code from Gmail: ${code.replace(/.(?=.{2})/g, '*')}`);
            } else {
                console.log('Could not retrieve a code from Gmail within the timeout.');
            }
        }

        // 3) Manual fallbacks: file relay (non-TTY) or prompt (TTY) — only when interactive.
        if (!code && interactive) {
            if (!isTTY) {
                console.log('Check email for code from no-reply@incfile.com');
                console.log('Waiting for verification code... Write it to verification-code.txt');
                const codeFile = path.join(__dirname, 'verification-code.txt');
                if (fs.existsSync(codeFile)) fs.unlinkSync(codeFile);
                const maxWait = 1800000; // 30 minutes
                const start = Date.now();
                while (Date.now() - start < maxWait) {
                    if (fs.existsSync(codeFile)) {
                        code = fs.readFileSync(codeFile, 'utf8').trim();
                        fs.unlinkSync(codeFile);
                        break;
                    }
                    await new Promise(r => setTimeout(r, 2000));
                }
            } else {
                code = (await prompt('Enter verification code: ')).trim();
            }
        }

        if (!code) {
            console.log('No verification code obtained — cannot complete login.');
            console.log('Configure Gmail auto-fetch (gmail-config.json), set VERIFICATION_CODE, or run with --login to relay manually.');
            return false;
        }

        // Find the code input — could be various names
        const codeInput = await page.$('input[name="2fa"], input[name="code"], input[name="verification_code"], input[name="otp"], input[type="text"]:not([name="username"]), input[type="number"]');
        if (codeInput) {
            await codeInput.click({ clickCount: 3 });
            await codeInput.type(code.trim());
        } else {
            console.log('Could not find code input, trying all text inputs...');
            const allInputs = await page.$$('input[type="text"]');
            if (allInputs.length > 0) {
                await allInputs[0].click({ clickCount: 3 });
                await allInputs[0].type(code.trim());
            }
        }

        // Click submit — try multiple selectors
        const submitBtn = await page.$('button[type="submit"], input[type="submit"], button.btn, .btn-success, .btn-primary');
        if (submitBtn) {
            await Promise.all([
                page.waitForNavigation({ waitUntil: 'domcontentloaded', timeout: 15000 }).catch(() => {}),
                submitBtn.click()
            ]);
        } else {
            console.log('Could not find submit button — pressing Enter');
            await page.keyboard.press('Enter');
            await page.waitForNavigation({ waitUntil: 'domcontentloaded', timeout: 15000 }).catch(() => {});
        }
    }

    // Check if login succeeded
    const finalUrl = page.url();
    if (finalUrl.includes('/login') || finalUrl.includes('verif')) {
        console.log('Login failed — still on login/verification page:', finalUrl);
        return false;
    }

    console.log('Login successful');
    await saveCookies(page);
    return true;
}

// Extraction function — runs in the browser context (mirrors background.js logic)
async function extractStateData(page) {
    return await page.evaluate(async () => {
        // Wait for dynamic content
        await new Promise(r => setTimeout(r, 3000));

        // Extract formation filing fees. Column-position-based (not
        // header-driven) because bizee inserted a new "Offer" column
        // between Formation and State Fee at some point, which silently
        // shifted cells[1]/cells[2] to hold Offer/State-Fee instead of
        // State-Fee/Expedited — so this now reads the header row's own
        // labels to find the right columns, with the old fixed positions
        // only as a fallback if the header can't be parsed. Header row is
        // skipped by index (row 0), not by matching its label text, since
        // that text itself changed ("Formation Filing Fees" -> "Formation").
        const feeTable = document.querySelector('#state-filings-content table');
        const formationFees = {};
        if (feeTable) {
            const feeRows = Array.from(feeTable.querySelectorAll('tr'));
            const feeHeaderCells = feeRows[0] ? Array.from(feeRows[0].querySelectorAll('td')) : [];
            const feeHeaderLabels = feeHeaderCells.map(td => td.textContent.replace(/\s+/g, ' ').trim().toLowerCase());
            const stateFeeIdx = feeHeaderLabels.findIndex(l => l.includes('state fee'));
            const expeditedFeeIdx = feeHeaderLabels.findIndex(l => l.includes('expedit'));
            feeRows.forEach((row, i) => {
                if (i === 0) return;
                const cells = row.querySelectorAll('td');
                if (cells.length < 3) return;
                const entityType = cells[0].textContent.trim();
                if (!entityType) return;
                const sfIdx = stateFeeIdx >= 0 ? stateFeeIdx : cells.length - 2;
                const exIdx = expeditedFeeIdx >= 0 ? expeditedFeeIdx : cells.length - 1;
                formationFees[entityType] = {
                    stateFee: cells[sfIdx] ? cells[sfIdx].textContent.trim() : '',
                    expeditedFee: cells[exIdx] ? cells[exIdx].textContent.trim() : ''
                };
            });
        }

        // Extract formation filing times
        const timeTables = document.querySelectorAll('#state-filings-content table');
        const formationTimes = {};
        if (timeTables.length > 1) {
            const timeRows = Array.from(timeTables[1].querySelectorAll('tr'));
            timeRows.forEach((row, i) => {
                if (i === 0) return;
                const cells = row.querySelectorAll('td');
                if (cells.length >= 3) {
                    const entityType = cells[0].textContent.trim();
                    if (entityType) {
                        formationTimes[entityType] = {
                            normal: cells[1].textContent.trim(),
                            expedited: cells[2].textContent.trim()
                        };
                    }
                }
            });
        }

        // Extract company address requirements
        const companyAddress = {};
        // querySelectorAll('tr') below returns every <tr> in the address
        // table, including the rows inside a nested per-entity table — so
        // once a nested table is processed, its own rows must be tracked by
        // identity and skipped when the outer loop reaches them, or they get
        // re-parsed as bogus top-level entries (reading only the first two
        // of their 3 cells).
        const nestedRowsToSkip = new Set();
        if (timeTables.length > 2) {
            const addressTable = timeTables[2];
            addressTable.querySelectorAll('tr').forEach(row => {
                if (nestedRowsToSkip.has(row)) return;
                const cells = row.querySelectorAll('td');
                if (cells.length >= 2) {
                    const requirement = cells[0].textContent.trim();
                    const nestedTable = cells[1].querySelector('table');
                    if (nestedTable) {
                        nestedTable.querySelectorAll('tr').forEach(nestedRow => {
                            nestedRowsToSkip.add(nestedRow);
                            const nestedCells = nestedRow.querySelectorAll('td');
                            if (nestedCells.length >= 3) {
                                const llcText = nestedCells[0].textContent.replace(/\s+/g, ' ').trim();
                                const corpText = nestedCells[1].textContent.replace(/\s+/g, ' ').trim();
                                const npcText = nestedCells[2].textContent.replace(/\s+/g, ' ').trim();
                                const llcValue = nestedCells[0].querySelector('a')?.textContent.trim() || '';
                                const corpValue = nestedCells[1].querySelector('a')?.textContent.trim() || '';
                                const npcValue = nestedCells[2].querySelector('a')?.textContent.trim() || '';
                                companyAddress[requirement] = `${llcText} ${llcValue}: ${corpText} ${corpValue}: ${npcText} ${npcValue}`;
                            }
                        });
                    } else {
                        const value = cells[1].textContent.trim();
                        const excludedItems = ['Company Address', 'Entities authorized to use a copy of Company Address:', 'Order flows to enable the County validation'];
                        const isDuplicateEntry = (value.includes('LLC') && value.includes('CORPS') && !requirement.includes('launch')) ||
                            (value.includes('LLC') && value.includes('YES') && !requirement.includes('required') && !requirement.includes('launch')) ||
                            (value.includes('LLC YES') && value.includes('CORPS YES') && !requirement.includes('launch')) ||
                            (value.includes('LLC') && value.includes('CORPS') && value.includes('=')) ||
                            (value.includes('LLC') && value.includes('YES') && value.includes('='));
                        if (requirement && !excludedItems.includes(requirement) && !isDuplicateEntry) {
                            companyAddress[requirement] = value;
                        }
                    }
                }
            });
        }

        // Extract misc filing fees
        const miscFilingFees = {};
        const allTables = document.querySelectorAll('table');
        for (let table of allTables) {
            const headerRow = table.querySelector('tr');
            if (headerRow && headerRow.textContent.includes('Misc Filing Fees')) {
                table.querySelectorAll('tr').forEach((row, index) => {
                    if (index === 0) return;
                    const cells = row.querySelectorAll('td');
                    if (cells.length >= 5) {
                        const service = cells[0].textContent.trim();
                        if (service) {
                            miscFilingFees[service] = {
                                bizee: cells[1].textContent.trim(),
                                llc: cells[2].textContent.trim(),
                                corp: cells[3].textContent.trim(),
                                npc: cells[4].textContent.trim()
                            };
                        }
                    }
                });
                break;
            }
        }

        // Extract misc filing services
        const miscFilingServices = {};
        for (let table of allTables) {
            const headerRow = table.querySelector('tr');
            if (headerRow && headerRow.textContent.includes('Misc Filing Services')) {
                table.querySelectorAll('tr').forEach((row, index) => {
                    if (index === 0) return;
                    const cells = row.querySelectorAll('td');
                    if (cells.length >= 4) {
                        const service = cells[0].textContent.trim();
                        if (service) {
                            miscFilingServices[service] = {
                                llc: cells[1].textContent.trim(),
                                corp: cells[2].textContent.trim(),
                                npc: cells[3].textContent.trim()
                            };
                        }
                    }
                });
                break;
            }
        }

        // Extract ongoing filing requirements
        const ongoingFilingRequirements = {};
        const ongoingForm = document.querySelector('#frmEditOngoingRequirement');
        if (ongoingForm) {
            const ongoingTable = ongoingForm.querySelector('table');
            if (ongoingTable) {
                ongoingTable.querySelectorAll('tr').forEach(row => {
                    const cells = row.querySelectorAll('td');
                    if (cells.length >= 2) {
                        const entityType = cells[0].textContent.trim();
                        const contentDiv = cells[1].querySelector('.form-control-static .inc_requirement');
                        if (entityType && contentDiv) {
                            // One cell can hold several requirements (CA LLC:
                            // Statement of Information — Biennially — AND
                            // California Franchise Tax — Annually). Split it
                            // into sections at each heading; the old flat
                            // parse kept the LAST "Frequency:" in the cell, so
                            // CA LLC read "Annually" and the Franchise Tax and
                            // "Important" notes were lost.
                            const KNOWN = { 'frequency': 'frequency', 'due date': 'dueDate', 'state fee': 'stateFee', 'filing fee': 'filingFee' };
                            const textOf = (el) => {
                                const clone = el.cloneNode(true);
                                clone.querySelectorAll('br').forEach((br) => br.replaceWith('\n'));
                                return clone.textContent.replace(/[ \t]+/g, ' ').replace(/ *\n */g, '\n').trim();
                            };
                            const isHeading = (el) => {
                                if (/^H[1-6]$/.test(el.tagName)) return true;
                                // A paragraph that is entirely bold, with no "Label:".
                                const text = el.textContent.trim();
                                const bold = el.querySelector('strong, b');
                                return !!bold && bold.textContent.trim() === text && text && !text.includes(':');
                            };
                            const sections = [];
                            let current = null;
                            const ensure = () => current || (current = (sections.push({ title: '', fields: [], notes: [] }), sections[sections.length - 1]));
                            contentDiv.querySelectorAll('h1, h2, h3, h4, h5, h6, p, li').forEach((el) => {
                                if (el.closest('li') && el.tagName !== 'LI') return;
                                const text = textOf(el);
                                if (!text) return;
                                // A bold block that starts with a known label is a field,
                                // not a heading (TX Nonprofit: "Frequency" + "Both reports
                                // are due…" in one bold block).
                                const labelled = text.match(/^(Frequency|Due Date|Due|State Fee|Filing Fee|Important|Note)\s*:?\s*([\s\S]+)$/i);
                                if (isHeading(el) && labelled && !/^H[1-6]$/.test(el.tagName)) {
                                    ensure().fields.push({ label: labelled[1], value: labelled[2].trim() });
                                    return;
                                }
                                if (isHeading(el)) {
                                    current = { title: text, fields: [], notes: [] };
                                    sections.push(current);
                                    return;
                                }
                                const m = text.match(/^([A-Za-z][^:\n]{0,40}):\s*([\s\S]*)$/);
                                if (m) ensure().fields.push({ label: m[1].trim(), value: m[2].trim() });
                                else ensure().notes.push(text);
                            });
                            // Markup we don't recognise (no p/li/headings): fall back
                            // to reading the cell's lines flat, as before.
                            if (!sections.length) {
                                const lines = textOf(contentDiv).split('\n').map((l) => l.trim()).filter(Boolean);
                                const fallback = { title: contentDiv.querySelector('h3')?.textContent.trim() || '', fields: [], notes: [] };
                                lines.forEach((line) => {
                                    const m = line.match(/^([A-Za-z][^:]{0,40}):\s*(.*)$/);
                                    if (m) fallback.fields.push({ label: m[1].trim(), value: m[2].trim() });
                                    else if (line !== fallback.title) fallback.notes.push(line);
                                });
                                sections.push(fallback);
                            }
                            const first = sections[0];
                            const requirementInfo = { title: first.title, frequency: '', dueDate: '', stateFee: '', filingFee: '', sections };
                            // Each top-level field from the first requirement that has
                            // it (AK: "Initial Report" has no Frequency; the Annual
                            // Report after it does).
                            sections.forEach((sec) => sec.fields.forEach((f) => {
                                const key = KNOWN[f.label.toLowerCase()];
                                if (key && !requirementInfo[key]) requirementInfo[key] = f.value;
                            }));
                            ongoingFilingRequirements[entityType] = requirementInfo;
                        }
                    }
                });
            }
        }

        // Extract Members / Directors / Officers
        const membersDirectorsOfficers = { Members: {}, Directors: {}, Officers: {} };
        const allH3s = document.querySelectorAll('h3');
        let mdoHeading = null;
        for (const h of allH3s) {
            if (h.textContent.trim().includes('Members / Directors / Officers')) {
                mdoHeading = h;
                break;
            }
        }
        if (mdoHeading) {
            const headingRow = mdoHeading.closest('tr');
            const mdoTable = headingRow ? headingRow.closest('table') : null;
            if (mdoTable) {
                const allRows = Array.from(mdoTable.querySelectorAll('tr'));
                const startIdx = allRows.indexOf(headingRow);
                let currentCategory = null;
                for (let i = startIdx + 1; i < allRows.length; i++) {
                    const row = allRows[i];
                    if (row.querySelector('h3')) break;
                    const cells = Array.from(row.querySelectorAll('td')).map(c => c.textContent.trim());
                    if (cells.length === 1 && (cells[0] === 'Members' || cells[0] === 'Directors' || cells[0] === 'Officers')) {
                        currentCategory = cells[0];
                    } else if (cells.length === 2 && cells[0] && currentCategory) {
                        membersDirectorsOfficers[currentCategory][cells[0]] = cells[1];
                    }
                }
            }
        }

        return {
            formationFees,
            formationTimes,
            companyAddress,
            miscFilingFees,
            miscFilingServices,
            ongoingFilingRequirements,
            membersDirectorsOfficers
        };
    });
}

async function scrapeAllStates(page) {
    const allData = {};
    const failed = [];

    for (let i = 0; i < STATES.length; i++) {
        const state = STATES[i];
        const progress = `[${i + 1}/${STATES.length}]`;
        console.log(`${progress} Scraping ${state}...`);

        try {
            await page.goto(`${BASE_URL}${state}`, { waitUntil: 'domcontentloaded', timeout: 45000 });

            // Check if we got redirected to login
            if (page.url().includes('/login')) {
                console.log(`${progress} Session expired — attempting re-login...`);
                const loggedIn = await login(page, false);
                if (!loggedIn) {
                    console.log('Re-login failed. Saving partial data.');
                    break;
                }
                await saveCookies(page);
                await page.goto(`${BASE_URL}${state}`, { waitUntil: 'domcontentloaded', timeout: 45000 });
            }

            // Wait for the dynamic content tables to render
            await page.waitForSelector('#state-filings-content table', { timeout: 20000 }).catch(() => {});

            // Check page has content
            const bodyLength = await page.evaluate(() => document.body.textContent.length);
            if (bodyLength < 1000) {
                console.log(`${progress} ${state}: Insufficient content (${bodyLength} chars), skipping`);
                failed.push(state);
                continue;
            }

            const data = await extractStateData(page);
            const sectionCount = Object.values(data).filter(v => Object.keys(v).length > 0).length;
            console.log(`${progress} ${state}: OK (${sectionCount} sections with data)`);
            allData[state] = data;

        } catch (err) {
            console.log(`${progress} ${state}: ERROR — ${err.message}`);
            failed.push(state);
        }
    }

    return { allData, failed };
}

async function main() {
    const isLoginMode = process.argv.includes('--login');
    // HEADLESS=1 forces headless even in login mode (useful for servers/CI with no display)
    const isHeadless = process.env.HEADLESS === '1' || (!isLoginMode && !process.argv.includes('--headed'));

    console.log(`DB+ Data Scraper — ${isLoginMode ? 'Login Mode' : 'Scrape Mode'} (${isHeadless ? 'headless' : 'headed'})`);

    const browser = await puppeteer.launch({
        headless: isHeadless,
        args: ['--no-sandbox', '--disable-setuid-sandbox'],
        defaultViewport: { width: 1280, height: 800 }
    });

    const page = await browser.newPage();
    page.setDefaultTimeout(30000);

    try {
        // Try loading saved cookies
        const hasCookies = await loadCookies(page);

        if (hasCookies) {
            // Test if cookies are still valid
            console.log('Testing saved session...');
            await page.goto(`${BASE_URL}CA`, { waitUntil: 'domcontentloaded', timeout: 45000 });

            if (page.url().includes('/login')) {
                console.log('Saved cookies expired — need to login');
                const loggedIn = await login(page, isLoginMode);
                if (!loggedIn) {
                    console.log('Login failed. Exiting.');
                    process.exit(EXIT_LOGIN_NEEDED);
                }
            } else {
                console.log('Saved session is valid');
            }
        } else {
            // No cookies — must login
            const loggedIn = await login(page, isLoginMode);
            if (!loggedIn) {
                console.log('Login failed. Exiting.');
                process.exit(EXIT_LOGIN_NEEDED);
            }
        }

        // Save cookies after successful auth
        await saveCookies(page);

        if (isLoginMode) {
            console.log('\nLogin successful! Cookies saved.');
            console.log('You can now run: npm run scrape');
            await browser.close();
            return;
        }

        // Scrape all states
        const startTime = Date.now();
        const { allData, failed } = await scrapeAllStates(page);
        const elapsed = ((Date.now() - startTime) / 1000 / 60).toFixed(1);

        // Check for changes against existing data
        let existing = null;
        let dataChanged = true;
        if (fs.existsSync(OUTPUT_FILE)) {
            try {
                existing = JSON.parse(fs.readFileSync(OUTPUT_FILE, 'utf-8'));
                dataChanged = JSON.stringify(existing.states) !== JSON.stringify(allData);
            } catch (e) {
                dataChanged = true;
            }
        }

        console.log(`\nDone in ${elapsed} minutes`);
        console.log(`States scraped: ${Object.keys(allData).length}/${STATES.length}`);
        if (failed.length > 0) {
            console.log(`Failed: ${failed.join(', ')}`);
        }

        // lastUpdated = when the data last CHANGED; lastChecked = when the
        // scrape last completed. Agent+'s Resource Guide warns from
        // lastChecked, so a quiet week doesn't look like a broken scraper
        // (and a broken scraper can't hide behind "no changes").
        const now = new Date().toISOString();
        const output = {
            lastUpdated: dataChanged ? now : existing.lastUpdated,
            lastChecked: now,
            stateCount: Object.keys(allData).length,
            states: allData
        };
        fs.writeFileSync(OUTPUT_FILE, JSON.stringify(output, null, 2));
        console.log(`Output: ${OUTPUT_FILE}`);

        if (dataChanged) {
            // Sync to Obsidian if available
            if (fs.existsSync(OBSIDIAN_DIR)) {
                console.log('Data changed — syncing to Obsidian...');
                syncToObsidian();
            }
        } else {
            console.log('No data changes — recorded lastChecked only, skipping Obsidian sync');
        }

    } catch (err) {
        console.error('Fatal error:', err);
        process.exit(1);
    } finally {
        await browser.close();
    }
}

main();
