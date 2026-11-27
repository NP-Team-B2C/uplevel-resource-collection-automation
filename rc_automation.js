// Uplevel resource collection automation.
//
// Creates resource collections on Uplevel and adds child resources (MCQs,
// videos, classes, ...) to each one, from a CSV with one row per resource.
// See README.md for the CSV format and how to run it.
//
//   node rc_automation.js                 uses rc_input.csv
//   node rc_automation.js my_file.csv     uses another CSV
//   node rc_automation.js --check         checks everything, creates nothing
//   node rc_automation.js --limit 1       only does the next 1 collection
//
// Progress is saved in <csv name>_status.csv. Running again skips finished
// collections and reuses a collection that was created but not finished.

const { chromium } = require('playwright');
const fs = require('fs');
const path = require('path');
const csv = require('csv-parser');

const BASE_URL = 'https://uplevel.interviewkickstart.com';
const CDP_URL = 'http://127.0.0.1:9222';

// Names people can write in resource_type -> Uplevel's internal type.
const RESOURCE_TYPES = {
    'class': 'class',
    'test': 'test',
    'resource collection': 'resourcecollection',
    'resourcecollection': 'resourcecollection',
    'mcq': 'mcq',
    'feedback': 'feedbacktemplate',
    'feedbacktemplate': 'feedbacktemplate',
    'instruction': 'instruction',
    'video': 'video',
    'coding problem': 'codingproblem',
    'codingproblem': 'codingproblem',
    'free form question': 'freeform',
    'freeform': 'freeform',
    'lab': 'nuveprolab',
    'nuveprolab': 'nuveprolab',
    'mock interview': 'interview',
    'interview': 'interview',
};
const TYPE_NAMES = 'Class, Test, Resource Collection, MCQ, Feedback, Instruction, Video, Coding Problem, Free Form Question, Lab, Mock Interview';

const REQUIRED_COLUMNS = ['collection_name', 'effort', 'resource_type', 'resource_name'];
const COLLECTION_FIELDS = ['description', 'timed_test', 'max_attempts', 'effort', 'topic', 'optional_or_alternate'];

const STATUS_HEADER = 'time,collection_name,collection_url,resources_in_collection,status,note';

// Check on a timer rather than on screen repaints, which pause when
// the Chrome window is minimized or hidden behind other windows.
const POLL = { polling: 200, timeout: 30000 };


// ============================================
// SMALL HELPERS
// ============================================

const norm = (s) => (s || '').replace(/\s+/g, ' ').trim();

function parseArgs(argv) {
    const args = { file: 'rc_input.csv', check: false, limit: Infinity };
    for (let i = 0; i < argv.length; i++) {
        const a = argv[i];
        if (a === '--check') {
            args.check = true;
        } else if (a === '--limit') {
            args.limit = parseInt(argv[++i], 10);
            if (!(args.limit >= 1)) throw new Error('--limit needs a number of collections, e.g. --limit 1');
        } else if (a.startsWith('--')) {
            throw new Error(`Unknown option ${a}`);
        } else {
            args.file = a;
        }
    }
    return args;
}

function readCsv(file) {
    return new Promise((resolve, reject) => {
        const rows = [];
        let headers = [];
        fs.createReadStream(file)
            .pipe(csv({
                // Excel's "CSV UTF-8" adds an invisible marker before the first header.
                mapHeaders: ({ header }) => header.replace(/^﻿/, '').trim().toLowerCase(),
            }))
            .on('headers', (h) => { headers = h; })
            .on('data', (row) => rows.push(row))
            .on('end', () => resolve({ rows, headers }))
            .on('error', reject);
    });
}

