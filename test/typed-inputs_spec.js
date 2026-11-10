'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const helper = require('node-red-node-test-helper');
const directoryWatchNode = require('../src/directory-watch.js');
const { loadEditor } = require('./helpers/editor');
const { settle, stubChokidar } = require('./helpers/harness');
const { loadConfined, startSandbox, endSandbox } = require('./helpers/sandbox');

helper.init(require.resolve('node-red'));

// The typed fields of the directory nodes. T1 pins what each editor offers, T2 checks that each
// runtime allows exactly those types, T3 evaluates every offered type, T4 rejects any other type
// before anything starts, T5 pins the defaults of flows saved without the fields, and the watcher
// evaluates its source asynchronously.

const VALUE = ['msg', 'flow', 'global', 'str', 'jsonata', 'env'];
const TARGET = ['msg', 'flow', 'global'];
const EVENT_SOURCE = ['flow', 'global', 'str', 'jsonata', 'env'];

// What each editor offers: the types in order, the selected default type, and the saved defaults
// of the value and of its type field.
const EDITORS = {
    'directory-action': {
        source: { types: VALUE, default: 'str', value: '', type: 'str' },
        property: { types: TARGET, default: 'msg', value: 'file', type: 'msg' },
    },
    'directory-transfer': {
        source: { types: VALUE, default: 'str', value: '', type: 'str' },
        destination: { types: VALUE, default: 'str', value: '', type: 'str' },
        target: { types: TARGET, default: 'msg', value: 'file', type: 'msg' },
    },
    'directory-watch': {
        source: { types: EVENT_SOURCE, default: 'str', value: '', type: 'str' },
        target: { types: TARGET, default: 'msg', value: 'file', type: 'msg' },
        ignoredFiles: { types: ['re'], default: 're', value: '', type: 're' },
    },
};

const directoryActionNode = loadConfined('directory-action.js');
const directoryTransferNode = loadConfined('directory-transfer.js');

const RUNTIME = {
    'directory-action': directoryActionNode.TYPES,
    'directory-transfer': directoryTransferNode.TYPES,
    'directory-watch': directoryWatchNode.TYPES,
};

// Sends one message and resolves with the output message or the error it completes with.
function run(node, msg) {
    return new Promise((resolve) => {
        const timer = setTimeout(() => resolve({ timeout: true }), 1500);
        helper.getNode('out').once('input', (out) => {
            clearTimeout(timer);
            resolve({ msg: out });
        });
        node.once('call:error', (call) => {
            clearTimeout(timer);
            resolve({ err: call.args[0] });
        });
        node.receive(msg);
    });
}

