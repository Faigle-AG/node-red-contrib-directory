'use strict';

const path = require('node:path');
const { EventEmitter } = require('node:events');

// Sends one message to a loaded node and resolves with its first outcome:
//   { msg, statuses }          when the wired output node receives a message;
//   { err, errMsg, statuses }  when the node reports node.error(err, msg) / done(err).
// `statuses` holds every node.status() payload seen up to the outcome.
// With `options.settleMs`, it keeps listening that long after the outcome and adds
// `extra: { outputs, errors }`, counting any further sends or errors for the input.
function trigger(helper, nodeId, outputId, input, options = {}) {
    const node = helper.getNode(nodeId);
    const output = outputId ? helper.getNode(outputId) : null;
    const timeout = options.timeout || 1500;
    const statuses = [];
    const extra = { outputs: 0, errors: 0 };
    let result = null;

    return new Promise((resolve, reject) => {
        const onStatus = (call) => {
            if (!result) statuses.push(call.args[0]);
        };
        const onError = (call) => outcome({ err: call.args[0], errMsg: call.args[1] }, 'errors');
        const onOutput = (msg) => outcome({ msg }, 'outputs');
        const timer = setTimeout(() => {
            detach();
            reject(new Error(`No output or error within ${timeout}ms`));
        }, timeout);

        function outcome(value, kind) {
            if (result) {
                extra[kind] += 1;
                return;
            }
            clearTimeout(timer);
            result = { ...value, statuses };
            if (!options.settleMs) {
                detach();
                resolve(result);
                return;
            }
            setTimeout(() => {
                detach();
                resolve({ ...result, extra });
            }, options.settleMs);
        }

        function detach() {
            node.removeListener('call:status', onStatus);
            node.removeListener('call:error', onError);
            if (output) output.removeListener('input', onOutput);
        }

        node.on('call:status', onStatus);
        node.on('call:error', onError);
        if (output) output.on('input', onOutput);
        node.receive(input);
    });
}

// Text of the last status shown before the outcome.
function lastStatusText(result) {
    const last = result.statuses[result.statuses.length - 1];
    return last ? last.text : undefined;
}

// Resolves with the messages a node emits within `ms` (for nodes without an input port).
function collect(helper, outputId, ms) {
    const output = helper.getNode(outputId);
    const messages = [];
    const onOutput = (msg) => messages.push(msg);
    output.on('input', onOutput);
    return new Promise((resolve) =>
        setTimeout(() => {
            output.removeListener('input', onOutput);
            resolve(messages);
        }, ms),
    );
}

function deferred() {
    let resolve, reject;
    const promise = new Promise((a, b) => {
        resolve = a;
        reject = b;
    });
    return { promise, resolve, reject };
}

// Lets awaited continuations and the helper's nextTick call events run.
const settle = () => new Promise((resolve) => setTimeout(resolve, 30));

// Replaces the chokidar module the nodes load with a stub until restore(). Each watch() is recorded
// in `watches` as { target, options, watcher }; the watcher is an EventEmitter the test drives, and
// its close() returns `close()`. With `stub.error` set, watch() throws it.
function stubChokidar(close = () => Promise.resolve()) {
    const file = require.resolve('chokidar', { paths: [path.join(__dirname, '../../src')] });
    require(file);
    const cached = require.cache[file];
    const real = cached.exports;
    const stub = {
        watches: [],
        error: null,
        restore: () => (cached.exports = real),
    };
    cached.exports = {
        watch(target, options) {
            if (stub.error) throw stub.error;
            const watcher = new EventEmitter();
            watcher.close = close;
            stub.watches.push({ target, options, watcher });
            return watcher;
        },
    };
    return stub;
}

module.exports = { trigger, lastStatusText, collect, deferred, settle, stubChokidar };