// "00:30", "0:30", "1:15" or plain minutes like "30" -> "hh:mm"
function parseEffort(value) {
    const v = (value || '').trim();
    let h;
    let m;
    const match = v.match(/^(\d{1,3}):(\d{1,2})$/);
    if (match) {
        h = Number(match[1]);
        m = Number(match[2]);
    } else if (/^\d+$/.test(v)) {
        h = Math.floor(Number(v) / 60);
        m = Number(v) % 60;
    } else {
        return null;
    }
    if (m > 59 || (h === 0 && m === 0)) return null;
    return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`;
}

function parseYesNo(value, fallback) {
    const v = (value || '').trim().toLowerCase();
    if (v === '') return fallback;
    if (['yes', 'y', 'true'].includes(v)) return true;
    if (['no', 'n', 'false'].includes(v)) return false;
    return null;
}

function csvCell(v) {
    return `"${String(v ?? '').replace(/"/g, '""')}"`;
}

function appendStatus(file, rec) {
    if (!fs.existsSync(file)) fs.writeFileSync(file, STATUS_HEADER + '\n');
    const cells = [new Date().toISOString(), rec.name, rec.url, rec.count, rec.status, rec.note];
    fs.appendFileSync(file, cells.map(csvCell).join(',') + '\n');
}

async function loadStatus(file) {
    const map = new Map();
    if (!fs.existsSync(file)) return map;
    const { rows } = await readCsv(file);
    for (const r of rows) {
        const name = norm(r.collection_name);
        const prev = map.get(name) || {};
        map.set(name, {
            status: r.status || prev.status,
            url: r.collection_url || prev.url || '',
        });
    }
    return map;
}


// ============================================
// READ THE CSV INTO COLLECTIONS
// ============================================

function parseCollections(rows, headers) {
    const problems = [];
    const missing = REQUIRED_COLUMNS.filter((c) => !headers.includes(c));
    if (missing.length) {
        problems.push(`The CSV is missing these columns: ${missing.join(', ')}`);
        return { collections: [], problems };
    }

    const collections = [];
    const byName = new Map();

    rows.forEach((row, i) => {
        const line = i + 2; // line 1 is the header
        const name = norm(row.collection_name);
        const resourceName = norm(row.resource_name);
        const typeText = norm(row.resource_type);

        if (!name && !resourceName) return; // blank line

        if (!name) {
            problems.push(`Line ${line}: collection_name is empty`);
            return;
        }

        let c = byName.get(name);
        if (!c) {
            c = { name, fields: {}, resources: [] };
            byName.set(name, c);
            collections.push(c);
        }

        // Collection details: the first filled-in value for each field is used.
        for (const f of COLLECTION_FIELDS) {
            const v = (row[f] ?? '').trim();
            if (v !== '' && c.fields[f] === undefined) c.fields[f] = v;
        }

        if (!resourceName) return; // a row with only collection details

        const type = RESOURCE_TYPES[typeText.toLowerCase()];
        if (!type) {
            problems.push(`Line ${line}: resource_type "${typeText}" is not one of: ${TYPE_NAMES}`);
            return;
        }
        if (c.resources.some((r) => r.type === type && r.name === resourceName)) {
            problems.push(`Line ${line}: "${resourceName}" is listed twice in "${name}"`);
            return;
        }
        c.resources.push({ name: resourceName, type, typeText, line });
    });

    for (const c of collections) {
        const f = c.fields;
        const s = {};

        s.description = f.description || '';

        s.timedTest = parseYesNo(f.timed_test, false);
        if (s.timedTest === null) problems.push(`"${c.name}": timed_test must be Yes or No (got "${f.timed_test}")`);

        s.maxAttempts = (f.max_attempts || '').trim();
        if (s.maxAttempts && !/^\d+$/.test(s.maxAttempts)) {
            problems.push(`"${c.name}": max_attempts must be a whole number or empty (got "${f.max_attempts}")`);
        }

        if (!f.effort) {
            problems.push(`"${c.name}": effort is empty. Use hours:minutes, e.g. 00:30`);
        } else {
            s.effort = parseEffort(f.effort);
            if (!s.effort) problems.push(`"${c.name}": effort "${f.effort}" must be hours:minutes, e.g. 00:30`);
        }

        s.topic = norm(f.topic);
        s.genre = norm(f.optional_or_alternate) || 'No';

        c.settings = s;
    }

    return { collections, problems };
}


