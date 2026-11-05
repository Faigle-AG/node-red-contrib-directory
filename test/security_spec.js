'use strict';

// Security audit tests (see audit/directory-SECURITY-AUDIT.md in the development workspace). `[open]` tests assert the desired behavior of an
// open finding and are pending until the code is fixed; `[guard]` tests pin verified-secure
// behavior. Every filesystem path used here lives in a fresh fs.mkdtemp sandbox under os.tmpdir().
// directory-action and directory-transfer get a confining `fs`: any call whose path argument
// resolves outside the sandbox is recorded and rejected before the real function runs, so the
// "delete /" cases never reach the real filesystem.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Module = require('node:module');
const { EventEmitter } = require('node:events');
const helper = require('node-red-node-test-helper');
const { trigger } = require('./helpers/harness');
const directoryWatchNode = require('../src/directory-watch.js');
const guard = require('../src/lib/path-guard.js');

helper.init(require.resolve('node-red'));

const SRC = path.join(__dirname, '../src');

// --- confining fs -------------------------------------------------------------------------------

const TWO_PATHS = new Set(['copyFile', 'cp', 'rename', 'link']);
const DESTRUCTIVE = new Set(['rm', 'rmdir', 'unlink', 'rename', 'cp', 'copyFile', 'writeFile']);
let jail = null; // { root, calls: [{ name, paths, outside }] }

function baseName(name) {
    return name.replace(/^promises\./, '').replace(/Sync$/, '');
}

function pathArgs(name, args) {
    const base = baseName(name);
    if (TWO_PATHS.has(base)) return args.slice(0, 2);
    if (base === 'symlink') return args.slice(1, 2);
    return args.slice(0, 1);
}

function confine(name, real) {
    const wrapped = function (...args) {
        if (!jail) throw new Error(`fs.${name} called outside a security test`);
        const paths = pathArgs(name, args)
            .filter((p) => typeof p === 'string' || Buffer.isBuffer(p) || p instanceof URL)
            .map((p) => path.resolve(Buffer.isBuffer(p) ? p.toString() : String(p)));
        const outside = paths.some((p) => p !== jail.root && !p.startsWith(jail.root + path.sep));
        jail.calls.push({ name, paths, outside });
        if (outside) {
            const err = new Error(`fs.${name} outside the sandbox: ${paths.join(', ')}`);
            err.code = 'ESANDBOX';
            throw err;
        }
        return real(...args);
    };
    if (typeof real.native === 'function') wrapped.native = confine(`${name}.native`, real.native);
    return wrapped;
}

function confinedModule(real, prefix) {
    return new Proxy(real, {
        get(target, prop) {
            const value = Reflect.get(target, prop);
            if (prop === 'promises' && !prefix) return confinedPromises;
            if (typeof value !== 'function' || !/^[a-z]/.test(String(prop))) return value;
            return confine(`${prefix}${String(prop)}`, value.bind(target));
        },
    });
}

const confinedPromises = confinedModule(fs.promises, 'promises.');
const confinedFs = confinedModule(fs, '');

function loadConfined(file) {
    const filename = require.resolve(file);
    const mod = new Module(filename, module);
    mod.filename = filename;
    const load = Module.createRequire(filename);
    mod.require = (id) => {
        const bare = id.replace(/^node:/, '');
        if (bare === 'fs') return confinedFs;
        if (bare === 'fs/promises') return confinedPromises;
        return load(id);
    };
    mod._compile(fs.readFileSync(filename, 'utf8'), filename);
    return mod.exports;
}

const directoryActionNode = loadConfined('../src/directory-action.js');
const directoryTransferNode = loadConfined('../src/directory-transfer.js');

// Destructive calls the confined nodes attempted on `target` (blocked or not).
function destructiveCallsOn(target) {
    return jail.calls.filter(
        (call) => DESTRUCTIVE.has(baseName(call.name)) && call.paths.includes(target),
    );
}

function helpText(file, type) {
    const html = fs.readFileSync(path.join(SRC, file), 'utf8');
    const match = html.match(
        new RegExp(`<script type="text/markdown" data-help-name="${type}">([\\s\\S]*?)</script>`),
    );
    return match[1];
}

// --- flows --------------------------------------------------------------------------------------

function actionFlow(config) {
    return [
        {
            id: 'n1',
            type: 'directory-action',
            property: 'payload',
            propertyType: 'msg',
            wires: [['out']],
            ...config,
        },
        { id: 'out', type: 'helper' },
    ];
}

function transferFlow(config) {
    return [
        { id: 'n1', type: 'directory-transfer', wires: [['out']], ...config },
        { id: 'out', type: 'helper' },
    ];
}

function watchFlow(source, depth, options = {}) {
    return [
        {
            id: 'n1',
            type: 'directory-watch',
            source,
            sourceType: 'str',
            depth,
            watchAdd: true,
            watchChange: false,
            watchDelete: false,
            filterFiles: true,
            filterDirs: true,
            awaitWriteFinish: false,
            stabilityThreshold: 200,
            ignoreInitial: false,
            ignoredFiles: '',
            ignoredFilesType: 're',
            ...options,
            wires: [['out']],
        },
        { id: 'out', type: 'helper' },
    ];
}