describe('typed inputs', function () {
    this.timeout(10000);

    describe('T1 editor pins and T2 runtime parity', function () {
        for (const [nodeType, fields] of Object.entries(EDITORS)) {
            describe(nodeType, function () {
                const { html, definitions, prepare } = loadEditor(`${nodeType}.html`);
                const definition = definitions.get(nodeType);
                const { inputs } = prepare(nodeType);

                it('creates exactly the expected typed inputs', function () {
                    assert.deepEqual(Object.keys(inputs).sort(), Object.keys(fields).sort());
                });

                for (const [field, expected] of Object.entries(fields)) {
                    it(`${field}: offered types, default type, type field and saved defaults`, function () {
                        assert.deepEqual(inputs[field].types, expected.types);
                        assert.equal(inputs[field].default, expected.default);
                        assert.equal(inputs[field].typeField, `${field}Type`);
                        assert.match(html, new RegExp(`id="node-input-${field}Type"`));
                        assert.equal(definition.defaults[field].value, expected.value);
                        assert.equal(definition.defaults[`${field}Type`].value, expected.type);
                        assert.ok(expected.types.includes(expected.type));
                    });

                    it(`${field}: the runtime allows exactly the offered types`, function () {
                        assert.deepEqual(
                            [...RUNTIME[nodeType][field]].sort(),
                            [...expected.types].sort(),
                        );
                    });
                }
            });
        }
    });

    describe('directory-action and directory-transfer', function () {
        let sandbox;
        let root;

        beforeEach(function (done) {
            sandbox = startSandbox('dir-typed-');
            root = sandbox.root;
            fs.mkdirSync(path.join(root, 'listed'));
            fs.writeFileSync(path.join(root, 'listed', 'a.txt'), 'a');
            process.env.TYPED_29_PATH = path.join(root, 'listed');
            helper.startServer(done);
        });

        afterEach(async function () {
            delete process.env.TYPED_29_PATH;
            await helper.unload();
            await new Promise((resolve) => helper.stopServer(resolve));
            // Only now, after unload: any later filesystem call of these nodes is refused.
            const outside = endSandbox();
            assert.deepEqual(outside, [], 'fs calls outside the sandbox');
        });

        const wired = (node) => [
            { id: 'f1', type: 'tab' },
            { ...node, id: 'n1', z: 'f1', wires: [['out']] },
            { id: 'out', type: 'helper', z: 'f1' },
        ];

        // A value of each offered type that resolves to `value`, given msg.p and flow/global p.
        const representative = (type, value) =>
            ({
                msg: ['p', { p: value }],
                flow: ['p', {}],
                global: ['p', {}],
                str: [value, {}],
                jsonata: ['p', { p: value }],
                env: ['TYPED_29_PATH', {}],
            })[type];

        function preset(node, value) {
            node.context().flow.set('p', value);
            node.context().global.set('p', value);
        }

        describe('T3 every offered type works', function () {
            for (const type of VALUE) {
                it(`directory-action source of type ${type} lists the directory`, async function () {
                    const listed = path.join(root, 'listed');
                    const [source, msg] = representative(type, listed);
                    await helper.load(
                        directoryActionNode,
                        wired({
                            type: 'directory-action',
                            action: 'list',
                            source,
                            sourceType: type,
                            property: 'out',
                            propertyType: 'msg',
                        }),
                    );
                    const n1 = helper.getNode('n1');
                    preset(n1, listed);
                    const result = await run(n1, msg);
                    assert.deepEqual(result.msg.out.contents, ['a.txt']);
                });

                for (const field of ['source', 'destination']) {
                    it(`directory-transfer ${field} of type ${type} copies the directory`, async function () {
                        const from = path.join(root, 'listed');
                        const to = path.join(root, 'copied');
                        const value = field === 'source' ? from : to;
                        const [configured, msg] = representative(type, value);
                        if (type === 'env') process.env.TYPED_29_PATH = value;
                        const other = field === 'source' ? to : from;
                        await helper.load(
                            directoryTransferNode,
                            wired({
                                type: 'directory-transfer',
                                action: 'copy',
                                [field]: configured,
                                [`${field}Type`]: type,
                                [field === 'source' ? 'destination' : 'source']: other,
                                [field === 'source' ? 'destinationType' : 'sourceType']: 'str',
                                recursive: true,
                            }),
                        );
                        const n1 = helper.getNode('n1');
                        preset(n1, value);
                        const result = await run(n1, msg);
                        assert.ok(result.msg, `copied: ${result.err && result.err.message}`);
                        assert.deepEqual(fs.readdirSync(to), ['a.txt']);
                    });
                }
            }

            for (const type of TARGET) {
                it(`directory-action property of type ${type} receives the listing`, async function () {
                    const listed = path.join(root, 'listed');
                    await helper.load(
                        directoryActionNode,
                        wired({
                            type: 'directory-action',
                            action: 'list',
                            source: listed,
                            sourceType: 'str',
                            property: 'out',
                            propertyType: type,
                        }),
                    );
                    const n1 = helper.getNode('n1');
                    const result = await run(n1, {});
                    const written = type === 'msg' ? result.msg.out : n1.context()[type].get('out');
                    assert.deepEqual(written, {
                        filetype: 'directory',
                        action: 'list',
                        success: true,
                        path: listed,
                        dir: root,
                        name: 'listed',
                        base: 'listed',
                        ext: '',
                        contents: ['a.txt'],
                    });
                });
            }
        });

        describe('T4 any other type fails before the filesystem is touched', function () {
            for (const type of ['num', 'foo']) {
                it(`directory-action source of type ${type}`, async function () {
                    await helper.load(
                        directoryActionNode,
                        wired({
                            type: 'directory-action',
                            action: 'create',
                            source: path.join(root, 'made'),
                            sourceType: type,
                            property: 'out',
                            propertyType: 'msg',
                        }),
                    );
                    sandbox.calls = [];
                    const result = await run(helper.getNode('n1'), {});
                    assert.equal(result.err.code, 'INVALID_CONFIGURATION');
                    assert.equal(result.err.message, `Source type '${type}' is not supported`);
                    assert.deepEqual(sandbox.calls, []);
                });

                for (const field of ['source', 'destination']) {
                    it(`directory-transfer ${field} of type ${type}`, async function () {
                        await helper.load(
                            directoryTransferNode,
                            wired({
                                type: 'directory-transfer',
                                action: 'copy',
                                source: path.join(root, 'listed'),
                                sourceType: field === 'source' ? type : 'str',
                                destination: path.join(root, 'copied'),
                                destinationType: field === 'destination' ? type : 'str',
                                recursive: true,
                            }),
                        );
                        sandbox.calls = [];
                        const result = await run(helper.getNode('n1'), {});
                        const label = field === 'source' ? 'Source' : 'Destination';
                        assert.equal(result.err.code, 'INVALID_CONFIGURATION');
                        assert.equal(
                            result.err.message,
                            `${label} type '${type}' is not supported`,
                        );
                        assert.deepEqual(sandbox.calls, []);
                    });
                }
            }

            for (const type of ['str', 'foo']) {
                it(`directory-action property of type ${type} fails as invalid configuration before creating`, async function () {
                    await helper.load(
                        directoryActionNode,
                        wired({
                            type: 'directory-action',
                            action: 'create',
                            source: path.join(root, 'made'),
                            sourceType: 'str',
                            property: 'out',
                            propertyType: type,
                        }),
                    );
                    sandbox.calls = [];
                    const result = await run(helper.getNode('n1'), {});
                    assert.equal(result.err.code, 'INVALID_CONFIGURATION');
                    assert.match(
                        result.err.message,
                        /Target must be a msg, flow or global property/,
                    );
                    assert.deepEqual(sandbox.calls, []);
                    assert.equal(fs.existsSync(path.join(root, 'made')), false);
                });
            }

            for (const [type, file] of [
                ['directory-action', { action: 'list', path: 'listed' }],
                ['directory-transfer', { action: 'copy', source: 'listed', destination: 'copied' }],
            ]) {
                it(`the static paths of a dynamic ${type} are not checked`, async function () {
                    await helper.load(
                        type === 'directory-action' ? directoryActionNode : directoryTransferNode,
                        wired({
                            type,
                            dynamic: true,
                            sourceType: 'foo',
                            destinationType: 'foo',
                            property: 'out',
                            propertyType: 'msg',
                        }),
                    );
                    const absolute = Object.fromEntries(
                        Object.entries(file).map(([key, value]) => [
                            key,
                            key === 'action' ? value : path.join(root, value),
                        ]),
                    );
                    const result = await run(helper.getNode('n1'), {
                        file: { ...absolute, recursive: true },
                    });
                    assert.ok(result.msg, `ran: ${result.err && result.err.message}`);
                    if (type === 'directory-action') {
                        assert.deepEqual(result.msg.out.contents, ['a.txt']);
                    } else {
                        assert.deepEqual(fs.readdirSync(path.join(root, 'copied')), ['a.txt']);
                    }
                });
            }
        });
    });

    describe('directory-watch source (asynchronous evaluation)', function () {
        let chokidar;
        let held;
        const watches = () => chokidar.watches.map((watch) => watch.target);

        // A context store whose reads the test can hold: with `held` set, each get waits in it.
        function holdingStore() {
            const data = {};
            return function () {
                return {
                    open: () => Promise.resolve(),
                    close: () => Promise.resolve(),
                    get(scope, key, callback) {
                        if (typeof callback !== 'function')
                            throw new Error('this store needs a callback');
                        const reply = (err) => callback(err || null, (data[scope] || {})[key]);
                        if (held) held.push(reply);
                        else setTimeout(reply, 5);
                    },
                    set(scope, key, value, callback) {
                        (data[scope] = data[scope] || {})[key] = value;
                        if (callback) setTimeout(() => callback(null), 1);
                    },
                    keys: (scope, callback) => callback(null, Object.keys(data[scope] || {})),
                    delete: () => Promise.resolve(),
                    clean: () => Promise.resolve(),
                };
            };
        }

        before(function () {
            helper.settings({
                contextStorage: {
                    default: { module: 'memory' },
                    slow: { module: holdingStore() },
                },
            });
        });

        after(function () {
            helper.settings({ contextStorage: undefined });
        });

        beforeEach(function (done) {
            chokidar = stubChokidar();
            held = null;
            process.env.TYPED_29_WATCH = '/watched/env';
            helper.startServer(done);
        });

        afterEach(function (done) {
            chokidar.restore();
            delete process.env.TYPED_29_WATCH;
            helper.unload().then(() => helper.stopServer(done));
        });

        // Loads the context stores, presets flow and global values, then deploys the watcher, so
        // its source is evaluated against real stores from construction on.
        async function deploy(watch, values = {}) {
            await helper.load(directoryWatchNode, [{ id: 'f1', type: 'tab' }]);
            await helper._context.load();
            const seed = helper._context.get('seed', 'f1');
            for (const [key, value] of Object.entries(values)) {
                await new Promise((resolve) => seed.flow.set(key, value, 'slow', resolve));
                await new Promise((resolve) => seed.global.set(key, value, 'slow', resolve));
                seed.flow.set(key, value);
                seed.global.set(key, value);
            }
            await helper.setFlows([
                { id: 'f1', type: 'tab' },
                {
                    id: 'n1',
                    z: 'f1',
                    type: 'directory-watch',
                    targetType: 'msg',
                    target: 'file',
                    filterFiles: true,
                    watchAdd: true,
                    ...watch,
                },
            ]);
            return helper.getNode('n1');
        }

        function observe(node) {
            const seen = { statuses: [], errors: [] };
            node.on('call:status', (call) => {
                const status = call.args[0];
                if (status && Object.keys(status).length) seen.statuses.push(status);
            });
            node.on('call:error', (call) => seen.errors.push(call.args[0]));
            return seen;
        }

        // Deploys a watcher whose source is read from the slow store, held by the test.
        const deploySlow = () =>
            deploy({ source: '#:(slow)::dir', sourceType: 'flow' }, { dir: '/watched/slow' });

        describe('T3 every offered type starts the watcher on its value', function () {
            const cases = [
                ['str', { source: '/watched/str' }, '/watched/str'],
                ['env', { source: 'TYPED_29_WATCH' }, '/watched/env'],
                ['flow', { source: 'dir' }, '/watched/flow', { dir: '/watched/flow' }],
                ['global', { source: 'dir' }, '/watched/global', { dir: '/watched/global' }],
                ['jsonata', { source: '"/watched/jsonata"' }, '/watched/jsonata'],
                ['flow', { source: '#:(slow)::dir' }, '/watched/slow', { dir: '/watched/slow' }],
                ['global', { source: '#:(slow)::dir' }, '/watched/slow', { dir: '/watched/slow' }],
                // JSONata is evaluated without a message, as before.
                [
                    'jsonata',
                    { source: '$exists($) ? "/watched/with-message" : "/watched/no-message"' },
                    '/watched/no-message',
                ],
            ];
            for (const [type, watch, expected, values] of cases) {
                it(`${type} ${watch.source}`, async function () {
                    await deploy({ ...watch, sourceType: type }, values);
                    await settle();
                    assert.deepEqual(watches(), [path.normalize(expected)]);
                });
            }
        });

        describe('T4 any other type fails at start-up and watches nothing', function () {
            const cases = [
                ['source', 'msg', "Source type 'msg' is not supported", 'INVALID_CONFIGURATION'],
                ['source', 'foo', "Source type 'foo' is not supported", 'INVALID_CONFIGURATION'],
                [
                    'target',
                    'str',
                    'Target must be a msg, flow or global property',
                    'INVALID_CONFIGURATION',
                ],
                [
                    'target',
                    'foo',
                    'Target must be a msg, flow or global property',
                    'INVALID_CONFIGURATION',
                ],
                [
                    'ignoredFiles',
                    'str',
                    "Ignored files type 'str' is not supported",
                    'INVALID_CONFIGURATION',
                ],
            ];
            for (const [field, type, message, code] of cases) {
                it(`${field} of type ${type}`, async function () {
                    const n1 = await deploy({
                        source: '/watched/str',
                        [`${field}Type`]: type,
                        // The pattern's type only matters when there is a pattern.
                        ...(field === 'ignoredFiles' && { ignoredFiles: '\\.tmp$' }),
                    });
                    const seen = observe(n1);
                    await settle();
                    assert.deepEqual(watches(), []);
                    assert.equal(seen.errors.length, 1);
                    assert.equal(seen.errors[0].message, message);
                    assert.equal(seen.errors[0].code, code);
                    assert.equal(seen.statuses.at(-1).text, `Error : ${message}`);
                });
            }

            it('a blank ignoredFiles of an unoffered type is not checked and still watches', async function () {
                const n1 = await deploy({
                    source: '/watched/str',
                    ignoredFiles: '',
                    ignoredFilesType: 'str',
                });
                const seen = observe(n1);
                await settle();
                assert.deepEqual(watches(), [path.normalize('/watched/str')]);
                assert.equal(seen.errors.length, 0);
            });
        });

        describe('T5 and path outcomes, pinned as today', function () {
            it('a flow saved without source type or Target still watches its string source', async function () {
                await deploy({
                    source: '/watched/legacy',
                    sourceType: undefined,
                    targetType: undefined,
                    target: undefined,
                });
                await settle();
                assert.deepEqual(watches(), [path.normalize('/watched/legacy')]);
            });

            it('a blank source still watches "."', async function () {
                await deploy({ source: '', sourceType: 'str' });
                await settle();
                assert.deepEqual(watches(), ['.']);
            });

            for (const [label, expression, code] of [
                ['null', 'null', 'ERR_INVALID_ARG_TYPE'],
                ['undefined', '$nothing', 'ERR_INVALID_ARG_TYPE'],
                ['a number', '5', 'ERR_INVALID_ARG_TYPE'],
                ['a boolean', 'true', 'ERR_INVALID_ARG_TYPE'],
                ['an invalid expression', '$$$(', undefined],
            ]) {
                it(`a JSONata source that evaluates to ${label} fails at start-up and watches nothing`, async function () {
                    const n1 = await deploy({ source: expression, sourceType: 'jsonata' });
                    const seen = observe(n1);
                    await settle();
                    assert.deepEqual(watches(), []);
                    assert.equal(seen.errors.length, 1);
                    if (code) assert.equal(seen.errors[0].code, code);
                });
            }
        });

        describe('a watcher that fails to start', function () {
            for (const [label, start] of [
                ['after an asynchronous evaluation', deploySlow],
                [
                    'after a synchronous evaluation',
                    () => deploy({ source: '/watched/str', sourceType: 'str' }),
                ],
            ]) {
                it(`is reported once ${label}`, async function () {
                    chokidar.error = new Error('watch failed');
                    const n1 = await start();
                    const seen = observe(n1);
                    await settle();
                    assert.equal(seen.errors.length, 1);
                    assert.equal(seen.errors[0].message, 'watch failed');
                    assert.equal(seen.statuses.at(-1).text, 'Error : watch failed');
                });
            }
        });

        describe('close while the source is being evaluated', function () {
            for (const outcome of ['resolves', 'rejects']) {
                it(`an evaluation that ${outcome} after close starts no watcher and reports nothing`, async function () {
                    held = [];
                    const n1 = await deploySlow();
                    await settle();
                    assert.equal(held.length, 1);
                    await n1.close();
                    const seen = observe(n1);
                    held[0](outcome === 'rejects' ? new Error('store failed') : null);
                    await settle();
                    assert.deepEqual(watches(), []);
                    assert.deepEqual(seen.statuses, []);
                    assert.deepEqual(seen.errors, []);
                });
            }

            it('close with no watcher yet completes through its own callback', async function () {
                held = [];
                const n1 = await deploySlow();
                await settle();
                // The node's own close callback, called directly: it must complete, not throw.
                const close = n1._closeCallbacks.find((callback) => callback.length === 2);
                let completed = 0;
                close.call(n1, false, () => (completed += 1));
                assert.equal(completed, 1);
                held[0](null);
                await settle();
                assert.deepEqual(watches(), []);
            });

            it('an evaluation that rejects while open fails at start-up and watches nothing', async function () {
                held = [];
                const n1 = await deploySlow();
                const seen = observe(n1);
                await settle();
                held[0](new Error('store failed'));
                await settle();
                assert.deepEqual(watches(), []);
                assert.equal(seen.errors.length, 1);
                assert.equal(seen.errors[0].message, 'store failed');
            });
        });
    });
});