// ============================================
// CHECK EVERYTHING AGAINST UPLEVEL (READ-ONLY)
// ============================================

async function ensureSignedIn(page) {
    if (/sign-in|\/auth\//i.test(page.url())) {
        throw new Error('Not signed in to Uplevel in the debug Chrome window. Sign in there, then run this again.');
    }
}

async function searchResources(page, name, type) {
    const result = await page.evaluate(async ({ name, type }) => {
        try {
            const res = await fetch(
                `/get_resources_for_resource_type/?search_term=${encodeURIComponent(name)}&resource_type=${encodeURIComponent(type)}`
            );
            if (!res.ok) return { error: `HTTP ${res.status}` };
            const data = await res.json();
            return {
                items: (data.all_resources || []).map((x) => ({
                    id: x.id,
                    name: x.name,
                    type: x.type,
                    display_type: x.display_type,
                    icon: x.icon,
                })),
            };
        } catch (e) {
            return { error: String(e.message || e) };
        }
    }, { name, type });

    if (result.error) {
        throw new Error(`Searching Uplevel for "${name}" failed (${result.error}). Are you still signed in?`);
    }
    return result.items;
}

function exactMatches(items, name) {
    let found = items.filter((x) => norm(x.name) === name);
    if (found.length === 0) found = items.filter((x) => norm(x.name).toLowerCase() === name.toLowerCase());
    return found;
}

async function checkAgainstUplevel(page, collections, statusMap) {
    const problems = [];

    await page.goto(`${BASE_URL}/create_resource_collection/`, { waitUntil: 'domcontentloaded' });
    await ensureSignedIn(page);

    const options = await page.evaluate(() => ({
        topics: [...document.querySelectorAll('#id_resource_collection_topic option')]
            .map((o) => ({ value: o.value, label: o.textContent.trim() }))
            .filter((o) => o.value),
        genres: [...document.querySelectorAll('#id_resource_collection_genre option')]
            .map((o) => ({ value: o.value, label: o.textContent.trim() }))
            .filter((o) => o.value),
    }));

    if (options.genres.length === 0) {
        throw new Error('Could not read the Create Resource Collection form. Has the Uplevel page changed?');
    }

    const cache = new Map();

    for (const c of collections) {
        const s = c.settings;

        // Topic (optional)
        if (s.topic) {
            const t = options.topics.find((o) => norm(o.label).toLowerCase() === s.topic.toLowerCase());
            if (t) s.topicValue = t.value;
            else problems.push(`"${c.name}": topic "${s.topic}" was not found on Uplevel`);
        }

        // Optional / alternate
        const g = options.genres.find((o) =>
            norm(o.label).toLowerCase() === s.genre.toLowerCase() || o.value.toLowerCase() === s.genre.toLowerCase()
        );
        if (g) s.genreValue = g.value;
        else problems.push(`"${c.name}": optional_or_alternate "${s.genre}" must be one of: ${options.genres.map((o) => o.label).join(' / ')}`);

        // A collection with this name already on Uplevel (and not one this tool made)?
        const prev = statusMap.get(c.name);
        if (!prev || !prev.url) {
            const existing = exactMatches(await searchResources(page, c.name, 'resourcecollection'), c.name);
            if (existing.length) {
                problems.push(
                    `"${c.name}": a collection with this name already exists on Uplevel ` +
                    `(${BASE_URL}/update_resource_collection/${existing[0].id}/). ` +
                    'Remove it from the CSV if it is already done, or use a different name.'
                );
            }
        }

        // Each resource must match exactly one item on Uplevel
        for (const r of c.resources) {
            const key = `${r.type}|${r.name}`;
            if (!cache.has(key)) cache.set(key, exactMatches(await searchResources(page, r.name, r.type), r.name));
            const found = cache.get(key);

            if (found.length === 0) {
                problems.push(`Line ${r.line}: ${r.typeText} "${r.name}" was not found on Uplevel`);
            } else if (found.length > 1) {
                problems.push(
                    `Line ${r.line}: ${found.length} ${r.typeText} resources are named "${r.name}" on Uplevel ` +
                    `(ids ${found.map((x) => x.id).join(', ')}). Rename the extra one so the name is unique.`
                );
            } else {
                r.resource = found[0];
            }
        }
    }

    return problems;
}