// Runs `fn` while process.platform reports `platform` (for the Windows-only path checks).
async function onPlatform(platform, fn) {
    const descriptor = Object.getOwnPropertyDescriptor(process, 'platform');
    Object.defineProperty(process, 'platform', { ...descriptor, value: platform });
    try {
        return await fn();
    } finally {
        Object.defineProperty(process, 'platform', descriptor);
    }
}

// Collects watch messages until the watcher reports ready ('Listening...'), then a short settle.
function collectUntilReady(settleMs = 400) {
    const node = helper.getNode('n1');
    const out = helper.getNode('out');
    const messages = [];
    const onOutput = (msg) => messages.push(msg);
    out.on('input', onOutput);
    return new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('watcher never became ready')), 5000);
        const onStatus = (call) => {
            if (!call.args[0] || call.args[0].text !== 'Listening...') return;
            node.removeListener('call:status', onStatus);
            clearTimeout(timer);
            setTimeout(() => {
                out.removeListener('input', onOutput);
                resolve(messages);
            }, settleMs);
        };
        node.on('call:status', onStatus);
    });
}

describe('security (directory nodes)', function () {
    this.timeout(10000);

    let sandbox;
    const savedHome = process.env.HOME;
    const savedCwd = process.cwd();

    beforeEach(function (done) {
        sandbox = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'dir-security-')));
        jail = { root: sandbox, calls: [] };
        helper.startServer(done);
    });

    afterEach(function (done) {
        process.env.HOME = savedHome;
        process.chdir(savedCwd);
        helper.unload().then(() =>
            helper.stopServer(() => {
                jail = null;
                fs.rmSync(sandbox, { recursive: true, force: true });
                done();
            }),
        );
    });

    function mkTree(...parts) {
        const dir = path.join(sandbox, ...parts);
        fs.mkdirSync(path.join(dir, 'sub'), { recursive: true });
        fs.writeFileSync(path.join(dir, 'keep.txt'), 'keep');
        fs.writeFileSync(path.join(dir, 'sub', 'nested.txt'), 'nested');
        return dir;
    }

    describe('path traversal', function () {
        // SEC-DIR-01: before the fix the sidebar help never said that dynamic mode lets msg name any
        // path (only the README did).
        it('SEC-DIR-01 [fixed] the help of every input node warns that msg-supplied paths are not sandboxed', function () {
            for (const [file, type] of [
                ['directory-action.html', 'directory-action'],
                ['directory-transfer.html', 'directory-transfer'],
            ]) {
                assert.match(
                    helpText(file, type),
                    /sandbox|untrusted|any (file|path|directory)/i,
                    `${type} help has no warning`,
                );
            }
        });

        // SEC-DIR-02: before the fix msg { action: 'delete', path: '/', recursive: true } reached
        // fs.rmSync('/', { recursive: true }); the confining fs would block and record it.
        it('SEC-DIR-02 [fixed] a recursive delete of the filesystem root is refused before any removal', async function () {
            const root = path.parse(sandbox).root;
            await helper.load(directoryActionNode, actionFlow({ dynamic: true }));
            const result = await trigger(helper, 'n1', 'out', {
                file: { action: 'delete', path: root, recursive: true },
            });
            assert.ok(result.err, 'the request must fail');
            assert.equal(result.err.code, 'PROTECTED_PATH');
            assert.deepEqual(destructiveCallsOn(root), []);
            assert.deepEqual(jail.calls, [], 'the root is refused before any fs call');
        });

        // SEC-DIR-02: before the fix the home directory (a sandbox stand-in via $HOME) was deleted.
        it('SEC-DIR-02 [fixed] a recursive delete of the home directory is refused', async function () {
            const home = mkTree('home');
            process.env.HOME = home;
            assert.equal(os.homedir(), home);
            await helper.load(directoryActionNode, actionFlow({ dynamic: true }));
            const result = await trigger(helper, 'n1', 'out', {
                file: { action: 'delete', path: home, recursive: true },
            });
            assert.ok(result.err, 'the request must fail');
            assert.equal(result.err.code, 'PROTECTED_PATH');
            assert.ok(fs.existsSync(path.join(home, 'sub', 'nested.txt')), 'home was deleted');
        });

        // SEC-DIR-02: before the fix path '.' emptied the Node-RED working directory (a sandbox
        // stand-in via process.chdir) before rmSync failed with EINVAL on '.' itself.
        it('SEC-DIR-02 [fixed] a recursive delete of the working directory is refused', async function () {
            const cwd = mkTree('cwd');
            await helper.load(directoryActionNode, actionFlow({ dynamic: true }));
            let result;
            process.chdir(cwd);
            try {
                result = await trigger(helper, 'n1', 'out', {
                    file: { action: 'delete', path: '.', recursive: true },
                });
            } finally {
                process.chdir(savedCwd);
            }
            assert.ok(result.err, 'the request must fail');
            assert.equal(result.err.code, 'PROTECTED_PATH');
            assert.deepEqual(fs.readdirSync(cwd).sort(), ['keep.txt', 'sub']);
        });

        // SEC-DIR-02: before the fix a dynamic move renamed the home directory (stand-in) away.
        it('SEC-DIR-02 [fixed] moving the home directory away is refused', async function () {
            const home = mkTree('home');
            process.env.HOME = home;
            await helper.load(directoryTransferNode, transferFlow({ dynamic: true }));
            const result = await trigger(helper, 'n1', 'out', {
                file: {
                    action: 'move',
                    source: home,
                    destination: path.join(sandbox, 'elsewhere', 'home'),
                    recursive: true,
                },
            });
            assert.ok(result.err, 'the request must fail');
            assert.equal(result.err.code, 'PROTECTED_PATH');
            assert.ok(fs.existsSync(path.join(home, 'keep.txt')), 'home was moved');
        });

        it('SEC-DIR-07 [guard] dynamic mode uses msg.file.path literally; msg cannot select a typed-input type', async function () {
            const literal = path.join(sandbox, "$env('HOME')");
            await helper.load(directoryActionNode, actionFlow({ dynamic: true }));
            const result = await trigger(helper, 'n1', 'out', {
                file: {
                    action: 'create',
                    path: literal,
                    pathType: 'env',
                    sourceType: 'jsonata',
                    recursive: false,
                },
            });
            assert.ifError(result.err);
            assert.ok(fs.statSync(literal).isDirectory());
            assert.deepEqual(
                jail.calls.filter((call) => call.outside),
                [],
            );
        });

        it('SEC-DIR-07 [guard] a msg-typed source value is used literally, not re-evaluated', async function () {
            const literal = path.join(sandbox, '${HOME}');
            await helper.load(
                directoryActionNode,
                actionFlow({ action: 'create', source: 'payload', sourceType: 'msg' }),
            );
            const result = await trigger(helper, 'n1', 'out', { payload: literal });
            assert.ifError(result.err);
            assert.ok(fs.statSync(literal).isDirectory());
        });

        it('SEC-DIR-07 [guard] a NUL byte in the path is rejected before anything is created', async function () {
            await helper.load(directoryActionNode, actionFlow({ dynamic: true }));
            const result = await trigger(helper, 'n1', 'out', {
                file: {
                    action: 'create',
                    path: path.join(sandbox, 'name\0.suffix'),
                    recursive: true,
                },
            });
            assert.equal(result.err && result.err.code, 'ERR_INVALID_ARG_VALUE');
            assert.deepEqual(fs.readdirSync(sandbox), []);
        });

        it('SEC-DIR-07 [guard] a non-boolean msg.file.recursive (e.g. "false") never enables a recursive delete', async function () {
            const tree = mkTree('data');
            await helper.load(directoryActionNode, actionFlow({ dynamic: true }));
            for (const recursive of ['false', 'true', 1, {}]) {
                const result = await trigger(helper, 'n1', 'out', {
                    file: { action: 'delete', path: tree, recursive },
                });
                assert.equal(result.err && result.err.code, 'ERR_INVALID_ARG_TYPE');
                assert.ok(fs.existsSync(path.join(tree, 'sub', 'nested.txt')));
            }
        });

        it('SEC-DIR-07 [guard] a recursive delete removes a symlink inside the tree, not its target', async function () {
            const outside = mkTree('outside');
            const tree = mkTree('tree');
            fs.symlinkSync('../outside', path.join(tree, 'link'));
            await helper.load(directoryActionNode, actionFlow({ dynamic: true }));
            const result = await trigger(helper, 'n1', 'out', {
                file: { action: 'delete', path: tree, recursive: true },
            });
            assert.ifError(result.err);
            assert.equal(fs.existsSync(tree), false);
            assert.ok(fs.existsSync(path.join(outside, 'sub', 'nested.txt')));
        });

        it('SEC-DIR-07 [guard] deleting a path that is a symlink to a directory removes only the link', async function () {
            const outside = mkTree('outside');
            const link = path.join(sandbox, 'link');
            fs.symlinkSync('outside', link);
            await helper.load(directoryActionNode, actionFlow({ dynamic: true }));
            const result = await trigger(helper, 'n1', 'out', {
                file: { action: 'delete', path: link, recursive: true },
            });
            assert.ifError(result.err);
            assert.throws(() => fs.lstatSync(link), { code: 'ENOENT' });
            assert.ok(fs.existsSync(path.join(outside, 'sub', 'nested.txt')));
        });

        it('SEC-DIR-07 [guard] a recursive copy keeps symlinks as links: no dereference, no loop traversal', async function () {
            mkTree('outside');
            const src = mkTree('src');
            fs.symlinkSync('../outside', path.join(src, 'ext'));
            fs.symlinkSync('..', path.join(src, 'loop'));
            const dst = path.join(sandbox, 'dst');
            await helper.load(directoryTransferNode, transferFlow({ dynamic: true }));
            const result = await trigger(helper, 'n1', 'out', {
                file: { action: 'copy', source: src, destination: dst, recursive: true },
            });
            assert.ifError(result.err);
            assert.ok(fs.lstatSync(path.join(dst, 'ext')).isSymbolicLink());
            assert.ok(fs.lstatSync(path.join(dst, 'loop')).isSymbolicLink());
            assert.deepEqual(fs.readdirSync(dst).sort(), ['ext', 'keep.txt', 'loop', 'sub']);
        });

        it('SEC-DIR-07 [guard] copying a directory into its own subdirectory is rejected', async function () {
            const src = mkTree('src');
            await helper.load(directoryTransferNode, transferFlow({ dynamic: true }));
            const result = await trigger(helper, 'n1', 'out', {
                file: {
                    action: 'copy',
                    source: src,
                    destination: path.join(src, 'sub', 'again'),
                    recursive: true,
                },
            });
            assert.equal(result.err && result.err.code, 'ERR_FS_CP_EINVAL');
            assert.equal(fs.existsSync(path.join(src, 'sub', 'again')), false);
        });

        it('SEC-DIR-07 [guard] msg cannot set the mode of a created directory (no setuid/setgid/sticky bits)', async function () {
            const control = path.join(sandbox, 'control');
            fs.mkdirSync(control);
            const created = path.join(sandbox, 'created');
            await helper.load(directoryActionNode, actionFlow({ dynamic: true }));
            const result = await trigger(helper, 'n1', 'out', {
                file: { action: 'create', path: created, recursive: false, mode: 0o7777 },
            });
            assert.ifError(result.err);
            const mode = fs.statSync(created).mode & 0o7777;
            assert.equal(mode, fs.statSync(control).mode & 0o7777);
            assert.equal(mode & 0o7000, 0);
        });

        it('SEC-DIR-07 [guard] an own "__proto__" key in msg.file does not pollute Object.prototype', async function () {
            const file = JSON.parse(
                `{"action":"create","path":${JSON.stringify(path.join(sandbox, 'p'))},` +
                    '"recursive":false,"__proto__":{"polluted":"yes"}}',
            );
            await helper.load(directoryActionNode, actionFlow({ dynamic: true }));
            const result = await trigger(helper, 'n1', 'out', { file });
            assert.ifError(result.err);
            assert.equal({}.polluted, undefined);
            assert.equal(Object.prototype.polluted, undefined);
        });

        // SEC-DIR-03: before the fix, with depth >= 1, chokidar's default followSymlinks reported
        // (and watched) entries of a directory outside the watched root through a symlink.
        it('SEC-DIR-03 [fixed] directory-watch does not report entries reached through a symlink out of the watched root', async function () {
            const outside = mkTree('outside');
            const watched = path.join(sandbox, 'watched');
            fs.mkdirSync(watched);
            fs.writeFileSync(path.join(watched, 'own.txt'), 'own');
            fs.symlinkSync('../outside', path.join(watched, 'link'));
            await helper.load(directoryWatchNode, watchFlow(watched, 2));
            const messages = await collectUntilReady();
            const paths = messages.map((msg) => msg.file.path);
            assert.ok(paths.includes(path.join(watched, 'own.txt')), 'watcher saw nothing');
            const escaped = paths.filter((p) =>
                p.startsWith(path.join(watched, 'link') + path.sep),
            );
            assert.deepEqual(escaped, [], `reported entries of ${outside}`);
            // The link itself is reported as an entry, with the stats of the link.
            const link = messages.find((msg) => msg.file.path === path.join(watched, 'link'));
            assert.ok(link, 'the link is reported');
            assert.equal(link.file.stats.isSymbolicLink(), true);
        });

        it('SEC-DIR-03 [fixed] a watched root that is itself a symlink to a directory is still watched, under its configured path', async function () {
            const real = mkTree('real');
            const inbox = path.join(sandbox, 'inbox');
            fs.symlinkSync('real', inbox);
            await helper.load(directoryWatchNode, watchFlow(inbox, 1));
            const initial = await collectUntilReady(200);
            const paths = initial.map(
                (msg) => `${msg.file.action} ${msg.file.filetype} ${msg.file.path}`,
            );
            assert.ok(paths.includes(`add file ${path.join(inbox, 'keep.txt')}`), paths.join());
            assert.ok(paths.includes(`add directory ${path.join(inbox, 'sub')}`), paths.join());
            assert.equal(
                initial.some((msg) => msg.file.path.replace(/[\\/]+$/, '') === inbox),
                false,
                'the root itself is not reported',
            );
            assert.ok(initial.every((msg) => msg.file.source === inbox));
            const added = new Promise((resolve, reject) => {
                const timer = setTimeout(() => reject(new Error('no add event for b.txt')), 3000);
                helper.getNode('out').on('input', (msg) => {
                    if (msg.file.path !== path.join(inbox, 'b.txt')) return;
                    clearTimeout(timer);
                    resolve(msg);
                });
            });
            fs.writeFileSync(path.join(real, 'b.txt'), 'b');
            const event = await added;
            assert.equal(event.file.action, 'add');
            assert.equal(event.file.filetype, 'file');
        });

        it('SEC-DIR-07 [guard] directory-watch has no input and its source cannot come from msg', function () {
            assert.equal(directoryWatchNode.TYPES.source.includes('msg'), false);
            const html = fs.readFileSync(path.join(SRC, 'directory-watch.html'), 'utf8');
            assert.match(html, /inputs:\s*0,/);
        });
    });

    describe('base directory (SEC-DIR-01)', function () {
        // A base directory with a tree inside, a sibling tree outside it and a symlink inside the
        // base that leads to the outside tree.
        function layout() {
            const base = mkTree('base');
            const outside = mkTree('outside');
            fs.symlinkSync('../outside', path.join(base, 'escape'));
            return { base, outside };
        }

        function assertOutsideIntact(outside) {
            assert.deepEqual(fs.readdirSync(outside).sort(), ['keep.txt', 'sub']);
            assert.deepEqual(fs.readdirSync(path.join(outside, 'sub')), ['nested.txt']);
        }

        it('SEC-DIR-01 [fixed] relative paths resolve against the base directory', async function () {
            const { base } = layout();
            await helper.load(directoryActionNode, actionFlow({ dynamic: true, baseDir: base }));
            const result = await trigger(helper, 'n1', 'out', {
                file: { action: 'list', path: 'sub' },
            });
            assert.ifError(result.err);
            assert.deepEqual(result.msg.payload.contents, ['nested.txt']);
            assert.equal(result.msg.payload.path, path.join(base, 'sub'));
        });

        it('SEC-DIR-01 [fixed] ".." and absolute paths outside the base directory are refused before any fs call', async function () {
            const { base, outside } = layout();
            await helper.load(directoryActionNode, actionFlow({ dynamic: true, baseDir: base }));
            for (const target of ['..', '../outside', outside, path.join(base, '..'), '/']) {
                for (const action of ['list', 'create', 'delete']) {
                    jail.calls = [];
                    const result = await trigger(helper, 'n1', 'out', {
                        file: { action, path: target, recursive: true },
                    });
                    const label = `${action} ${target}`;
                    assert.equal(result.err && result.err.code, 'PATH_OUTSIDE_BASE', label);
                    assert.deepEqual(jail.calls, [], `${label} touched the filesystem`);
                }
            }
            assertOutsideIntact(outside);
        });

        it('SEC-DIR-01 [fixed] a symlink inside the base directory cannot lead out of it', async function () {
            const { base, outside } = layout();
            await helper.load(directoryActionNode, actionFlow({ dynamic: true, baseDir: base }));
            for (const [action, target] of [
                ['list', 'escape'],
                ['list', 'escape/sub'],
                ['create', 'escape/new'],
                ['create', 'escape/deep/new'],
                ['delete', 'escape/sub'],
                ['delete', 'escape/'],
                ['delete', 'escape'],
            ]) {
                const result = await trigger(helper, 'n1', 'out', {
                    file: { action, path: target, recursive: true },
                });
                assert.equal(
                    result.err && result.err.code,
                    'PATH_OUTSIDE_BASE',
                    `${action} ${target}`,
                );
            }
            assertOutsideIntact(outside);
            assert.deepEqual(destructiveCallsOn(path.join(base, 'escape')), []);
        });

        it('SEC-DIR-01 [fixed] directory-transfer keeps source and destination inside the base directory', async function () {
            const { base, outside } = layout();
            fs.symlinkSync(path.join(outside, 'missing'), path.join(base, 'dangling'));
            await helper.load(
                directoryTransferNode,
                transferFlow({ dynamic: true, baseDir: base }),
            );
            for (const [action, source, destination] of [
                ['copy', outside, 'stolen'],
                ['copy', '../outside', 'stolen'],
                ['copy', 'sub', '../outside/planted'],
                ['copy', 'escape', 'copied'],
                ['copy', 'keep.txt', 'escape/planted.txt'],
                ['copy', 'keep.txt', 'dangling'],
                ['move', 'sub', 'escape/moved'],
                ['move', 'escape/sub', 'stolen'],
            ]) {
                const result = await trigger(helper, 'n1', 'out', {
                    file: { action, source, destination, recursive: true },
                });
                const label = `${action} ${source} -> ${destination}`;
                assert.equal(result.err && result.err.code, 'PATH_OUTSIDE_BASE', label);
            }
            assertOutsideIntact(outside);
            assert.equal(fs.existsSync(path.join(outside, 'missing')), false);
            assert.deepEqual(fs.readdirSync(base).sort(), [
                'dangling',
                'escape',
                'keep.txt',
                'sub',
            ]);
            assert.ok(fs.existsSync(path.join(base, 'sub', 'nested.txt')));
        });

        it('SEC-DIR-01 [fixed] create, list, copy, move and delete inside the base directory still work', async function () {
            const { base } = layout();
            await helper.load(
                [directoryActionNode, directoryTransferNode],
                [
                    ...actionFlow({ dynamic: true, baseDir: base }),
                    {
                        id: 'n2',
                        type: 'directory-transfer',
                        dynamic: true,
                        baseDir: base,
                        wires: [['out']],
                    },
                ],
            );
            const act = (file) => trigger(helper, 'n1', 'out', { file });
            const move = (file) => trigger(helper, 'n2', 'out', { file });
            assert.ifError(
                (await act({ action: 'create', path: 'made/deep', recursive: true })).err,
            );
            const copied = await move({
                action: 'copy',
                source: 'sub',
                destination: 'archive/sub',
                recursive: true,
            });
            assert.ifError(copied.err);
            assert.equal(copied.msg.file.destination, path.join(base, 'archive', 'sub'));
            const moved = await move({
                action: 'move',
                source: 'archive',
                destination: 'moved',
                recursive: true,
            });
            assert.ifError(moved.err);
            const listed = await act({ action: 'list', path: path.join(base, 'moved', 'sub') });
            assert.deepEqual(listed.msg.payload.contents, ['nested.txt']);
            assert.ifError((await act({ action: 'delete', path: 'moved', recursive: true })).err);
            assert.deepEqual(fs.readdirSync(base).sort(), ['escape', 'keep.txt', 'made', 'sub']);
        });

        it('SEC-DIR-01 [fixed] a missing base directory fails every request with BASE_DIR_INVALID', async function () {
            const base = path.join(sandbox, 'missing-base');
            await helper.load(directoryActionNode, actionFlow({ dynamic: true, baseDir: base }));
            const result = await trigger(helper, 'n1', 'out', {
                file: { action: 'create', path: 'x', recursive: true },
            });
            assert.equal(result.err && result.err.code, 'BASE_DIR_INVALID');
            assert.equal(fs.existsSync(base), false);
        });
    });

    describe('protected directories (SEC-DIR-02)', function () {
        it('SEC-DIR-02 [fixed] the Node-RED user directory and the parents of protected directories are refused', async function () {
            const userDir = mkTree('parent', 'userdir');
            helper.settings({ userDir });
            try {
                await helper.load(directoryActionNode, actionFlow({ dynamic: true }));
                for (const target of [
                    userDir,
                    path.join(sandbox, 'parent'),
                    `${userDir}${path.sep}sub${path.sep}..`,
                ]) {
                    const result = await trigger(helper, 'n1', 'out', {
                        file: { action: 'delete', path: target, recursive: true },
                    });
                    assert.equal(result.err && result.err.code, 'PROTECTED_PATH', target);
                }
            } finally {
                helper.settings({ userDir: undefined });
            }
            assert.ok(fs.existsSync(path.join(userDir, 'sub', 'nested.txt')));
        });

        it('SEC-DIR-02 [fixed] symlinked aliases and dot segments cannot bypass the protection', async function () {
            const home = mkTree('home');
            process.env.HOME = home;
            const alias = path.join(sandbox, 'alias');
            fs.symlinkSync('home', alias);
            await helper.load(
                [directoryActionNode, directoryTransferNode],
                [
                    ...actionFlow({ dynamic: true }),
                    { id: 'n2', type: 'directory-transfer', dynamic: true, wires: [['out']] },
                ],
            );
            for (const target of [
                alias,
                alias + path.sep,
                `${home}${path.sep}sub${path.sep}..`,
                path.join(alias, 'sub') + path.sep + '..',
            ]) {
                const result = await trigger(helper, 'n1', 'out', {
                    file: { action: 'delete', path: target, recursive: true },
                });
                assert.equal(result.err && result.err.code, 'PROTECTED_PATH', target);
            }
            const moved = await trigger(helper, 'n2', 'out', {
                file: {
                    action: 'move',
                    source: alias + path.sep,
                    destination: path.join(sandbox, 'away'),
                    recursive: true,
                },
            });
            assert.equal(moved.err && moved.err.code, 'PROTECTED_PATH');
            assert.deepEqual(fs.readdirSync(home).sort(), ['keep.txt', 'sub']);
            assert.ok(fs.existsSync(path.join(home, 'sub', 'nested.txt')));
        });

        it('SEC-DIR-02 [fixed] directories inside a protected directory can still be deleted', async function () {
            const home = mkTree('home');
            process.env.HOME = home;
            await helper.load(directoryActionNode, actionFlow({ dynamic: true }));
            const result = await trigger(helper, 'n1', 'out', {
                file: { action: 'delete', path: path.join(home, 'sub'), recursive: true },
            });
            assert.ifError(result.err);
            assert.deepEqual(fs.readdirSync(home), ['keep.txt']);
        });
    });

    describe('resource limits (SEC-DIR-04)', function () {
        function wideDir(name, count) {
            const dir = path.join(sandbox, name);
            fs.mkdirSync(dir);
            for (let i = 0; i < count; i += 1) fs.writeFileSync(path.join(dir, `f${i}`), '');
            return dir;
        }

        it('SEC-DIR-04 [fixed] list fails with TOO_MANY_ENTRIES above Max entries, and msg cannot raise the limit', async function () {
            const dir = wideDir('wide', 6);
            await helper.load(directoryActionNode, actionFlow({ dynamic: true, maxEntries: 5 }));
            const result = await trigger(helper, 'n1', 'out', {
                file: { action: 'list', path: dir, maxEntries: 0 },
            });
            assert.equal(result.err && result.err.code, 'TOO_MANY_ENTRIES');
            assert.equal(result.msg, undefined);
        });

        it('SEC-DIR-04 [fixed] list returns up to Max entries names, and 0 means no limit', async function () {
            const dir = wideDir('wide', 6);
            for (const maxEntries of [6, 0]) {
                await helper.load(
                    directoryActionNode,
                    actionFlow({ action: 'list', source: dir, maxEntries }),
                );
                const result = await trigger(helper, 'n1', 'out', {});
                assert.ifError(result.err);
                assert.equal(result.msg.payload.contents.length, 6, `maxEntries ${maxEntries}`);
                await helper.unload();
            }
        });

        it('SEC-DIR-04 [fixed] a recursive delete above Max entries is refused before anything is removed', async function () {
            const tree = mkTree('tree'); // tree, keep.txt, sub, sub/nested.txt: 4 entries
            await helper.load(directoryActionNode, actionFlow({ dynamic: true, maxEntries: 3 }));
            const result = await trigger(helper, 'n1', 'out', {
                file: { action: 'delete', path: tree, recursive: true },
            });
            assert.equal(result.err && result.err.code, 'TOO_MANY_ENTRIES');
            assert.ok(fs.existsSync(path.join(tree, 'sub', 'nested.txt')));
            assert.deepEqual(destructiveCallsOn(tree), []);
        });

        it('SEC-DIR-04 [fixed] a recursive copy above Max entries is refused before anything is copied', async function () {
            const src = mkTree('src');
            const dst = path.join(sandbox, 'dst');
            await helper.load(
                directoryTransferNode,
                transferFlow({ dynamic: true, maxEntries: 3 }),
            );
            const result = await trigger(helper, 'n1', 'out', {
                file: { action: 'copy', source: src, destination: dst, recursive: true },
            });
            assert.equal(result.err && result.err.code, 'TOO_MANY_ENTRIES');
            assert.equal(fs.existsSync(dst), false);
            assert.deepEqual(destructiveCallsOn(src), []);
        });

        it('SEC-DIR-04 [fixed] create, list, delete, copy and move use only asynchronous filesystem calls', async function () {
            const src = mkTree('src');
            await helper.load(
                [directoryActionNode, directoryTransferNode],
                [
                    ...actionFlow({ dynamic: true }),
                    { id: 'n2', type: 'directory-transfer', dynamic: true, wires: [['out']] },
                ],
            );
            const steps = [
                ['n1', { action: 'create', path: path.join(sandbox, 'made'), recursive: true }],
                ['n1', { action: 'list', path: src }],
                [
                    'n2',
                    {
                        action: 'copy',
                        source: src,
                        destination: path.join(sandbox, 'copy'),
                        recursive: true,
                    },
                ],
                [
                    'n2',
                    {
                        action: 'move',
                        source: path.join(sandbox, 'copy'),
                        destination: path.join(sandbox, 'moved'),
                        recursive: true,
                    },
                ],
                ['n1', { action: 'delete', path: path.join(sandbox, 'moved'), recursive: true }],
            ];
            for (const [id, file] of steps) {
                const result = await trigger(helper, id, 'out', { file });
                assert.ifError(result.err);
            }
            const names = jail.calls.map((call) => call.name);
            assert.ok(names.includes('promises.cp') && names.includes('promises.rm'), names.join());
            assert.deepEqual(
                names.filter((name) => /Sync$/.test(name)),
                [],
            );
        });

        it('SEC-DIR-04 [fixed] a positive fractional Max entries never rounds down to 0 (no limit)', function () {
            assert.equal(guard.parseLimit(0.5, 100000), 1);
            assert.equal(guard.parseLimit(1e-9, 100000), 1);
            assert.equal(guard.parseLimit(2.7, 100000), 2);
            assert.equal(guard.parseLimit(0, 100000), 0);
            assert.equal(guard.parseLimit('', 100000), 100000);
            assert.equal(guard.parseLimit(-1, 100000), 100000);
        });

        it('SEC-DIR-04 [fixed] Max entries defaults to 100000 for flows saved without it', async function () {
            await helper.load(
                [directoryActionNode, directoryTransferNode],
                [
                    ...actionFlow({ dynamic: true }),
                    { id: 'n2', type: 'directory-transfer', dynamic: true, wires: [['out']] },
                ],
            );
            assert.equal(helper.getNode('n1').maxEntries, 100000);
            assert.equal(helper.getNode('n2').maxEntries, 100000);
        });
    });

    describe('Windows network and device paths (SEC-DIR-05)', function () {
        it('SEC-DIR-05 [fixed] UNC, device-namespace and reserved device paths are classified with Windows rules', function () {
            for (const p of [
                '\\\\server\\share\\x',
                '//server/share/x',
                '\\\\server\\share',
                '\\/server/share',
            ]) {
                assert.equal(guard.windowsPathKind(p), 'unc', p);
            }
            for (const p of [
                '\\\\?\\C:\\data',
                '\\\\.\\pipe\\x',
                '//./PhysicalDrive0',
                '\\\\?\\UNC\\server\\share',
                'C:\\data\\NUL',
                'con',
                'C:\\x\\com1.txt',
                'lpt1 .',
            ]) {
                assert.equal(guard.windowsPathKind(p), 'device', p);
            }
            for (const p of [
                'C:\\data\\in',
                'data\\in',
                '/data/in',
                '\\data\\in',
                'C:/data/in',
                'console',
                'nul-x',
            ]) {
                assert.equal(guard.windowsPathKind(p), null, p);
            }
        });

        it('SEC-DIR-05 [fixed] on win32 they are refused by default, UNC only with the opt-in, and other platforms are unaffected', function () {
            const win = { platform: 'win32' };
            assert.throws(() => guard.assertAllowedWindowsPath('\\\\host\\share', win), {
                code: 'UNC_PATH_NOT_ALLOWED',
            });
            assert.throws(() => guard.preparePath('//host/share/x', win), {
                code: 'UNC_PATH_NOT_ALLOWED',
            });
            assert.doesNotThrow(() =>
                guard.assertAllowedWindowsPath('\\\\host\\share', { ...win, allowUnc: true }),
            );
            assert.throws(
                () => guard.assertAllowedWindowsPath('\\\\.\\pipe\\x', { ...win, allowUnc: true }),
                { code: 'DEVICE_PATH_NOT_ALLOWED' },
            );
            assert.doesNotThrow(() => guard.assertAllowedWindowsPath('C:\\data\\in', win));
            assert.doesNotThrow(() =>
                guard.assertAllowedWindowsPath('\\\\host\\share', { platform: 'linux' }),
            );
        });

        it('SEC-DIR-05 [fixed] the nodes refuse a UNC path before any fs call (win32 simulated)', async function () {
            const src = mkTree('src');
            await helper.load(
                [directoryActionNode, directoryTransferNode],
                [
                    ...actionFlow({ dynamic: true }),
                    { id: 'n2', type: 'directory-transfer', dynamic: true, wires: [['out']] },
                ],
            );
            const results = await onPlatform('win32', async () => [
                await trigger(helper, 'n1', 'out', {
                    file: { action: 'list', path: '\\\\attacker\\share\\x' },
                }),
                await trigger(helper, 'n2', 'out', {
                    file: {
                        action: 'copy',
                        source: src,
                        destination: '//attacker/share/x',
                        recursive: true,
                    },
                }),
            ]);
            for (const result of results) {
                assert.equal(result.err && result.err.code, 'UNC_PATH_NOT_ALLOWED');
            }
            assert.deepEqual(jail.calls, []);
        });
    });

    describe('directory-watch options (SEC-DIR-03, SEC-DIR-06)', function () {
        const chokidarPath = require.resolve('chokidar', { paths: [SRC] });
        let realChokidar;
        let watches;

        beforeEach(function () {
            require(chokidarPath);
            realChokidar = require.cache[chokidarPath].exports;
            watches = [];
            require.cache[chokidarPath].exports = {
                watch: (target, options) => {
                    watches.push({ target, options });
                    const watcher = new EventEmitter();
                    watcher.close = () => Promise.resolve();
                    return watcher;
                },
            };
        });

        afterEach(function () {
            require.cache[chokidarPath].exports = realChokidar;
        });

        it('SEC-DIR-06 [fixed] the dead useFsEvents option is gone; symlinks are not followed and polling keeps its old interval by default', async function () {
            await helper.load(directoryWatchNode, watchFlow(sandbox, 1));
            assert.equal(watches.length, 1);
            const { options } = watches[0];
            assert.equal('useFsEvents' in options, false);
            assert.equal(options.followSymlinks, false);
            assert.equal(options.usePolling, true);
            assert.equal(options.interval, 100);
            assert.equal(options.binaryInterval, 1000);
        });

        it('SEC-DIR-06 [fixed] polling can be switched off or slowed down, and following symlinks is an opt-in', async function () {
            await helper.load(
                directoryWatchNode,
                watchFlow(sandbox, 1, {
                    usePolling: false,
                    pollInterval: 2500,
                    followSymlinks: true,
                }),
            );
            const { options } = watches[0];
            assert.equal(options.followSymlinks, true);
            assert.equal(options.usePolling, false);
            assert.equal(options.interval, 2500);
            assert.equal(options.binaryInterval, 2500);
        });
    });

    describe('directory-watch symlink opt-in (SEC-DIR-03)', function () {
        it('SEC-DIR-03 [fixed] with Follow symlinks enabled, entries behind a symlink are reported (opt-in control)', async function () {
            mkTree('outside');
            const watched = path.join(sandbox, 'watched');
            fs.mkdirSync(watched);
            fs.symlinkSync('../outside', path.join(watched, 'link'));
            await helper.load(directoryWatchNode, watchFlow(watched, 2, { followSymlinks: true }));
            const messages = await collectUntilReady();
            const paths = messages.map((msg) => msg.file.path);
            assert.ok(paths.includes(path.join(watched, 'link', 'keep.txt')), paths.join());
        });
    });

    describe('command injection', function () {
        it('SEC-DIR-08 [guard] no child_process, eval or shell is used by any node', function () {
            // Includes the shared helpers under src/lib.
            const files = fs
                .readdirSync(SRC, { recursive: true })
                .filter((name) => String(name).endsWith('.js'));
            assert.ok(files.includes(path.join('lib', 'path-guard.js')));
            for (const file of files) {
                const source = fs.readFileSync(path.join(SRC, file), 'utf8');
                assert.doesNotMatch(
                    source,
                    /child_process|\bexecSync\b|\bexecFile|\bspawn\b|\bfork\(|\beval\(|new Function|require\(['"]vm['"]\)/,
                    file,
                );
            }
        });

        it('SEC-DIR-08 [guard] shell metacharacters and option-like names are used as literal names', async function () {
            const names = ['$(touch pwned)', 'a;touch pwned', '`touch pwned`', '--recursive'];
            await helper.load(directoryActionNode, actionFlow({ dynamic: true }));
            for (const name of names) {
                const result = await trigger(helper, 'n1', 'out', {
                    file: { action: 'create', path: path.join(sandbox, name), recursive: false },
                });
                assert.ifError(result.err);
            }
            assert.deepEqual(fs.readdirSync(sandbox).sort(), [...names].sort());
        });
    });

    describe('authorization', function () {
        it('SEC-DIR-09 [guard] the nodes register no HTTP admin or HTTP node endpoints', function () {
            const touched = [];
            const recorder = (surface) =>
                new Proxy(
                    {},
                    {
                        get: (target, prop) => () => touched.push(`${surface}.${String(prop)}`),
                    },
                );
            const registered = [];
            const RED = {
                nodes: { registerType: (type) => registered.push(type), createNode() {} },
                util: {},
                httpAdmin: recorder('httpAdmin'),
                httpNode: recorder('httpNode'),
                auth: { needsPermission: () => () => {} },
                settings: {},
            };
            for (const file of fs.readdirSync(SRC).filter((name) => name.endsWith('.js'))) {
                require(path.join(SRC, file))(RED);
                for (const ext of ['.js', '.html']) {
                    const text = fs.readFileSync(
                        path.join(SRC, file.replace(/\.js$/, ext)),
                        'utf8',
                    );
                    assert.doesNotMatch(text, /httpAdmin|httpNode/, file);
                }
            }
            assert.deepEqual(registered.sort(), [
                'directory-action',
                'directory-transfer',
                'directory-watch',
            ]);
            assert.deepEqual(touched, []);
        });
    });
});
