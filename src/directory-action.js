// The types each typed field offers in the editor. A configured type outside these fails clearly
// before anything is read or changed.
const TYPES = {
    source: ['msg', 'flow', 'global', 'str', 'jsonata', 'env'],
    property: ['msg', 'flow', 'global'],
};

const ACTIONS = ['create', 'delete', 'list'];

// Default for "Max entries": names returned by a list, entries walked by a recursive delete.
const DEFAULT_MAX_ENTRIES = 100000;

module.exports = function (RED) {
    const fs = require('fs');
    const path = require('path');
    const { extendNode } = require('@faigle/node-red-runtime-utils')(RED);
    const guard = require('./lib/path-guard');
    const { createError } = guard;
    const { targetValue, validateTarget, writeTarget } = require('./lib/output')(RED);

    function DirectoryActionNode(config) {
        RED.nodes.createNode(this, config);

        this.dynamic = config.dynamic;
        this.action = config.action;
        this.source = config.source;
        this.sourceType = config.sourceType || 'str';
        this.property = targetValue(config.property);
        this.propertyType = config.propertyType || 'msg';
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
                // Dynamic mode ignores the static source, so its type is not checked there.
                if (!node.dynamic && !TYPES.source.includes(node.sourceType)) {
                    throw createError(
                        `Source type '${node.sourceType}' is not supported`,
                        'INVALID_CONFIGURATION',
                    );
                }
                validateTarget(node.property, node.propertyType);

                const currentAction = node.dynamic ? msg.file && msg.file.action : node.action;
                const sourceRaw = node.dynamic
                    ? msg.file && msg.file.path
                    : await node.getTypedProperty(node.source, node.sourceType, msg);
                const recursive = node.dynamic ? msg.file && msg.file.recursive : node.recursive;

                // The node may have closed while the source path was read.
                if (closing) return finishClosed();

                if (!sourceRaw)
                    throw createError('Source directory path is missing', 'DIRECTORY_PATH_MISSING');
                if (!currentAction) throw createError('Action is missing', 'ACTION_MISSING');

                // Windows network/device paths are refused; with a base directory the path is
                // resolved against it and must stay inside it. Both before any filesystem access.
                const targetPath = guard.preparePath(sourceRaw, {
                    base: node.baseDir,
                    allowUnc: node.allowUnc,
                });
                const parsed = path.parse(targetPath);

                const file = {
                    filetype: 'directory',
                    action: currentAction,
                    success: true,
                    path: targetPath,
                    dir: parsed.dir,
                    name: parsed.name,
                    base: parsed.base,
                    ext: parsed.ext,
                };

                if (!ACTIONS.includes(currentAction))
                    throw createError(`Unknown action: ${currentAction}`, 'INVALID_ACTION');

                // Symlinks inside the base directory cannot lead out of it.
                if (node.baseDir) await guard.assertRealInBase(fs, node.baseDir, targetPath);
                if (closing) return finishClosed();

                switch (currentAction) {
                    case 'create':
                        await fs.promises.mkdir(targetPath, {
                            recursive: recursive,
                        });
                        if (closing) return finishClosed();
                        await finishAction(`Created ${file.base}`);
                        break;

                    case 'delete':
                        await guard.assertNotProtected(fs, RED, targetPath, 'delete');
                        if (recursive === true) {
                            await guard.assertTreeWithinLimit(
                                fs,
                                targetPath,
                                node.maxEntries,
                                isClosing,
                            );
                        }
                        if (closing) return finishClosed();
                        try {
                            await fs.promises.rm(targetPath, { recursive: recursive, force: true });
                        } catch (err) {
                            // rm cannot remove a directory without recursion; remove it if empty.
                            if (recursive || err.code !== 'ERR_FS_EISDIR') throw err;
                            if (closing) return finishClosed();
                            await fs.promises.rmdir(targetPath);
                        }
                        if (closing) return finishClosed();
                        await finishAction(`Deleted ${file.base}`);
                        break;

                    case 'list': {
                        const files = await guard.listNames(
                            fs,
                            targetPath,
                            node.maxEntries,
                            isClosing,
                        );
                        if (closing || !files) return finishClosed();
                        file.contents = files;
                        await finishAction(`Listed ${files.length} items`);
                        break;
                    }
                }

                async function finishAction(statusText) {
                    if (closing) return finishClosed();
                    await writeTarget(node, node.property, node.propertyType, msg, file, {
                        merge: true,
                        isClosing,
                    });
                    // The node may have closed while the output was written.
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

    RED.nodes.registerType('directory-action', DirectoryActionNode);
};

module.exports.TYPES = TYPES;
