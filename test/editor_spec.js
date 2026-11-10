'use strict';

const assert = require('node:assert/strict');
const { loadEditor } = require('./helpers/editor');

// Topic colour from the shared palette: Directory Operations (Warm Amber).
const COLOR = '#E6B86A';

// Main-dialog fields in order, including the optional operation-result targets.
const BASELINE_FIELDS = {
    'directory-action': [
        'name',
        'dynamic',
        'action',
        'source',
        'sourceType',
        'recursive',
        'property',
        'propertyType',
    ],
    'directory-transfer': [
        'name',
        'dynamic',
        'action',
        'source',
        'sourceType',
        'destination',
        'destinationType',
        'recursive',
        'target',
        'targetType',
    ],
    'directory-watch': [
        'name',
        'source',
        'sourceType',
        'watchAdd',
        'watchChange',
        'watchDelete',
        'filterFiles',
        'filterDirs',
        'ignoredFiles',
        'ignoredFilesType',
        'depth',
        'awaitWriteFinish',
        'stabilityThreshold',
        'ignoreInitial',
        'target',
        'targetType',
    ],
};

// Editor-only options added by the security fixes, in their Advanced order, with their saved
// defaults (the runtime applies the same defaults to flows saved without them), a non-default
// value for each, and what the help's Advanced section must mention.
const SAFETY_OPTIONS = {
    'directory-action': {
        defaults: { baseDir: '', maxEntries: 100000, allowUnc: false },
        changed: { baseDir: '/data', maxEntries: 5, allowUnc: true },
        limit: 'maxEntries',
        help: [/Base directory/, /Max entries/, /Allow Windows network paths/, /not sandboxed/],
    },
    'directory-transfer': {
        defaults: { baseDir: '', maxEntries: 100000, allowUnc: false },
        changed: { baseDir: '/data', maxEntries: 0, allowUnc: true },
        limit: 'maxEntries',
        help: [/Base directory/, /Max entries/, /Allow Windows network paths/, /not sandboxed/],
    },
    'directory-watch': {
        defaults: { followSymlinks: false, usePolling: true, pollInterval: 100 },
        changed: { followSymlinks: true, usePolling: false, pollInterval: 2000 },
        limit: 'pollInterval',
        help: [/Follow symlinks/, /Use polling/, /Poll interval/, /Warning/],
    },
};

// The dialog's template, split into the main dialog and the collapsed Advanced container.
function dialogParts(html, type) {
    const template = html.match(
        new RegExp(`<script type="text/html" data-template-name="${type}">([\\s\\S]*?)</script>`),
    )[1];
    const toggle = template.indexOf('<a href="#" id="node-advanced-toggle">');
    const start = template.indexOf('<div id="node-advanced" style="display: none">');
    assert.ok(toggle > 0 && start > toggle, 'Advanced toggle followed by its container');
    const tags = /<div\b|<\/div>/g;
    tags.lastIndex = start;
    let depth = 0;
    let match;
    while ((match = tags.exec(template))) {
        depth += match[0] === '</div>' ? -1 : 1;
        if (depth === 0) break;
    }
    return {
        main: template.slice(0, toggle),
        advanced: template.slice(start, tags.lastIndex),
        after: template.slice(tags.lastIndex),
    };
}

const fieldIds = (markup) => [...markup.matchAll(/id="node-input-([\w-]+)"/g)].map((m) => m[1]);

describe('directory editors', function () {
    for (const type of Object.keys(BASELINE_FIELDS)) {
        describe(`${type}.html`, function () {
            const { html, definitions, prepare } = loadEditor(`${type}.html`);
            const definition = definitions.get(type);

            it(`registers ${type} with the Directory Operations colour`, function () {
                assert.ok(definition, `${type} is registered`);
                assert.equal(definition.color, COLOR);
                assert.equal(definition.category, 'storage');
            });

            it('follows the shared editor structure: blocks, editor.css, wrapper, fieldset, help', function () {
                const script = html.indexOf('<script type="text/javascript">');
                const css = html.indexOf('<link');
                const template = html.indexOf('<script type="text/html"');
                const help = html.indexOf('<script type="text/markdown"');
                assert.ok(script >= 0 && script < css && css < template && template < help);
                assert.match(
                    html,
                    /href="resources\/@faigle\/node-red-runtime-utils\/editor\.css"/,
                );
                assert.match(html, /class="faigle-node-editor"/);
                assert.match(html, /<fieldset[^>]*class="[^"]*\bnode-red-fieldset\b[^"]*"/);
                assert.match(
                    html,
                    /<!-- @formatter:off -->\s*<!-- prettier-ignore -->\s*<script type="text\/markdown"/,
                );
            });

            it('keeps operation/output controls in the main dialog and adds no warning rows', function () {
                const { main, after } = dialogParts(html, type);
                assert.deepEqual(fieldIds(main), BASELINE_FIELDS[type]);
                assert.deepEqual(fieldIds(after), [], 'Advanced is the last part of the dialog');
                assert.doesNotMatch(html, /form-tips|Warning:<\/b>/);
            });

            it('puts every option added by the security fixes into the collapsed Advanced section', function () {
                const { defaults } = SAFETY_OPTIONS[type];
                assert.deepEqual(fieldIds(dialogParts(html, type).advanced), Object.keys(defaults));
                for (const [key, value] of Object.entries(defaults)) {
                    assert.equal(definition.defaults[key].value, value, key);
                }
            });

            it('opens Advanced by itself only when a value differs from its default', function () {
                const { defaults, changed } = SAFETY_OPTIONS[type];
                assert.deepEqual(prepare(type).toggles, [false]);
                // Numbers saved as strings by the editor still count as the default.
                const saved = Object.fromEntries(
                    Object.entries(defaults).map(([key, value]) => [key, String(value)]),
                );
                assert.deepEqual(prepare(type, saved).toggles, [false]);
                for (const [key, value] of Object.entries(changed)) {
                    assert.deepEqual(prepare(type, { [key]: value }).toggles, [true], key);
                }
            });

            it('documents the Advanced options in one help section at the end', function () {
                const markdown = html.slice(html.indexOf('<script type="text/markdown"'));
                const sections = [...markdown.matchAll(/^### (.+)$/gm)].map((m) => m[1]);
                assert.equal(sections.at(-1), 'Advanced');
                assert.equal(sections.filter((name) => name === 'Advanced').length, 1);
                const advancedHelp = markdown.slice(markdown.indexOf('### Advanced'));
                for (const pattern of SAFETY_OPTIONS[type].help)
                    assert.match(advancedHelp, pattern);
            });

            it('accepts only whole, non-negative numbers for its limit', function () {
                const { limit } = SAFETY_OPTIONS[type];
                const validate = definition.defaults[limit].validate;
                const minimum = limit === 'pollInterval' ? 1 : 0;
                for (const value of [String(minimum), '250', 100000]) {
                    assert.equal(validate.call({}, value), true, String(value));
                }
                for (const value of ['', '-1', '1.5', 'abc', String(minimum - 1)]) {
                    assert.equal(validate.call({}, value), false, String(value));
                }
            });
        });
    }
});
