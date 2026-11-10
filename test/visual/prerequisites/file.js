'use strict';

// Editor-only boundary for the documented external file-package prerequisite.
// It must never execute: this server blocks deployment and uses an empty flow.
module.exports = function (RED) {
    for (const type of ['file-write', 'file-transfer']) {
        RED.nodes.registerType(type, function FilePrerequisitePreview() {
            throw new Error(`${type}: editor-only prerequisite facade cannot execute`);
        });
    }
};
