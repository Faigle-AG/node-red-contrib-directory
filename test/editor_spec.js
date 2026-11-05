'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

// Topic colours from the shared palette: Directory Operations (Warm Amber).
const EDITORS = [
    { file: 'directory-action.html', type: 'directory-action', color: '#E6B86A' },
    { file: 'directory-transfer.html', type: 'directory-transfer', color: '#E6B86A' },
    { file: 'directory-watch.html', type: 'directory-watch', color: '#E6B86A' },
];

// Evaluates the editor's registration scripts against a minimal RED stub and returns
// the registered definitions by type.
function loadDefinitions(html) {
    const registered = new Map();
    const anything = () =>
        new Proxy(function () {}, { get: () => anything(), apply: () => anything() });
    const RED = {
        nodes: { registerType: (type, definition) => registered.set(type, definition) },
        validators: anything(),
        _: (key) => key,
    };
    const scripts = [...html.matchAll(/<script type="text\/javascript">([\s\S]*?)<\/script>/g)];
    for (const [, source] of scripts) vm.runInNewContext(source, { RED, $: anything() });
    return registered;
}

// Editor-only safety options added by the security fixes, with their saved defaults. The runtime
// applies the same defaults to flows saved without them.
const SAFETY_OPTIONS = {
    'directory-action': {
        defaults: { baseDir: '', maxEntries: 100000, allowUnc: false },
        limit: 'maxEntries',
        help: [/Base directory/, /Max entries/, /Allow Windows network paths/, /not sandboxed/],
    },
    'directory-transfer': {
        defaults: { baseDir: '', maxEntries: 100000, allowUnc: false },
        limit: 'maxEntries',
        help: [/Base directory/, /Max entries/, /Allow Windows network paths/, /not sandboxed/],
    },
    'directory-watch': {
        defaults: { followSymlinks: false, usePolling: true, pollInterval: 100 },
        limit: 'pollInterval',
        help: [/Follow symlinks/, /Use polling/, /Poll interval/],
    },
};

describe('directory editors', function () {
    for (const editor of EDITORS) {
        describe(editor.file, function () {
            const html = fs.readFileSync(path.join(__dirname, '../src', editor.file), 'utf8');

            it(`registers ${editor.type} with the Directory Operations colour`, function () {
                const definition = loadDefinitions(html).get(editor.type);
                assert.ok(definition, `${editor.type} is registered`);
                assert.equal(definition.color, editor.color);
                assert.equal(definition.category, 'storage');
            });

            it('uses the shared editor.css and .faigle-node-editor wrapper', function () {
                assert.match(
                    html,
                    /href="resources\/@faigle\/node-red-runtime-utils\/editor\.css"/,
                );
                assert.match(html, /class="faigle-node-editor"/);
            });

            it('offers the safety options with their saved defaults, inputs and help', function () {
                const { defaults, help } = SAFETY_OPTIONS[editor.type];
                const definition = loadDefinitions(html).get(editor.type);
                for (const [field, value] of Object.entries(defaults)) {
                    assert.equal(definition.defaults[field].value, value, field);
                    assert.match(html, new RegExp(`id="node-input-${field}"`), field);
                }
                const markdown = html.slice(html.indexOf('<script type="text/markdown"'));
                for (const pattern of help) assert.match(markdown, pattern);
            });

            it('accepts only whole, non-negative numbers for its limit', function () {
                const { limit } = SAFETY_OPTIONS[editor.type];
                const validate = loadDefinitions(html).get(editor.type).defaults[limit].validate;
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

describe('runtime defaults of the safety options', function () {
    it('match the editor defaults', function () {
        assert.equal(require('../src/directory-action.js').DEFAULT_MAX_ENTRIES, 100000);
        assert.equal(require('../src/directory-transfer.js').DEFAULT_MAX_ENTRIES, 100000);
        assert.equal(require('../src/directory-watch.js').DEFAULT_POLL_INTERVAL, 100);
    });
});
