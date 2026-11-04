'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const helper = require('node-red-node-test-helper');
const { exampleFiles, readExample, loadExample } = require('./helpers/examples');

helper.init(require.resolve('node-red'));

describe('published directory examples', function () {
    this.timeout(12000);
    let workDir;
    beforeEach(function (done) {
        workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'directory-examples-'));
        helper.startServer(done);
    });
    afterEach(async function () {
        await helper.unload();
        await new Promise((resolve) => helper.stopServer(resolve));
        fs.rmSync(workDir, { recursive: true, force: true });
    });

    for (const file of exampleFiles()) {
        it(path.relative(path.join(__dirname, '../examples'), file), async function () {
            const flow = readExample(file, workDir);
            const watcher = flow.find((n) => n.type === 'directory-watch');
            // The example explicitly requires the watched folder to exist before deploy.
            if (watcher) fs.mkdirSync(watcher.source, { recursive: true });
            const { click, messages, errors } = await loadExample(flow, [
                require('../src/directory-action'),
                require('../src/directory-transfer'),
                require('../src/directory-watch'),
            ]);
            for (const button of flow.filter((node) => node.type === 'inject')) {
                const outputs = await click(button.id);
                if (watcher) {
                    await new Promise((resolve) => setTimeout(resolve, 1500));
                } else {
                    for (const { value, msg } of outputs) {
                        if (value.contents) assert.deepEqual(value.contents, ['nested']);
                        if (msg.file && ['copy', 'move'].includes(msg.file.action)) {
                            assert.ok(fs.existsSync(path.join(msg.file.destination, 'nested')));
                            assert.equal(
                                fs.existsSync(msg.file.source),
                                msg.file.action === 'copy',
                            );
                        }
                    }
                }
            }
            if (watcher) {
                const events = messages
                    .filter(({ id }) => watcher.wires[0].includes(id))
                    .map(({ value }) => value);
                assert.deepEqual(
                    events.map((event) => event.action),
                    watcher.filterFiles ? ['add', 'change', 'delete'] : ['add', 'delete'],
                );
                assert.ok(
                    events.every(
                        (event) => event.filetype === (watcher.filterFiles ? 'file' : 'directory'),
                    ),
                );
            }
            assert.deepEqual(errors, []);
        });
    }
});
