'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const helper = require('node-red-node-test-helper');
const directoryWatch = require('../src/directory-watch');
const { stubChokidar } = require('./helpers/harness');

helper.init(require.resolve('node-red'));

describe('findings: optional directory-watch event target', function () {
    let root;
    let chokidar;
    beforeEach(function (done) {
        root = fs.mkdtempSync(path.join(os.tmpdir(), 'directory-watch-output-'));
        chokidar = stubChokidar();
        helper.startServer(done);
    });
    afterEach(async function () {
        await helper.unload();
        await new Promise((resolve) => helper.stopServer(resolve));
        chokidar.restore();
        fs.rmSync(root, { recursive: true, force: true });
    });
    async function load(config) {
        await helper.load(directoryWatch, [
            { id: 'flow', type: 'tab' },
            {
                id: 'watch',
                z: 'flow',
                type: 'directory-watch',
                source: root,
                sourceType: 'str',
                filterFiles: true,
                watchAdd: true,
                ignoreInitial: true,
                ...config,
                wires: [['out']],
            },
            { id: 'out', z: 'flow', type: 'helper' },
        ]);
        return helper.getNode('watch');
    }
    function emit() {
        return new Promise((resolve, reject) => {
            const timer = setTimeout(() => reject(new Error('watch output timed out')), 1000);
            helper.getNode('out').once('input', (msg) => {
                clearTimeout(timer);
                resolve(msg);
            });
            // Synthetic chokidar boundary event; no actual file watcher or host-file mutation.
            chokidar.watches[0].watcher.emit('add', path.join(root, 'added.txt'), { size: 3 });
        });
    }
    for (const target of [undefined, '', '  ', null]) {
        it(`${String(target)} target emits a trigger without event data or context writes`, async function () {
            const node = await load({ target, targetType: 'unused-invalid-type' });
            node.setTypedProperty = async () =>
                assert.fail('disabled output must not call the setter');
            const msg = await emit();
            assert.deepEqual(
                Object.keys(msg).filter((key) => key !== '_msgid'),
                [],
            );
        });
    }
    for (const type of ['msg', 'flow', 'global']) {
        it(`routes the complete event only to nested ${type}`, async function () {
            const node = await load({ target: 'events.file', targetType: type });
            const msg = await emit();
            const result =
                type === 'msg' ? msg.events.file : node.context()[type].get('events.file');
            assert.deepEqual(result, {
                action: 'add',
                filetype: 'file',
                source: root,
                path: path.join(root, 'added.txt'),
                dir: root,
                name: 'added',
                base: 'added.txt',
                ext: '.txt',
                stats: { size: 3 },
            });
            assert.equal(msg.file, undefined);
            assert.equal(msg.payload, undefined);
            if (type !== 'msg') assert.equal(msg.events, undefined);
        });
    }
    it('passes a configured zero stability threshold to chokidar', async function () {
        await load({ target: '', awaitWriteFinish: true, stabilityThreshold: 0 });
        assert.equal(chokidar.watches[0].options.awaitWriteFinish.stabilityThreshold, 0);
    });
    it('rejects an active invalid target before starting the watcher', async function () {
        await load({ target: 'result', targetType: 'str' });
        assert.equal(chokidar.watches.length, 0);
        const errors = helper
            .log()
            .args.map(([entry]) => entry)
            .filter((entry) => entry.id === 'watch' && entry.level === helper.log().ERROR);
        assert.equal(errors.length, 1);
        assert.equal(errors[0].msg.code, 'INVALID_CONFIGURATION');
    });
});
