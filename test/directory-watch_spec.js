'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const helper = require('node-red-node-test-helper');
const directoryWatchNode = require('../src/directory-watch.js');
const { collect } = require('./helpers/harness');

helper.init(require.resolve('node-red'));

describe('directory-watch node', function () {
    this.timeout(10000);
    let watched;

    // Deploys a watcher of `watched` (n1) wired to a helper output node (out).
    function load(options) {
        return helper.load(directoryWatchNode, [
            {
                id: 'n1',
                type: 'directory-watch',
                target: 'file',
                source: watched,
                sourceType: 'str',
                depth: 0,
                watchAdd: true,
                watchChange: false,
                watchDelete: false,
                filterFiles: true,
                filterDirs: false,
                awaitWriteFinish: false,
                stabilityThreshold: 200,
                ignoreInitial: true,
                ignoredFiles: '',
                ignoredFilesType: 're',
                wires: [['out']],
                ...options,
            },
            { id: 'out', type: 'helper' },
        ]);
    }

    // Resolves with the first event message, after `change` ran once the watcher is ready.
    function firstEvent(change) {
        return new Promise((resolve) => {
            helper.getNode('out').once('input', resolve);
            setTimeout(change, 500);
        });
    }

    beforeEach(function (done) {
        watched = fs.mkdtempSync(path.join(os.tmpdir(), 'dir-watch-'));
        helper.startServer(done);
    });

    afterEach(async function () {
        await helper.unload();
        await new Promise((resolve) => helper.stopServer(resolve));
        fs.rmSync(watched, { recursive: true, force: true });
    });

    it('emits an add event for a new file', async function () {
        const target = path.join(watched, 'added.txt');
        await load();

        const { file } = await firstEvent(() => fs.writeFileSync(target, 'added\n'));

        assert.equal(file.action, 'add');
        assert.equal(file.filetype, 'file');
        assert.equal(file.source, watched);
        assert.equal(file.path, target);
        assert.equal(file.base, 'added.txt');
        assert.equal(file.name, 'added');
        assert.equal(file.ext, '.txt');
        assert.notEqual(file.stats, null);
    });

    it('emits a delete event for a removed file', async function () {
        const target = path.join(watched, 'deleted.txt');
        fs.writeFileSync(target, 'delete me\n');
        await load({ watchAdd: false, watchDelete: true });

        const { file } = await firstEvent(() => fs.unlinkSync(target));

        assert.equal(file.action, 'delete');
        assert.equal(file.filetype, 'file');
        assert.equal(file.path, target);
        assert.equal(file.stats, null);
    });

    it('emits an add event for a new directory when Directories is selected', async function () {
        const target = path.join(watched, 'child-dir');
        await load({ depth: 1, filterFiles: false, filterDirs: true });

        const { file } = await firstEvent(() => fs.mkdirSync(target));

        assert.equal(file.action, 'add');
        assert.equal(file.filetype, 'directory');
        assert.equal(file.path, target);
        assert.equal(file.base, 'child-dir');
    });

    it('ignores files whose name matches the ignore pattern', async function () {
        await load({ ignoredFiles: '\\.tmp$' });

        const { file } = await firstEvent(() => {
            fs.writeFileSync(path.join(watched, 'ignored.tmp'), 'ignored\n');
            setTimeout(() => fs.writeFileSync(path.join(watched, 'accepted.txt'), 'ok\n'), 300);
        });

        assert.equal(file.base, 'accepted.txt');
    });

    it('reports an invalid ignore pattern through node.error without watching', async function () {
        fs.writeFileSync(path.join(watched, 'a.txt'), 'a');
        await load({ ignoredFiles: '(', ignoreInitial: false });

        assert.ok(helper.getNode('n1'), 'the node is still created');
        const errors = helper
            .log()
            .args.map((args) => args[0])
            .filter((entry) => entry.id === 'n1' && entry.level === helper.log().ERROR);
        assert.equal(errors.length, 1);
        assert.ok(errors[0].msg instanceof SyntaxError);
        assert.deepEqual(await collect(helper, 'out', 300), [], 'no watcher emits the file');
    });
});
