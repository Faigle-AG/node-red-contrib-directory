'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const helper = require('node-red-node-test-helper');
const directoryWatchNode = require('../src/directory-watch.js');
const { deferred, settle, stubChokidar } = require('./helpers/harness');
const { loadConfined, startSandbox, endSandbox } = require('./helpers/sandbox');

helper.init(require.resolve('node-red'));

// directory-action and directory-transfer use a sandboxed fs (see helpers/sandbox.js), so the tests
// can assert that no filesystem call starts after close.
const directoryActionNode = loadConfined('directory-action.js');
const directoryTransferNode = loadConfined('directory-transfer.js');

// Records what a node reports from the moment of the call: completions (done/_complete),
// sends (messages reaching the wired output node), statuses, errors and warnings.
function observe(node) {
    const seen = { completions: [], sends: 0, statuses: [], errors: [], warnings: [] };
    const complete = node._complete;
    node._complete = function (msg, err) {
        seen.completions.push(err);
        return complete.call(this, msg, err);
    };
    helper.getNode('out').on('input', () => (seen.sends += 1));
    node.on('call:status', (call) => seen.statuses.push(call.args[0]));
    node.on('call:error', (call) => seen.errors.push(call.args[0]));
    node.on('call:warn', (call) => seen.warnings.push(call.args[0]));
    return seen;
}

// Replaces node.getTypedProperty / setTypedProperty with calls the test releases.
function holdCalls(node, method) {
    const held = [];
    node[method] = () => {
        const call = deferred();
        held.push(call);
        return call.promise;
    };
    return held;
}

// Loads the node under test (n1) wired to a helper output node (out).
function load(nodeModule, node) {
    return helper.load(nodeModule, [
        { id: 'n1', property: 'result', target: 'file', ...node, wires: [['out']] },
        { id: 'out', type: 'helper' },
    ]);
}

