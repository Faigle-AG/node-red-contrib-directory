'use strict';

// Loads a src module whose `fs` is confined to a sandbox directory. While a sandbox is active, each
// call is recorded in `sandbox.calls` as { name, paths, outside }, and a call with a path argument
// outside the sandbox root is rejected (code ESANDBOX) before the real function runs, so a
// "delete /" case never reaches the real filesystem. With no active sandbox, every call fails.
// Mocha, the test helper and Node keep the real fs.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Module = require('node:module');

const TWO_PATHS = new Set(['copyFile', 'cp', 'rename', 'link']);
let sandbox = null;

function pathArgs(name, args) {
    const base = name.replace(/^promises\./, '').replace(/Sync$/, '');
    if (TWO_PATHS.has(base)) return args.slice(0, 2);
    if (base === 'symlink') return args.slice(1, 2);
    return args.slice(0, 1);
}

function confine(name, real) {
    return function (...args) {
        if (!sandbox) throw new Error(`fs.${name} called outside a sandbox`);
        const paths = pathArgs(name, args)
            .filter((p) => typeof p === 'string' || Buffer.isBuffer(p) || p instanceof URL)
            .map((p) => path.resolve(String(p)));
        const outside = paths.some(
            (p) => p !== sandbox.root && !p.startsWith(sandbox.root + path.sep),
        );
        sandbox.calls.push({ name, paths, outside });
        if (outside) {
            const err = new Error(`fs.${name} outside the sandbox: ${paths.join(', ')}`);
            err.code = 'ESANDBOX';
            throw err;
        }
        return real(...args);
    };
}

function confinedModule(real, prefix) {
    return new Proxy(real, {
        get(target, prop) {
            if (prop === 'promises' && !prefix) return confinedPromises;
            const value = Reflect.get(target, prop);
            if (typeof value !== 'function' || !/^[a-z]/.test(String(prop))) return value;
            return confine(`${prefix}${String(prop)}`, value.bind(target));
        },
    });
}

const confinedPromises = confinedModule(fs.promises, 'promises.');
const confinedFs = confinedModule(fs, '');

// Loads src/<file> with require('fs') (and 'fs/promises') returning the confined module.
function loadConfined(file) {
    const filename = path.join(__dirname, '../../src', file);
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

// Creates a fresh directory under os.tmpdir() (its real path) and makes it the active sandbox.
function startSandbox(prefix) {
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
    sandbox = { root, calls: [] };
    return sandbox;
}

// Ends the active sandbox, removes its directory, and returns the calls that were outside it.
function endSandbox() {
    if (!sandbox) return [];
    const outside = sandbox.calls.filter((call) => call.outside);
    fs.rmSync(sandbox.root, { recursive: true, force: true });
    sandbox = null;
    return outside;
}

module.exports = { loadConfined, startSandbox, endSandbox, confinedFs };