// ============================================
// CREATE ONE COLLECTION
// ============================================

async function createCollection(page, c) {
    const s = c.settings;

    await page.goto(`${BASE_URL}/create_resource_collection/`, { waitUntil: 'domcontentloaded' });
    await ensureSignedIn(page);
    await page.waitForFunction(() =>
        typeof quillInlineDescription !== 'undefined' && typeof $ === 'function'
    , null, POLL);

    await page.locator('#id_resource_collection_name').fill(c.name);

    if (s.description) {
        await page.evaluate((d) => quillInlineDescription.setText(d), s.description);
    }

    await page.evaluate((on) => {
        const cb = document.querySelector('#id_timed_test');
        if (cb.checked !== on) {
            cb.checked = on;
            cb.dispatchEvent(new Event('change', { bubbles: true }));
        }
    }, s.timedTest);

    await page.locator('#id_resource_collection_attempts').fill(s.maxAttempts);

    await page.evaluate((v) => { $('#id_effort_value').val(v); }, s.effort);

    if (s.topicValue) {
        await page.evaluate((v) => { $('#id_resource_collection_topic').val(v).trigger('change'); }, s.topicValue);
    }

    await page.evaluate((v) => { $('#id_resource_collection_genre').val(v).trigger('change'); }, s.genreValue);

    // Make sure the form holds what we meant before saving
    const form = await page.evaluate(() => ({
        name: $('#id_resource_collection_name').val(),
        effort: $('#id_effort_value').val(),
        topic: $('#id_resource_collection_topic').val(),
        genre: $('#id_resource_collection_genre').val(),
    }));
    if (form.name !== c.name) throw new Error(`The name field shows "${form.name}" instead of "${c.name}"`);
    if (form.effort !== s.effort) throw new Error(`The effort field shows "${form.effort}" instead of "${s.effort}"`);
    if (s.topicValue && form.topic !== s.topicValue) throw new Error(`The topic "${s.topic}" could not be selected`);
    if (form.genre !== s.genreValue) throw new Error(`"${s.genre}" could not be selected for optional/alternate`);

    console.log('Details filled in, saving the collection...');

    await page.locator('#id_btn_resource_collection_save').click();

    try {
        await page.waitForURL(/\/update_resource_collection\/\d+/, { timeout: 30000 });
    } catch (e) {
        const errors = await page.evaluate(() =>
            [...document.querySelectorAll('[id$="_errors"] li, .parsley-errors-list li')]
                .map((el) => el.textContent.trim())
                .filter(Boolean)
                .join('; ')
        );
        throw new Error(`Uplevel did not save the collection${errors ? ': ' + errors : ' (no error message shown)'}`);
    }

    return page.url();
}


// ============================================
// ADD RESOURCES TO ONE COLLECTION
// ============================================

