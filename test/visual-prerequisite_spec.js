'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

// These fixtures render documented external helpers, not their implementation.
describe('standalone editor prerequisite boundary', function () {
    it('registers named canvas facades that cannot execute', function () {
        const constructors = new Map();
        require('./visual/prerequisites/file')({
            nodes: { registerType: (type, ctor) => constructors.set(type, ctor) },
        });
        assert.deepEqual([...constructors.keys()], ['file-write', 'file-transfer']);
        for (const ctor of constructors.values()) {
            assert.throws(() => new ctor(), /editor-only prerequisite facade cannot execute/);
        }
        const html = fs.readFileSync(
            path.join(__dirname, 'visual/prerequisites/file.html'),
            'utf8',
        );
        const definitions = new Map();
        vm.runInNewContext(html.match(/<script type="text\/javascript">([\s\S]*?)<\/script>/)[1], {
            RED: { nodes: { registerType: (type, def) => definitions.set(type, def) } },
        });
        assert.deepEqual([...definitions.keys()], [...constructors.keys()]);
        for (const definition of definitions.values()) {
            assert.equal(definition.inputs, 1);
            assert.equal(definition.outputs, 1);
            assert.equal(definition.color, '#DEB887');
            assert.equal(
                definition.label.call({ name: 'Synthetic named helper' }),
                'Synthetic named helper',
            );
        }
        const server = fs.readFileSync(path.join(__dirname, 'visual/server.js'), 'utf8');
        assert.match(server, /nodesDir: path\.join\(__dirname, 'prerequisites'\)/);
        assert.match(server, /safeMode: true/);
    });
});
