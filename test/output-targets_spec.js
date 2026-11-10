'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const helper = require('node-red-node-test-helper');
const { trigger, deferred, settle } = require('./helpers/harness');
const { loadConfined, startSandbox, endSandbox } = require('./helpers/sandbox');

helper.init(require.resolve('node-red'));

const cases = [
    ...['create', 'delete', 'list'].map((action) => ({
        type: 'directory-action',
        action,
        target: 'property',
    })),
    ...['copy', 'move'].map((action) => ({ type: 'directory-transfer', action, target: 'target' })),
];

describe('findings: optional complete directory results', function () {
    this.timeout(10000);
    let root;
    beforeEach(function (done) {
        root = startSandbox('directory-output-targets-').root;
        fs.mkdirSync(path.join(root, 'source'));
        fs.writeFileSync(path.join(root, 'source', 'a.txt'), 'fixture');
        helper.startServer(done);
    });
    afterEach(async function () {
        await helper.unload();
        await new Promise((resolve) => helper.stopServer(resolve));
        const outside = endSandbox();
        // The sandbox blocks even the guard's read-only probes of protected roots. These two
        // expected probes never reach the real fs; all other outside calls remain failures.
        const protectedRoots = new Set([os.homedir(), process.cwd()]);
        assert.deepEqual(
            outside.filter(
                (call) =>
                    !(
                        call.name === 'promises.realpath' &&
                        call.paths.every((entry) => protectedRoots.has(entry))
                    ),
            ),
            [],
            'filesystem effects stay within the fixture',
        );
    });

    async function load(testCase, outputConfig) {
        await helper.load(loadConfined(`${testCase.type}.js`), [
            { id: 'flow', type: 'tab' },
            {
                id: 'worker',
                z: 'flow',
                type: testCase.type,
                action: testCase.action,
                source: path.join(root, testCase.action === 'create' ? 'created' : 'source'),
                destination: path.join(root, 'destination'),
                recursive: true,
                ...outputConfig,
                wires: [['out']],
            },
            { id: 'out', z: 'flow', type: 'helper' },
        ]);
        return helper.getNode('worker');
    }
    function verifyOperation(testCase) {
        if (testCase.action === 'create')
            assert.ok(fs.statSync(path.join(root, 'created')).isDirectory());
        if (testCase.action === 'delete' || testCase.action === 'move')
            assert.equal(fs.existsSync(path.join(root, 'source')), false);
        if (testCase.type === 'directory-transfer')
            assert.equal(
                fs.readFileSync(path.join(root, 'destination', 'a.txt'), 'utf8'),
                'fixture',
            );
    }
    for (const testCase of cases) {
        for (const value of [undefined, '', '   ']) {
            it(`${testCase.type} ${testCase.action}: ${String(value)} target preserves incoming fields`, async function () {
                await load(testCase, value === undefined ? {} : { [testCase.target]: value });
                const result = await trigger(helper, 'worker', 'out', {
                    payload: 'unchanged',
                    file: { untouched: true },
                });
                assert.ifError(result.err);
                assert.equal(result.msg.payload, 'unchanged');
                assert.deepEqual(result.msg.file, { untouched: true });
                verifyOperation(testCase);
            });
        }
        for (const scope of ['msg', 'flow', 'global']) {
            it(`${testCase.type} ${testCase.action}: sends the entire result only to nested ${scope}`, async function () {
                const node = await load(testCase, {
                    [testCase.target]: 'results.directory',
                    [`${testCase.target}Type`]: scope,
                });
                const result = await trigger(helper, 'worker', 'out', {
                    payload: 'unchanged',
                    file: { untouched: true },
                });
                assert.ifError(result.err);
                assert.equal(result.msg.payload, 'unchanged');
                assert.deepEqual(result.msg.file, { untouched: true });
                const output =
                    scope === 'msg'
                        ? result.msg.results.directory
                        : node.context()[scope].get('results.directory');
                assert.equal(output.success, true);
                assert.equal(output.action, testCase.action);
                assert.equal(output.filetype, 'directory');
                assert.ok(output.path);
                assert.equal(
                    output.untouched,
                    undefined,
                    'incoming msg.file is not copied to another target',
                );
                if (testCase.action === 'list') assert.deepEqual(output.contents, ['a.txt']);
                if (scope !== 'msg') assert.equal(result.msg.results, undefined);
                verifyOperation(testCase);
            });
        }
        for (const outcome of ['resolve', 'reject']) {
            it(`${testCase.type} ${testCase.action}: close during a result lookup (${outcome}) writes and emits nothing`, async function () {
                const node = await load(testCase, {
                    [testCase.target]: 'results.metadata',
                    [`${testCase.target}Type`]: 'flow',
                });
                const entered = deferred();
                const pending = deferred();
                const read = node.getTypedProperty.bind(node);
                node.getTypedProperty = (property, ...args) => {
                    if (property !== 'results.metadata') return read(property, ...args);
                    entered.resolve();
                    return pending.promise;
                };
                const writes = [];
                const statuses = [];
                const sends = [];
                const completions = [];
                node.setTypedProperty = async (...args) => {
                    writes.push(args);
                };
                const complete = node._complete;
                node._complete = function (msg, err) {
                    completions.push(err);
                    return complete.call(this, msg, err);
                };
                node.on('call:status', (call) => statuses.push(call.args[0]));
                helper.getNode('out').on('input', (msg) => sends.push(msg));
                node.receive({});
                await entered.promise;
                await node.close();
                statuses.length = 0;
                if (outcome === 'resolve') pending.resolve({ keep: true });
                else pending.reject(new Error('lookup rejected after close'));
                await settle();
                assert.deepEqual(writes, []);
                assert.deepEqual(sends, []);
                assert.deepEqual(statuses, []);
                assert.deepEqual(completions, [undefined]);
            });
        }
        it(`${testCase.type} ${testCase.action}: rejects an active invalid target before side effects`, async function () {
            await load(testCase, {
                [testCase.target]: 'result',
                [`${testCase.target}Type`]: 'str',
            });
            const result = await trigger(helper, 'worker', 'out', {});
            assert.equal(result.err?.code, 'INVALID_CONFIGURATION');
            assert.equal(fs.readFileSync(path.join(root, 'source', 'a.txt'), 'utf8'), 'fixture');
            assert.equal(fs.existsSync(path.join(root, 'created')), false);
            assert.equal(fs.existsSync(path.join(root, 'destination')), false);
        });
    }
});