async function addResources(page, c, url) {
    if (!page.url().startsWith(url)) {
        await page.goto(url, { waitUntil: 'domcontentloaded' });
        await ensureSignedIn(page);
    }

    // Wait for the page's own resource editor to be ready
    await page.waitForFunction(() =>
        typeof added_resources !== 'undefined' &&
        typeof refreshUpdatedResources === 'function' &&
        typeof $ === 'function' &&
        $('#id_ddl_resource_types').hasClass('select2-hidden-accessible')
    , null, POLL);

    // Skip anything already in the collection (e.g. from an earlier run)
    const existing = await page.evaluate(() => added_resources.map((r) => `${r.type}_${r.resource_id}`));
    const todo = c.resources.filter((r) => !existing.includes(`${r.type}_${r.resource.id}`));

    if (todo.length < c.resources.length) {
        console.log(`${c.resources.length - todo.length} resource(s) already in this collection, skipping them`);
    }
    if (todo.length === 0) return { added: 0, total: existing.length };

    // Open the "Add resources" popup and let it finish opening
    await page.evaluate(() => { $('#id_modal_resources').modal('show'); });
    await page.waitForFunction(() => {
        const el = document.querySelector('#id_modal_resources');
        return el.classList.contains('show') && getComputedStyle(el).display !== 'none';
    }, null, POLL);
    await page.waitForTimeout(700);

    let currentType = null;

    for (const r of todo) {
        // "Filter by type"
        if (r.type !== currentType) {
            const ok = await page.evaluate((t) => {
                const sel = $('#id_ddl_resource_types');
                if (!sel.find(`option[value="${t}"]`).length) return false;
                sel.val(t).trigger('change');
                return true;
            }, r.type);
            if (!ok) throw new Error(`Resource type "${r.typeText}" is not offered in the Add resources popup`);
            currentType = r.type;
            await page.waitForTimeout(300);
        }

        // Pick the resource, the same way choosing it from the search list does
        await page.evaluate(() => { $('#id_error_update_resources').html('').addClass('d-none'); });
        await page.evaluate((data) => {
            const evt = $.Event('select2:selecting', { params: { args: { data } } });
            $('#id_ddl_resources_search').trigger(evt);
        }, r.resource);

        const outcome = await page.waitForFunction(({ id, type }) => {
            if (added_resources.some((x) => x.resource_id == id && x.type == type)) return 'added';
            const err = document.querySelector('#id_error_update_resources');
            if (err && !err.classList.contains('d-none') && err.textContent.trim()) return 'error:' + err.textContent.trim();
            return false;
        }, { id: r.resource.id, type: r.type }, POLL);

        const result = await outcome.jsonValue();
        if (result !== 'added') throw new Error(`Uplevel would not add "${r.name}": ${result.slice(6)}`);

        console.log(`Added: ${r.name}`);
    }

    // Save the popup and check what Uplevel saved
    console.log('Saving the resources...');
    const [response] = await Promise.all([
        page.waitForResponse(
            (res) => res.url().includes('/update_resources_for_resource_collection/') && res.request().method() === 'POST',
            { timeout: 60000 }
        ),
        page.locator('#id_btn_update_resources').click(),
    ]);

    let data;
    try {
        data = await response.json();
    } catch (e) {
        throw new Error(`Saving the resources failed (HTTP ${response.status()})`);
    }

    const saved = data.responses || [];
    const missing = c.resources.filter((r) => !saved.some((x) => x.resource_id == r.resource.id && x.type == r.type));
    if (missing.length) {
        throw new Error(`After saving, ${missing.length} resource(s) are not in the collection: ${missing.map((m) => m.name).join('; ')}`);
    }

    // Let the popup close before moving on (not critical)
    await page.locator('#id_modal_resources').waitFor({ state: 'hidden', timeout: 10000 }).catch(() => {});

    return { added: todo.length, total: saved.length };
}


// ============================================
// MAIN
// ============================================