describe('close during in-flight work', function () {
    this.timeout(10000);
    let sandbox;
    let root;

    beforeEach(function (done) {
        sandbox = startSandbox('dir-close-');
        root = sandbox.root;
        helper.startServer(done);
    });

    afterEach(async function () {
        await helper.unload();
        await new Promise((resolve) => helper.stopServer(resolve));
        assert.deepEqual(endSandbox(), [], 'fs calls outside the sandbox');
    });

    const NODES = {
        'directory-action': {
            module: () => directoryActionNode,
            config: { type: 'directory-action', action: 'create', source: 'unused' },
        },
        'directory-transfer': {
            module: () => directoryTransferNode,
            config: {
                type: 'directory-transfer',
                action: 'copy',
                recursive: true,
                source: 'unused',
                destination: 'unused',
            },
        },
    };

    for (const [type, { module, config }] of Object.entries(NODES)) {
        describe(type, function () {
            it('a path read rejected after close completes quietly', async function () {
                await load(module(), config);
                const n1 = helper.getNode('n1');
                const held = holdCalls(n1, 'getTypedProperty');
                sandbox.calls = [];
                n1.receive({});
                await settle();
                await n1.close();
                const seen = observe(n1);
                held[0].reject(new Error('context store failed'));
                await settle();
                assert.deepEqual(sandbox.calls, []);
                assert.deepEqual(seen.completions, [undefined]);
                assert.deepEqual(seen.statuses, []);
                assert.deepEqual(seen.errors, []);
            });

            it('concurrent inputs held at the path reads all complete quietly after close', async function () {
                await load(module(), config);
                const n1 = helper.getNode('n1');
                const held = holdCalls(n1, 'getTypedProperty');
                sandbox.calls = [];
                n1.receive({});
                n1.receive({});
                await settle();
                assert.equal(held.length, 2);
                await n1.close();
                const seen = observe(n1);
                // Releases the held reads in order, including the reads they go on to make.
                for (let i = 0; i < held.length; i += 1) {
                    held[i].resolve(path.join(root, `path-${i}`));
                    await settle();
                }
                assert.deepEqual(sandbox.calls, []);
                assert.deepEqual(seen.completions, [undefined, undefined]);
                assert.equal(seen.sends, 0);
            });
        });
    }

    describe('directory-action', function () {
        for (const action of ['create', 'delete']) {
            it(`closing while the source is read starts no ${action} and completes quietly`, async function () {
                const target = path.join(root, 'target');
                if (action === 'delete') fs.mkdirSync(target);
                await load(directoryActionNode, { type: 'directory-action', action, source: 'x' });
                const n1 = helper.getNode('n1');
                const reads = holdCalls(n1, 'getTypedProperty');
                sandbox.calls = [];
                n1.receive({});
                await settle();
                assert.equal(reads.length, 1);
                await n1.close();
                const seen = observe(n1);
                reads[0].resolve(target);
                await settle();
                assert.deepEqual(sandbox.calls, []);
                assert.equal(fs.existsSync(target), action === 'delete');
                assert.deepEqual(seen.completions, [undefined]);
                assert.equal(seen.sends, 0);
                assert.deepEqual(seen.statuses, []);
                assert.deepEqual(seen.errors, []);
            });
        }

        for (const outcome of ['resolves', 'rejects']) {
            it(`an output write that ${outcome} after close reports nothing`, async function () {
                await load(directoryActionNode, {
                    type: 'directory-action',
                    action: 'create',
                    source: path.join(root, 'made'),
                });
                const n1 = helper.getNode('n1');
                const writes = holdCalls(n1, 'setTypedProperty');
                n1.receive({});
                await settle();
                assert.equal(writes.length, 1);
                await n1.close();
                const seen = observe(n1);
                if (outcome === 'resolves') writes[0].resolve();
                else writes[0].reject(new Error('context store failed'));
                await settle();
                assert.deepEqual(seen.completions, [undefined]);
                assert.equal(seen.sends, 0);
                assert.deepEqual(seen.statuses, []);
                assert.deepEqual(seen.errors, []);
            });
        }
    });

    describe('directory-transfer', function () {
        it('closing while the paths are read starts no copy and completes quietly', async function () {
            const source = path.join(root, 'source');
            fs.mkdirSync(source);
            fs.writeFileSync(path.join(source, 'a.txt'), 'a');
            await load(directoryTransferNode, NODES['directory-transfer'].config);
            const n1 = helper.getNode('n1');
            const reads = holdCalls(n1, 'getTypedProperty');
            sandbox.calls = [];
            n1.receive({});
            await settle();
            reads[0].resolve(source);
            await settle();
            assert.equal(reads.length, 2);
            await n1.close();
            const seen = observe(n1);
            reads[1].resolve(path.join(root, 'out', 'copy'));
            await settle();
            assert.deepEqual(sandbox.calls, []);
            assert.equal(fs.existsSync(path.join(root, 'out')), false);
            assert.deepEqual(seen.completions, [undefined]);
            assert.equal(seen.sends, 0);
            assert.deepEqual(seen.statuses, []);
            assert.deepEqual(seen.errors, []);
        });
    });

    describe('directory-watch', function () {
        // A stand-in for chokidar that the test drives. Unlike chokidar 4, it still emits after
        // close(), which the defensive tests below rely on.
        let chokidar;
        let closing;
        let closeCalls;
        let watcher;

        async function deploy() {
            await load(directoryWatchNode, {
                type: 'directory-watch',
                source: root,
                watchAdd: true,
                filterFiles: true,
                ignoreInitial: true,
            });
            watcher = chokidar.watches[0].watcher;
            return helper.getNode('n1');
        }

        beforeEach(function () {
            closing = deferred();
            closeCalls = 0;
            chokidar = stubChokidar(() => {
                closeCalls += 1;
                return closing.promise;
            });
        });

        afterEach(function () {
            chokidar.restore();
            closing.resolve();
        });

        it('close waits for the watcher to close', async function () {
            const n1 = await deploy();
            let closed = false;
            const closingNode = n1.close().then(() => (closed = true));
            await settle();
            assert.equal(closeCalls, 1);
            assert.equal(closed, false);
            closing.resolve();
            await closingNode;
            assert.equal(closed, true);
        });

        it('output writes in flight at close send nothing, for each pending event', async function () {
            const n1 = await deploy();
            const writes = holdCalls(n1, 'setTypedProperty');
            watcher.emit('add', path.join(root, 'a.txt'), null);
            watcher.emit('add', path.join(root, 'b.txt'), null);
            await settle();
            assert.equal(writes.length, 2);
            closing.resolve();
            await n1.close();
            const seen = observe(n1);
            writes.forEach((write) => write.resolve());
            await settle();
            assert.equal(seen.sends, 0);
            assert.deepEqual(seen.statuses, []);
        });

        it('an output write rejected after close reports no status or error', async function () {
            const n1 = await deploy();
            const writes = holdCalls(n1, 'setTypedProperty');
            watcher.emit('add', path.join(root, 'a.txt'), null);
            await settle();
            closing.resolve();
            await n1.close();
            const seen = observe(n1);
            writes[0].reject(new Error('context store failed'));
            await settle();
            assert.deepEqual(seen.statuses, []);
            assert.deepEqual(seen.errors, []);
        });

        // Defensive: a watcher that still emits after close (not chokidar 4 behaviour).
        for (const [event, ...args] of [
            ['add', 'late.txt', null],
            ['ready'],
            ['error', new Error('late watcher error')],
        ]) {
            it(`a late ${event} event after close changes no status and sends or reports nothing`, async function () {
                const n1 = await deploy();
                closing.resolve();
                await n1.close();
                const seen = observe(n1);
                watcher.emit(event, ...args);
                await settle();
                assert.equal(seen.sends, 0);
                assert.deepEqual(seen.statuses, []);
                assert.deepEqual(seen.errors, []);
            });
        }

        it('a watcher whose close fails is reported as a warning and close still completes', async function () {
            const n1 = await deploy();
            const seen = observe(n1);
            closing.reject(new Error('close failed'));
            closing.promise.catch(() => {});
            await n1.close();
            await settle();
            assert.equal(seen.warnings.length, 1);
            assert.match(String(seen.warnings[0]), /close failed/);
        });

        it('control: the installed chokidar stops emitting once closed', async function () {
            chokidar.restore();
            const real = require(
                require.resolve('chokidar', { paths: [path.join(__dirname, '../src')] }),
            );
            const instance = real.watch(root, {
                persistent: true,
                usePolling: true,
                ignoreInitial: true,
            });
            instance.on('add', () => {});
            instance.on('error', () => {});
            await instance.close();
            assert.equal(instance.closed, true);
            assert.equal(instance.listenerCount('add'), 0);
            assert.equal(instance.listenerCount('error'), 0);
        });
    });
});
