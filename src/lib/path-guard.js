'use strict';

// Path checks shared by the directory nodes (SEC-DIR-01, -02, -04, -05). Every function that needs
// the filesystem takes the node's own `fs` module as its first argument, so a test that confines a
// node's filesystem also confines these checks. This module never requires 'fs' itself.

const os = require('os');
const path = require('path');

// Codes added to previously uncoded errors keep their message as status text, so Status-node
// consumers see the same text as before.
function createError(message, code) {
    const err = new Error(message);
    err.code = code;
    Object.defineProperty(err, 'statusText', { value: message });
    return err;
}

// True when `child` is `parent` itself or lies below it. Lexical only; `..` segments must already
// be resolved (path.resolve). path.win32.relative compares case-insensitively.
function isWithin(parent, child, pathApi = path) {
    const rel = pathApi.relative(parent, child);
    return (
        rel === '' ||
        (rel !== '..' && !rel.startsWith('..' + pathApi.sep) && !pathApi.isAbsolute(rel))
    );
}

// --- Windows network and device paths (SEC-DIR-05) ----------------------------------------------

// Reserved DOS device names open a device, with or without an extension.
const RESERVED_DEVICE =
    /^(con|prn|aux|nul|conin\$|conout\$|clock\$|com[0-9¹²³]|lpt[0-9¹²³])(\..*)?$/i;

// Classifies a path with Windows rules: 'unc' for \\server\share (also //server/share), 'device'
// for the \\?\ and \\.\ namespaces and reserved device names, otherwise null.
function windowsPathKind(p) {
    if (typeof p !== 'string' || p === '') return null;
    const normalized = path.win32.normalize(p);
    if (/^[\\/]{2}[?.][\\/]/.test(p) || /^\\\\[?.]\\/.test(normalized)) return 'device';
    if (/^[\\/]{2}/.test(p) || normalized.startsWith('\\\\')) return 'unc';
    const base = path.win32.basename(normalized).replace(/[ .]+$/, '');
    if (RESERVED_DEVICE.test(base)) return 'device';
    return null;
}

// On Windows, refuses device paths always and UNC paths unless the author allowed them. A UNC path
// makes Windows open an SMB session to the named host, which can leak the service account's NTLM
// response. Other platforms treat these strings as ordinary names, so nothing is refused there.
function assertAllowedWindowsPath(p, { platform = process.platform, allowUnc = false } = {}) {
    if (platform !== 'win32') return;
    const kind = windowsPathKind(p);
    if (kind === 'device') {
        throw createError(`Windows device paths are not allowed: ${p}`, 'DEVICE_PATH_NOT_ALLOWED');
    }
    if (kind === 'unc' && !allowUnc) {
        throw createError(
            `Windows network (UNC) paths are not allowed: ${p}`,
            'UNC_PATH_NOT_ALLOWED',
        );
    }
}

// --- base directory (SEC-DIR-01) -----------------------------------------------------------------

// The configured base directory as an absolute path, or null when none is set.
function resolveBase(baseDir) {
    if (typeof baseDir !== 'string' || baseDir.trim() === '') return null;
    return path.resolve(baseDir);
}

// Turns a raw path from the configuration or msg into the path the node operates on. Without a
// base directory it is only normalized, as before. With one, a relative path is resolved against
// it and the result must stay inside it (lexical check, before any filesystem access). Windows
// network and device paths are refused first.
function preparePath(raw, { base = null, allowUnc = false, platform = process.platform } = {}) {
    assertAllowedWindowsPath(raw, { platform, allowUnc });
    let result;
    if (base) {
        result = path.resolve(base, raw);
        if (!isWithin(base, result)) {
            throw createError(`Path is outside the base directory: ${raw}`, 'PATH_OUTSIDE_BASE');
        }
    } else {
        result = path.normalize(raw);
    }
    assertAllowedWindowsPath(result, { platform, allowUnc });
    return result;
}

async function lexists(fs, p) {
    try {
        await fs.promises.lstat(p);
        return true;
    } catch {
        return false;
    }
}

// The real location of `p`: the realpath of `p` itself when it exists (a symlink at the last
// component is followed), otherwise the realpath of its nearest existing ancestor with the missing
// part appended. With `strict`, a symlink that exists but cannot be resolved (dangling) is refused:
// whatever is created through it could land anywhere.
async function realLocation(fs, p, { strict = false } = {}) {
    const rest = [];
    let current = path.resolve(p);
    for (;;) {
        try {
            const real = await fs.promises.realpath(current);
            return rest.length ? path.join(real, ...rest) : real;
        } catch (err) {
            if (err.code !== 'ENOENT' && err.code !== 'ENOTDIR') throw err;
            if (strict && err.code === 'ENOENT' && (await lexists(fs, current))) {
                throw createError(
                    `Cannot resolve the symbolic link ${current}`,
                    'PATH_OUTSIDE_BASE',
                );
            }
            const parent = path.dirname(current);
            if (parent === current) throw err;
            rest.unshift(path.basename(current));
            current = parent;
        }
    }
}

