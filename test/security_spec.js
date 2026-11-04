'use strict';

// Security audit tests (see SECURITY-AUDIT.md). `[open]` tests assert the desired behavior of an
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
const helper = require('node-red-node-test-helper');
const { trigger } = require('./helpers/harness');
const directoryWatchNode = require('../src/directory-watch.js');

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

function watchFlow(source, depth) {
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
            wires: [['out']],
        },
        { id: 'out', type: 'helper' },
    ];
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
        // Demonstrates SEC-DIR-01: the sidebar help never says that dynamic mode lets msg name any
        // path (the README does).
        it.skip('SEC-DIR-01 [open] the help of every input node warns that msg-supplied paths are not sandboxed', function () {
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

        // Demonstrates SEC-DIR-02: msg { action: 'delete', path: '/', recursive: true } reaches
        // fs.rmSync('/', { recursive: true }); here the confining fs blocks it.
        it.skip('SEC-DIR-02 [open] a recursive delete of the filesystem root is refused before any removal', async function () {
            const root = path.parse(sandbox).root;
            await helper.load(directoryActionNode, actionFlow({ dynamic: true }));
            const result = await trigger(helper, 'n1', 'out', {
                file: { action: 'delete', path: root, recursive: true },
            });
            assert.ok(result.err, 'the request must fail');
            assert.deepEqual(destructiveCallsOn(root), []);
        });

        // Demonstrates SEC-DIR-02: the home directory (a sandbox stand-in via $HOME) is deleted.
        it.skip('SEC-DIR-02 [open] a recursive delete of the home directory is refused', async function () {
            const home = mkTree('home');
            process.env.HOME = home;
            assert.equal(os.homedir(), home);
            await helper.load(directoryActionNode, actionFlow({ dynamic: true }));
            const result = await trigger(helper, 'n1', 'out', {
                file: { action: 'delete', path: home, recursive: true },
            });
            assert.ok(result.err, 'the request must fail');
            assert.ok(fs.existsSync(path.join(home, 'sub', 'nested.txt')), 'home was deleted');
        });

        // Demonstrates SEC-DIR-02: path '.' empties the Node-RED working directory (a sandbox
        // stand-in via process.chdir) before rmSync fails with EINVAL on '.' itself.
        it.skip('SEC-DIR-02 [open] a recursive delete of the working directory is refused', async function () {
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
            assert.deepEqual(fs.readdirSync(cwd).sort(), ['keep.txt', 'sub']);
        });

        // Demonstrates SEC-DIR-02: a dynamic move renames the home directory (sandbox stand-in) away.
        it.skip('SEC-DIR-02 [open] moving the home directory away is refused', async function () {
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

        // Demonstrates SEC-DIR-03: with depth >= 1, chokidar's default followSymlinks reports (and
        // watches) entries of a directory outside the watched root through a symlink.
        it.skip('SEC-DIR-03 [open] directory-watch does not report entries reached through a symlink out of the watched root', async function () {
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
        });

        it('SEC-DIR-07 [guard] directory-watch has no input and its source cannot come from msg', function () {
            assert.equal(directoryWatchNode.TYPES.source.includes('msg'), false);
            const html = fs.readFileSync(path.join(SRC, 'directory-watch.html'), 'utf8');
            assert.match(html, /inputs:\s*0,/);
        });
    });

    describe('command injection', function () {
        it('SEC-DIR-08 [guard] no child_process, eval or shell is used by any node', function () {
            for (const file of fs.readdirSync(SRC).filter((name) => name.endsWith('.js'))) {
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
