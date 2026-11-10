'use strict';

// Test-owned boundary for the separately installed file package used by published examples.
// Exercise the directory/Docling node and actual shipped wiring, without importing a sibling
// repository or pretending to test that package's implementation. All I/O stays in this fixture.
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');

module.exports = function filePrerequisite(root, calls) {
    return function (RED) {
        function FileBoundary(config) {
            RED.nodes.createNode(this, config);
            const node = this;
            let closing = false;
            node.on('close', (done) => {
                closing = true;
                done();
            });
            node.on('input', async (msg, send, done) => {
                try {
                    assert.equal(config.dynamic, false, 'the example helper uses static paths');
                    const deleting = config.type === 'file-transfer';
                    const source = deleting ? config.source : config.target;
                    assert.equal(deleting ? config.sourceType : config.targetType, 'str');
                    const relative = path.relative(root, path.resolve(source));
                    assert.ok(
                        relative && !relative.startsWith('..') && !path.isAbsolute(relative),
                        'fixture-only file path',
                    );
                    if (closing) return done();
                    if (deleting) {
                        assert.equal(config.action, 'delete');
                        await fs.unlink(source);
                    } else {
                        assert.ok(['write', 'append'].includes(config.action));
                        assert.equal(config.dataType, 'msg');
                        const data = RED.util.getMessageProperty(msg, config.data);
                        assert.ok(typeof data === 'string' || Buffer.isBuffer(data));
                        assert.ok(Buffer.byteLength(data) <= 65536, 'bounded synthetic sample');
                        if (config.createDir)
                            await fs.mkdir(path.dirname(source), { recursive: true });
                        if (closing) return done();
                        await fs.writeFile(source, data, {
                            flag: config.action === 'append' ? 'a' : 'w',
                        });
                    }
                    calls.push({ action: config.action, path: source });
                    if (closing) return done();
                    const target = deleting ? config.target : config.output;
                    assert.equal(deleting ? config.targetType : config.outputType, 'msg');
                    if (target)
                        RED.util.setMessageProperty(
                            msg,
                            target,
                            {
                                action: config.action,
                                success: true,
                                filetype: 'file',
                                path: source,
                            },
                            true,
                        );
                    send(msg);
                    done();
                } catch (err) {
                    if (closing) done();
                    else done(err);
                }
            });
        }
        RED.nodes.registerType('file-write', FileBoundary);
        RED.nodes.registerType('file-transfer', FileBoundary);
    };
};
