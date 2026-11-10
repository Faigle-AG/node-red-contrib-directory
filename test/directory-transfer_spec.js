'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const helper = require('node-red-node-test-helper');
const directoryTransferNode = require('../src/directory-transfer.js');
const { trigger, lastStatusText } = require('./helpers/harness');

helper.init(require.resolve('node-red'));

describe('directory-transfer node', function () {
    let workDir;
    const work = (...segments) => path.join(workDir, ...segments);

    // Loads directory-transfer (n1) wired to a helper output node (out).
    function load(config) {
        return helper.load(directoryTransferNode, [
            { id: 'n1', type: 'directory-transfer', target: 'file', wires: [['out']], ...config },
            { id: 'out', type: 'helper' },
        ]);
    }

    beforeEach(function (done) {
        workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dir-transfer-'));
        fs.mkdirSync(work('src', 'sub'), { recursive: true });
        fs.writeFileSync(work('src', 'a.txt'), 'a');
        fs.writeFileSync(work('src', 'sub', 'child.txt'), 'child');
        helper.startServer(done);
    });

    afterEach(async function () {
        await helper.unload();
        await new Promise((resolve) => helper.stopServer(resolve));
        fs.rmSync(workDir, { recursive: true, force: true });
    });

    // A flow saved without source and destination types uses string paths.
    it('copies a directory tree and merges the destination metadata into msg.file', async function () {
        await load({ action: 'copy', source: work('src'), destination: work('copy') });

        const result = await trigger(helper, 'n1', 'out', {});

        assert.ok(fs.existsSync(work('src')));
        assert.equal(fs.readFileSync(work('copy', 'sub', 'child.txt'), 'utf8'), 'child');
        assert.deepEqual(result.msg.file, {
            filetype: 'directory',
            action: 'copy',
            success: true,
            source: work('src'),
            destination: work('copy'),
            path: work('copy'),
            dir: workDir,
            name: 'copy',
            base: 'copy',
            ext: '',
        });
        assert.equal(lastStatusText(result), 'Copied src');
    });

    it('moves a directory', async function () {
        await load({
            action: 'move',
            source: work('src'),
            sourceType: 'str',
            destination: work('moved'),
            destinationType: 'str',
        });

        const result = await trigger(helper, 'n1', 'out', {});

        assert.equal(fs.existsSync(work('src')), false);
        assert.equal(fs.readFileSync(work('moved', 'a.txt'), 'utf8'), 'a');
        assert.equal(result.msg.file.action, 'move');
        assert.equal(result.msg.file.path, work('moved'));
        assert.equal(lastStatusText(result), 'Moved src');
    });

    it('copies from msg.file and keeps its other fields', async function () {
        await load({ dynamic: true });

        const result = await trigger(helper, 'n1', 'out', {
            file: {
                action: 'copy',
                source: work('src'),
                destination: work('copy'),
                recursive: true,
                extra: 'preserved',
            },
        });

        assert.equal(fs.readFileSync(work('copy', 'a.txt'), 'utf8'), 'a');
        assert.equal(result.msg.file.action, 'copy');
        assert.equal(result.msg.file.extra, 'preserved');
    });

    it('legacy: the same source and destination forward the message unchanged', async function () {
        await load({ action: 'copy', source: work('src'), destination: work('src', '.') });

        const result = await trigger(helper, 'n1', 'out', { file: { keep: 1 } });

        assert.deepEqual(result.msg.file, { keep: 1 });
        assert.equal(lastStatusText(result), 'Ignored');
        assert.deepEqual(fs.readdirSync(work('src')).sort(), ['a.txt', 'sub']);
    });

    it('falls back to copy and remove when rename fails with EXDEV', async function () {
        const originalRename = fs.promises.rename;
        fs.promises.rename = async () => {
            const err = new Error('cross-device link not permitted');
            err.code = 'EXDEV';
            throw err;
        };
        try {
            await load({ action: 'move', source: work('src'), destination: work('moved') });

            const result = await trigger(helper, 'n1', 'out', {});

            assert.equal(fs.existsSync(work('src')), false);
            assert.equal(fs.readFileSync(work('moved', 'a.txt'), 'utf8'), 'a');
            assert.equal(lastStatusText(result), 'Moved src');
        } finally {
            fs.promises.rename = originalRename;
        }
    });

    it('rejects an unknown action before creating the destination parent', async function () {
        await load({ action: 'delete', source: work('src'), destination: work('new', 'dst') });

        const result = await trigger(helper, 'n1', 'out', {}, { settleMs: 50 });

        assert.equal(result.err.message, 'Unknown action type: delete');
        assert.equal(result.err.code, 'INVALID_ACTION');
        assert.equal(lastStatusText(result), 'Unknown action type: delete');
        assert.equal(fs.existsSync(work('new')), false);
        assert.deepEqual(result.extra, { outputs: 0, errors: 0 });
    });

    for (const [label, config, code] of [
        ['a non-recursive directory copy', { action: 'copy', recursive: false }, 'ERR_FS_EISDIR'],
        ['a move of a missing source', { action: 'move', missing: true }, 'ENOENT'],
    ]) {
        it(`fails ${label} with ${code}`, async function () {
            await load({
                action: config.action,
                recursive: config.recursive,
                source: work(config.missing ? 'nope' : 'src'),
                destination: work('dst'),
            });

            const result = await trigger(helper, 'n1', 'out', {});

            assert.equal(result.err.code, code);
            if (code === 'ERR_FS_EISDIR') assert.equal(lastStatusText(result), code);
        });
    }

    it('validation errors carry codes and show the message as status', async function () {
        await load({ dynamic: true });

        for (const [file, message, code] of [
            [{ source: 'a', destination: 'b' }, 'Action is missing', 'ACTION_MISSING'],
            [{ action: 'copy', destination: 'b' }, 'Source path is missing', 'SOURCE_PATH_MISSING'],
            [
                { action: 'copy', source: 'a' },
                'Destination path is missing',
                'DESTINATION_PATH_MISSING',
            ],
        ]) {
            const result = await trigger(helper, 'n1', 'out', { file });
            assert.equal(result.err.message, message);
            assert.equal(result.err.code, code);
            assert.equal(lastStatusText(result), message);
        }
    });
});
