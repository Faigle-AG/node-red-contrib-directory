// The types each typed field offers in the editor. A configured type outside these fails clearly
// before anything is read or changed.
const TYPES = {
    source: ['msg', 'flow', 'global', 'str', 'jsonata', 'env'],
    destination: ['msg', 'flow', 'global', 'str', 'jsonata', 'env'],
    target: ['msg', 'flow', 'global'],
};

// Default for "Max entries": entries walked before a recursive copy (or cross-device move) starts.
const DEFAULT_MAX_ENTRIES = 100000;

module.exports = function (RED) {
    const fs = require('fs');
    const path = require('path');
    const { extendNode } = require('@faigle/node-red-runtime-utils')(RED);
    const guard = require('./lib/path-guard');
    const { createError } = guard;
    const { targetValue, validateTarget, writeTarget } = require('./lib/output')(RED);

    function DirectoryTransferNode(config) {
        RED.nodes.createNode(this, config);

        this.dynamic = config.dynamic;
        this.action = config.action;
        this.source = config.source;
        this.sourceType = config.sourceType || 'str';
        this.destination = config.destination;
        this.destinationType = config.destinationType || 'str';
        this.target = targetValue(config.target);
        this.targetType = config.targetType || 'msg';
        this.recursive = config.recursive !== false;
        // Editor-only safety settings; msg cannot change them.
        this.baseDir = guard.resolveBase(config.baseDir);
        this.maxEntries = guard.parseLimit(config.maxEntries, DEFAULT_MAX_ENTRIES);
        this.allowUnc = config.allowUnc === true;

        var node = this;
        extendNode(node);

        // After close, input still in progress starts no new filesystem operation and completes
        // without status, output or error.
        let closing = false;
        node.on('close', function () {
            closing = true;
        });
        const isClosing = () => closing;

        node.on('input', async function (msg, send, done) {
            const finishClosed = () => {
                if (done) done();
            };
            try {
                if (closing) return finishClosed();
                validateTarget(node.target, node.targetType);
                // Dynamic mode ignores the static paths, so their types are not checked there.
                if (!node.dynamic) {
                    for (const field of ['source', 'destination']) {
                        const type = node[`${field}Type`];
                        if (!TYPES[field].includes(type)) {
                            const label = field === 'source' ? 'Source' : 'Destination';
                            throw createError(
                                `${label} type '${type}' is not supported`,
                                'INVALID_CONFIGURATION',
                            );
                        }
                    }
                }

                const currentAction = node.dynamic ? msg.file && msg.file.action : node.action;
                const srcRaw = node.dynamic
                    ? msg.file && msg.file.source
                    : await node.getTypedProperty(node.source, node.sourceType, msg);
                const destRaw = node.dynamic
                    ? msg.file && msg.file.destination
                    : await node.getTypedProperty(node.destination, node.destinationType, msg);
                const recursive = node.dynamic ? msg.file && msg.file.recursive : node.recursive;

                // The node may have closed while the paths were read.
                if (closing) return finishClosed();

                if (!currentAction) throw createError('Action is missing', 'ACTION_MISSING');
                if (!srcRaw) throw createError('Source path is missing', 'SOURCE_PATH_MISSING');
                if (!destRaw)
                    throw createError('Destination path is missing', 'DESTINATION_PATH_MISSING');

                // Windows network/device paths are refused; with a base directory both paths are
                // resolved against it and must stay inside it. Both before any filesystem access.
                const pathOptions = { base: node.baseDir, allowUnc: node.allowUnc };
                const srcPath = guard.preparePath(srcRaw, pathOptions);
                const dstPath = guard.preparePath(destRaw, pathOptions);

                if (srcPath === dstPath) {
                    node.log('Source and Destination path are the same');
                    await finishAction('Ignored');
                    return;
                }

                if (currentAction !== 'copy' && currentAction !== 'move') {
                    throw createError(`Unknown action type: ${currentAction}`, 'INVALID_ACTION');
                }

                // Symlinks inside the base directory cannot lead out of it.
                if (node.baseDir) {
                    await guard.assertRealInBase(fs, node.baseDir, srcPath);
                    await guard.assertRealInBase(fs, node.baseDir, dstPath);
                }
                if (currentAction === 'move') {
                    await guard.assertNotProtected(fs, RED, srcPath, 'move');
                }
                if (closing) return finishClosed();

                if (recursive) await fs.promises.mkdir(path.dirname(dstPath), { recursive: true });

                const parsed = path.parse(dstPath);

                var file = {
                    filetype: 'directory',
                    action: currentAction,
                    success: true,
                    source: srcPath,
                    destination: dstPath,
                    path: dstPath,
                    dir: parsed.dir,
                    name: parsed.name,
                    base: parsed.base,
                    ext: parsed.ext,
                };

                // A recursive copy first counts the source tree against Max entries.
                const copyTree = async () => {
                    if (recursive === true) {
                        await guard.assertTreeWithinLimit(fs, srcPath, node.maxEntries, isClosing);
                    }
                    if (closing) return false;
                    await fs.promises.cp(srcPath, dstPath, { recursive: recursive });
                    return !closing;
                };

                switch (currentAction) {
                    case 'copy':
                        if (!(await copyTree())) return finishClosed();
                        await finishAction(`Copied ${path.basename(srcPath)}`);
                        break;

                    case 'move':
                        if (closing) return finishClosed();
                        try {
                            await fs.promises.rename(srcPath, dstPath);
                        } catch (err) {
                            if (err.code !== 'EXDEV') throw err;
                            // Cross-device: copy, then remove the source. After close the next
                            // step does not start.
                            if (!(await copyTree())) return finishClosed();
                            await fs.promises.rm(srcPath, {
                                recursive: recursive,
                                force: true,
                            });
                        }
                        await finishAction(`Moved ${path.basename(srcPath)}`);
                        break;
                }

                async function finishAction(statusText) {
                    // The operation may have completed after close.
                    if (closing) return finishClosed();
                    if (file) {
                        await writeTarget(node, node.target, node.targetType, msg, file, {
                            merge: true,
                            isClosing,
                        });
                    }
                    if (closing) return finishClosed();
                    node.status.succeeded(statusText);
                    send(msg);
                    if (done) done();
                }
            } catch (err) {
                if (closing) return finishClosed();
                node.status.failed(
                    err.statusText || err.code || err.message || 'Configuration error',
                );
                if (done) done(err);
                else node.error(err, msg);
            }
        });
    }

    RED.nodes.registerType('directory-transfer', DirectoryTransferNode);
};

module.exports.TYPES = TYPES;
