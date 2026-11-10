'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const helper = require('node-red-node-test-helper');
const directoryActionNode = require('../src/directory-action.js');
const catchNode = require('@node-red/nodes/core/common/25-catch.js');
const { trigger, lastStatusText } = require('./helpers/harness');

helper.init(require.resolve('node-red'));

describe('directory-action node', function () {
    let workDir;
    const work = (...segments) => path.join(workDir, ...segments);

    // Loads directory-action (n1) wired to a helper output node (out), plus `extraNodes`.
    function load(config, extraNodes = []) {
        return helper.load(
            [directoryActionNode, catchNode],
            [
                { id: 'f1', type: 'tab' },
                { id: 'n1', z: 'f1', type: 'directory-action', wires: [['out']], ...config },
                { id: 'out', z: 'f1', type: 'helper' },
                ...extraNodes.map((node) => ({ z: 'f1', ...node })),
            ],
        );
    }

    beforeEach(function (done) {
        workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dir-action-'));
        fs.mkdirSync(work('src', 'sub'), { recursive: true });
        fs.writeFileSync(work('src', 'a.txt'), 'a');
        fs.mkdirSync(work('empty'));
        helper.startServer(done);
    });

    afterEach(async function () {
        await helper.unload();
        await new Promise((resolve) => helper.stopServer(resolve));
        fs.rmSync(workDir, { recursive: true, force: true });
    });

    it('creates a directory with its parents and sends all metadata to the selected Target', async function () {
        const target = work('create', 'nested');
        await load({ action: 'create', source: target, sourceType: 'str', property: 'payload' });

        const result = await trigger(helper, 'n1', 'out', {});

        assert.ok(fs.statSync(target).isDirectory());
        assert.equal(result.msg.file, undefined);
        assert.deepEqual(result.msg.payload, {
            filetype: 'directory',
            action: 'create',
            success: true,
            path: target,
            dir: work('create'),
            name: 'nested',
            base: 'nested',
            ext: '',
        });
        assert.equal(lastStatusText(result), 'Created nested');
    });

    it('lists the names in a directory, sorted, into the Target', async function () {
        fs.writeFileSync(work('src', 'b.txt'), 'b');
        await load({ action: 'list', source: work('src'), property: 'payload' });

        const result = await trigger(helper, 'n1', 'out', {});

        assert.deepEqual(result.msg.payload, {
            filetype: 'directory',
            action: 'list',
            success: true,
            path: work('src'),
            dir: workDir,
            name: 'src',
            base: 'src',
            ext: '',
            contents: ['a.txt', 'b.txt', 'sub'],
        });
        assert.equal(result.msg.file, undefined);
    });

    it('a flow saved without Target still lists but preserves incoming fields', async function () {
        await load({ action: 'list', source: work('src') });

        const result = await trigger(helper, 'n1', 'out', { file: { keep: 1 } });

        assert.equal(result.msg.payload, undefined);
        assert.deepEqual(result.msg.file, { keep: 1 }, 'list does not assign msg.file');
        assert.equal(lastStatusText(result), 'Listed 2 items');
    });

    it('deletes a directory recursively', async function () {
        await load({ action: 'delete', source: work('src'), property: 'payload' });

        const result = await trigger(helper, 'n1', 'out', {});

        assert.equal(fs.existsSync(work('src')), false);
        assert.equal(result.msg.payload.success, true);
        assert.equal(result.msg.payload.action, 'delete');
        assert.equal(result.msg.payload.filetype, 'directory');
        assert.equal(result.msg.payload.path, work('src'));
        assert.equal(result.msg.file, undefined);
    });

    it('runs from msg.file and keeps its other fields', async function () {
        const target = work('dynamic', 'created');
        await load({ dynamic: true, property: 'payload' });

        const result = await trigger(helper, 'n1', 'out', {
            file: { action: 'create', path: target, extra: 'preserved', recursive: true },
        });

        assert.ok(fs.existsSync(target));
        assert.equal(result.msg.payload.success, true);
        assert.equal(result.msg.payload.path, target);
        assert.equal(result.msg.file.filetype, undefined);
        assert.equal(result.msg.file.action, 'create');
        assert.equal(result.msg.file.path, target);
        assert.equal(result.msg.file.recursive, true);
        assert.equal(result.msg.file.extra, 'preserved');
    });

    it('deleting a missing directory reports success in the complete result', async function () {
        await load({ action: 'delete', source: work('nope'), property: 'payload' });

        const result = await trigger(helper, 'n1', 'out', {});

        assert.equal(result.msg.payload.success, true);
        assert.equal(result.msg.payload.action, 'delete');
        assert.equal(result.msg.file, undefined);
        assert.equal(lastStatusText(result), 'Deleted nope');
    });

    it('non-recursive delete removes an empty directory', async function () {
        await load({
            action: 'delete',
            source: work('empty'),
            recursive: false,
            property: 'payload',
        });

        const result = await trigger(helper, 'n1', 'out', {}, { settleMs: 50 });

        assert.equal(result.msg.payload.success, true);
        assert.equal(fs.existsSync(work('empty')), false);
        assert.equal(lastStatusText(result), 'Deleted empty');
        assert.deepEqual(result.extra, { outputs: 0, errors: 0 });
    });

    it('legacy: non-recursive delete still removes a plain file', async function () {
        await load({ action: 'delete', source: work('src', 'a.txt'), recursive: false });

        const result = await trigger(helper, 'n1', 'out', {});

        assert.ok(result.msg);
        assert.equal(fs.existsSync(work('src', 'a.txt')), false);
    });

    it('non-recursive delete of a non-empty directory fails with ENOTEMPTY', async function () {
        await load({ action: 'delete', source: work('src'), recursive: false });

        const result = await trigger(helper, 'n1', 'out', {});

        assert.equal(result.err.code, 'ENOTEMPTY');
        assert.equal(lastStatusText(result), 'ENOTEMPTY');
        assert.equal(fs.existsSync(work('src', 'a.txt')), true);
    });

    it('fails with ENOENT when listing a missing directory', async function () {
        await load({ action: 'list', source: work('nope') });

        const result = await trigger(helper, 'n1', 'out', {});

        assert.equal(result.err.code, 'ENOENT');
        assert.equal(lastStatusText(result), 'ENOENT');
    });

    // Legacy: a dynamic request without msg.file.recursive does not create parents either.
    for (const dynamic of [false, true]) {
        it(`fails a nested create with ENOENT when ${dynamic ? 'msg.file' : 'the editor'} leaves recursive off`, async function () {
            const target = work('x', 'y');
            await load(
                dynamic
                    ? { dynamic: true }
                    : { action: 'create', source: target, recursive: false },
            );

            const result = await trigger(
                helper,
                'n1',
                'out',
                dynamic ? { file: { action: 'create', path: target } } : {},
            );

            assert.equal(result.err.code, 'ENOENT');
            assert.equal(fs.existsSync(target), false);
        });
    }

    it('validation errors carry codes but keep the message as status text', async function () {
        await load({ dynamic: true });

        for (const [input, message, code] of [
            [
                { file: { action: 'list' } },
                'Source directory path is missing',
                'DIRECTORY_PATH_MISSING',
            ],
            [{ file: { path: work('src') } }, 'Action is missing', 'ACTION_MISSING'],
            [
                { file: { action: 'rename', path: work('src') } },
                'Unknown action: rename',
                'INVALID_ACTION',
            ],
        ]) {
            const result = await trigger(helper, 'n1', 'out', input);
            assert.equal(result.err.message, message);
            assert.equal(result.err.code, code);
            assert.equal(lastStatusText(result), message);
        }
    });

    it('exposes native codes to Catch nodes', async function () {
        await load({ action: 'list', source: work('nope') }, [
            { id: 'c1', type: 'catch', scope: null, uncaught: false, wires: [['caught']] },
            { id: 'caught', type: 'helper' },
        ]);

        const caught = new Promise((resolve) => helper.getNode('caught').on('input', resolve));
        helper.getNode('n1').receive({ _marker: 'm1' });
        const msg = await caught;

        assert.equal(msg._marker, 'm1');
        assert.equal(msg.error.code, 'ENOENT');
    });
});