(async () => {
    let exitCode = 0;

    try {
        const args = parseArgs(process.argv.slice(2));
        const inputPath = path.resolve(args.file);
        if (!fs.existsSync(inputPath)) throw new Error(`Cannot find ${inputPath}`);
        const statusPath = inputPath.replace(/\.csv$/i, '') + '_status.csv';

        // Read and check the CSV
        const { rows, headers } = await readCsv(inputPath);
        const { collections, problems } = parseCollections(rows, headers);
        if (problems.length) {
            console.log('\nPlease fix these problems in the CSV first. Nothing was created.\n');
            problems.forEach((p) => console.log(' - ' + p));
            process.exit(1);
        }

        const statusMap = await loadStatus(statusPath);
        const done = collections.filter((c) => (statusMap.get(c.name) || {}).status === 'Completed');
        const pending = collections.filter((c) => (statusMap.get(c.name) || {}).status !== 'Completed');
        const toRun = pending.slice(0, args.limit);

        console.log(`\nCollections in ${path.basename(inputPath)}: ${collections.length}`);
        if (done.length) console.log(`Already completed in earlier runs (skipped): ${done.length}`);
        console.log(`To do this run: ${toRun.length}${pending.length > toRun.length ? ` (of ${pending.length} remaining)` : ''}`);

        if (toRun.length === 0) {
            console.log('\nNothing to do. All collections are completed.');
            console.log(`(To start over, delete ${path.basename(statusPath)}.)\n`);
            process.exit(0);
        }

        // Connect to the debug Chrome window
        let browser;
        try {
            browser = await chromium.connectOverCDP(CDP_URL);
        } catch (e) {
            throw new Error('Could not connect to Chrome. Open the debug Chrome window first (see README.md).');
        }
        const page = await browser.contexts()[0].newPage();

        // Check everything on Uplevel before creating anything
        console.log('\nChecking topics and resource names on Uplevel...');
        const uplevelProblems = await checkAgainstUplevel(page, toRun, statusMap);
        if (uplevelProblems.length) {
            console.log('\nPlease fix these problems first. Nothing was created.\n');
            uplevelProblems.forEach((p) => console.log(' - ' + p));
            await page.close();
            process.exit(1);
        }

        console.log('\nPlan:');
        toRun.forEach((c, i) => {
            const prev = statusMap.get(c.name);
            const how = prev && prev.url ? 'finish the collection created earlier' : 'create';
            console.log(` ${i + 1}. ${c.name} - ${how}, ${c.resources.length} resource(s)`);
        });

        if (args.check) {
            console.log('\nCheck passed: every topic and resource was found. Nothing was created.\n');
            await page.close();
            process.exit(0);
        }

        // Do the work
        let completed = 0;

        for (let i = 0; i < toRun.length; i++) {
            const c = toRun[i];
            const prev = statusMap.get(c.name);
            let url = (prev && prev.url) || '';

            console.log('\n========================================');
            console.log(`Collection ${i + 1}/${toRun.length}: ${c.name}`);
            console.log('========================================');

            try {
                if (url) {
                    console.log(`Using the collection created in an earlier run: ${url}`);
                } else {
                    url = await createCollection(page, c);
                    appendStatus(statusPath, { name: c.name, url, count: 0, status: 'Created', note: 'Collection created, adding resources next' });
                    console.log(`Collection created: ${url}`);
                }

                const r = await addResources(page, c, url);
                appendStatus(statusPath, {
                    name: c.name,
                    url,
                    count: r.total,
                    status: 'Completed',
                    note: r.added ? `Added ${r.added} resource(s)` : 'All resources were already there',
                });
                completed++;
                console.log(`Completed: ${r.total} resource(s) in the collection`);
            } catch (e) {
                const message = String(e.message || e).split('\n')[0];
                appendStatus(statusPath, { name: c.name, url, count: '', status: 'Failed', note: message });
                console.error(`\nFAILED: ${c.name}`);
                console.error(message);
                if (url) console.error(`The collection exists at ${url}; running again will finish it rather than create a new one.`);
                exitCode = 1;
                break;
            }
        }

        console.log('\n========================================');
        console.log('FINAL SUMMARY');
        console.log('========================================');
        console.log(`Completed this run : ${completed}`);
        console.log(`Still to do        : ${pending.length - completed}`);
        console.log(`Progress is saved in ${path.basename(statusPath)}`);
        if (exitCode) console.log('Fix the problem above, then run the same command again to continue.');
        console.log('========================================\n');
    } catch (e) {
        console.error('\n' + String(e.message || e) + '\n');
        exitCode = 1;
    }

    // End the script (leaves Chrome open)
    process.exit(exitCode);
})();