// Refuses `p` (already lexically inside `base`) when its real location lies outside the real base
// directory, so symlinks inside the base cannot lead out of it.
async function assertRealInBase(fs, base, p) {
    let realBase;
    try {
        realBase = await fs.promises.realpath(base);
    } catch (err) {
        throw createError(
            `Base directory is not accessible: ${base} (${err.code || err.message})`,
            'BASE_DIR_INVALID',
        );
    }
    const real = await realLocation(fs, p, { strict: true });
    if (!isWithin(realBase, real)) {
        throw createError(`Path is outside the base directory: ${p}`, 'PATH_OUTSIDE_BASE');
    }
    return real;
}

// --- protected directories (SEC-DIR-02) ----------------------------------------------------------

function protectedDirectories(RED) {
    const list = [];
    try {
        list.push(['the home directory', os.homedir()]);
    } catch {
        // No home directory for this account.
    }
    list.push(['the working directory', process.cwd()]);
    try {
        const userDir = RED && RED.settings && RED.settings.userDir;
        if (userDir) list.push(['the Node-RED user directory', userDir]);
    } catch {
        // Settings without a user directory.
    }
    return list
        .filter(([, dir]) => typeof dir === 'string' && dir !== '')
        .map(([label, dir]) => [label, path.resolve(dir)]);
}

// Refuses to delete or move a filesystem or drive root, the home directory, the working directory
// or the Node-RED user directory, or any directory that contains one of them. Both the lexical path
// and its real location are compared with the protected directories and their real locations, so
// `.`, `..` and symlinked aliases cannot bypass the check.
async function assertNotProtected(fs, RED, target, verb) {
    const lexical = path.resolve(target);
    const refuse = (what) => {
        throw createError(
            `Refusing to ${verb} ${target}: it is or contains ${what}`,
            'PROTECTED_PATH',
        );
    };
    const isRoot = (p) => path.parse(p).root === p;
    if (isRoot(lexical)) refuse('the filesystem root');

    const candidates = new Set([lexical]);
    try {
        candidates.add(await realLocation(fs, lexical));
    } catch {
        // Unresolvable: the lexical path is still checked.
    }
    const protectedList = [];
    for (const [label, dir] of protectedDirectories(RED)) {
        protectedList.push([label, dir]);
        try {
            protectedList.push([label, await fs.promises.realpath(dir)]);
        } catch {
            // A protected directory that does not exist (or cannot be resolved) keeps its path.
        }
    }
    for (const candidate of candidates) {
        if (isRoot(candidate)) refuse('the filesystem root');
        for (const [label, dir] of protectedList) {
            if (isWithin(candidate, dir)) refuse(label);
        }
    }
}

// --- limits (SEC-DIR-04) -------------------------------------------------------------------------

// An editor limit: a non-negative number, `0` meaning no limit. A missing or invalid value falls
// back to the default; msg never reaches this. A positive fraction never rounds down to 0.
function parseLimit(value, fallback) {
    if (value === undefined || value === null || String(value).trim() === '') return fallback;
    const number = Number(value);
    if (!Number.isFinite(number) || number < 0) return fallback;
    return number > 0 ? Math.max(1, Math.floor(number)) : 0;
}

function tooMany(limit, p) {
    return createError(
        `More than ${limit} entries in ${p}; raise Max entries or set it to 0 for no limit`,
        'TOO_MANY_ENTRIES',
    );
}

// The names in directory `dir`, read asynchronously in batches, sorted. Fails with TOO_MANY_ENTRIES
// once more than `limit` names are seen (0 = no limit). Returns null when `shouldStop()` turns true.
async function listNames(fs, dir, limit, shouldStop) {
    const names = [];
    const handle = await fs.promises.opendir(dir);
    for await (const entry of handle) {
        if (shouldStop && shouldStop()) return null;
        names.push(entry.name);
        if (limit && names.length > limit) throw tooMany(limit, dir);
    }
    return names.sort();
}

// Counts the entries of the tree at `p`, `p` included, without following symlinks, and fails with
// TOO_MANY_ENTRIES before anything is changed when there are more than `limit` (0 = no limit,
// nothing is walked). A missing or unreadable entry is left for the operation itself to report.
async function assertTreeWithinLimit(fs, p, limit, shouldStop) {
    if (!limit) return;
    let stats;
    try {
        stats = await fs.promises.lstat(p);
    } catch {
        return;
    }
    if (!stats.isDirectory()) return;
    let count = 1;
    const pending = [p];
    while (pending.length) {
        if (shouldStop && shouldStop()) return;
        const dir = pending.pop();
        let handle;
        try {
            handle = await fs.promises.opendir(dir);
        } catch {
            continue;
        }
        for await (const entry of handle) {
            count += 1;
            if (count > limit) throw tooMany(limit, p);
            if (entry.isDirectory()) pending.push(path.join(dir, entry.name));
        }
    }
}

module.exports = {
    createError,
    windowsPathKind,
    assertAllowedWindowsPath,
    resolveBase,
    preparePath,
    assertRealInBase,
    assertNotProtected,
    parseLimit,
    listNames,
    assertTreeWithinLimit,
};
