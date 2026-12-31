'use strict';

// Temporary compatibility mitigation for GHSA-42h4-gpjh-8xhf.
// The upstream fix is domutils 4.1.0 (BSD-2-Clause); the linear membership /
// memoized ancestor approach is adapted from that release.
/* Upstream license for adapted algorithm:
Copyright (c) Felix Böhm
All rights reserved.

Redistribution and use in source and binary forms, with or without modification, are permitted provided that the following conditions are met:

Redistributions of source code must retain the above copyright notice, this list of conditions and the following disclaimer.

Redistributions in binary form must reproduce the above copyright notice, this list of conditions and the following disclaimer in the documentation and/or other materials provided with the distribution.

THIS IS PROVIDED BY THE COPYRIGHT HOLDERS AND CONTRIBUTORS "AS IS" AND ANY EXPRESS OR IMPLIED WARRANTIES, INCLUDING, BUT NOT LIMITED TO, THE IMPLIED WARRANTIES OF MERCHANTABILITY AND FITNESS FOR A PARTICULAR PURPOSE ARE DISCLAIMED. IN NO EVENT SHALL THE COPYRIGHT HOLDER OR CONTRIBUTORS BE LIABLE FOR ANY DIRECT, INDIRECT, INCIDENTAL, SPECIAL, EXEMPLARY, OR CONSEQUENTIAL DAMAGES (INCLUDING, BUT NOT LIMITED TO, PROCUREMENT OF SUBSTITUTE GOODS OR SERVICES; LOSS OF USE, DATA, OR PROFITS; OR BUSINESS INTERRUPTION) HOWEVER CAUSED AND ON ANY THEORY OF LIABILITY, WHETHER IN CONTRACT, STRICT LIABILITY, OR TORT (INCLUDING NEGLIGENCE OR OTHERWISE) ARISING IN ANY WAY OUT OF THE USE OF THIS,
EVEN IF ADVISED OF THE POSSIBILITY OF SUCH DAMAGE.

*/
// Do not remove this guard until all installed copies are on a fixed upstream version.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const assert = require('assert');

const beforeHashes = {
  '1.7.0': 'ebfccd56f15d5255be2eae69d6546ad762f94e84675d013fce15f895ccbb0359',
  '2.8.0': 'c8052437433494314dca9200fa06e82d7dc8db264620c107a1ddc2b88b571c20',
};

const body = `function removeSubsets(nodes) {
    if (nodes.length < 2) return nodes;
    var members = new Set(nodes);
    var known = new Map();
    var kept = 0;
    members.forEach(function(node) {
        var ancestor = node.parent;
        while (ancestor && !members.has(ancestor) && !known.has(ancestor)) {
            ancestor = ancestor.parent;
        }
        var contained = !!ancestor && (members.has(ancestor) || known.get(ancestor) === true);
        for (var walked = node.parent; walked && walked !== ancestor; walked = walked.parent) {
            known.set(walked, contained);
        }
        if (!contained) {
            if (nodes[kept] !== node) nodes[kept] = node;
            kept++;
        }
    });
    if (nodes.length !== kept) nodes.length = kept;
    return nodes;
}`;

function sha(buf) {
    return crypto.createHash('sha256').update(buf).digest('hex');
}

function transform(version, text) {
    const pattern = version === '1.7.0'
        ? /exports\.removeSubsets = function\(nodes\) \{[\s\S]*?\n\};/
        : /function removeSubsets\(nodes\) \{[\s\S]*?\n\}(?=\nexports\.removeSubsets = removeSubsets;)/;
    const replaced = text.replace(pattern, version === '1.7.0'
        ? 'exports.removeSubsets = ' + body + ';' : body);
    assert.notStrictEqual(replaced, text, 'Expected function was not found');
    return replaced;
}

const afterHashes = {
    '1.7.0': '7010dd46f06f2c00d4c24fcb7196c5773b4736990ecaaeae2436636e635fcfdc',
    '2.8.0': '81be5a7b40f63fe584b941c07b0c7fc0dac52090acdfdaca39bf9bb5439a54f3',
};

function fixedUpstream(version) {
    const match = /^(\d+)\.(\d+)\.(\d+)$/.exec(version);
    return !!match && (+match[1] > 4 || (+match[1] === 4 && +match[2] >= 1));
}

function locate(root) {
    const result = [];
    function walkModules(dir) {
        if (!fs.existsSync(dir)) return;
        if (fs.lstatSync(dir).isSymbolicLink()) throw new Error('Unexpected linked node_modules: ' + dir);
        for (const item of fs.readdirSync(dir, { withFileTypes: true })) {
            if (item.name[0] === '.') continue;
            const child = path.join(dir, item.name);
            if (item.isSymbolicLink()) {
                if (item.name === 'domutils' || item.name[0] === '@') throw new Error('Unexpected linked package: ' + child);
                continue;
            }
            if (!item.isDirectory()) continue;
            if (item.name[0] === '@') {
                for (const pkg of fs.readdirSync(child, { withFileTypes: true })) {
                    if (pkg.isDirectory()) walkPackage(path.join(child, pkg.name), pkg.name);
                }
            } else walkPackage(child, item.name);
        }
    }
    function walkPackage(dir, name) {
        if (name === 'domutils') result.push(dir);
        walkModules(path.join(dir, 'node_modules'));
    }
    walkModules(root);
    return result;
}

function selfTest(fn) {
    const root = { parent: null };
    const child = { parent: root };
    const other = { parent: null };
    const arr = [child, other, root, child, other];
    assert.strictEqual(fn(arr), arr);
    assert.deepStrictEqual(arr, [other, root]);
    assert.deepStrictEqual(fn([]), []);
    assert.deepStrictEqual(fn([child]), [child]);
}

function run(root, checkOnly) {
    const packages = locate(root);
    if (packages.length === 0) throw new Error('No installed domutils found; check the dependency installation');
    const actions = [];
    for (const dir of packages) {
        const version = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8')).version;
        if (fixedUpstream(version)) continue;
        if (!beforeHashes[version]) throw new Error('Unhandled domutils version: ' + version);
        const f = path.join(dir, 'lib', 'helpers.js');
        if (fs.lstatSync(f).isSymbolicLink()) throw new Error('Unexpected linked helpers file');
        const original = fs.readFileSync(f);
        const hash = sha(original);
        if (hash === afterHashes[version]) continue;
        if (hash !== beforeHashes[version] || checkOnly) {
            throw new Error('Unverified or unpatched domutils ' + version + ': ' + f);
        }
        const patched = transform(version, original.toString('utf8'));
        assert.strictEqual(sha(patched), afterHashes[version], 'Patched file hash mismatch');
        actions.push({ f, patched });
    }
    // Validate every installed copy before modifying any.
    for (const action of actions) {
        const tmp = action.f + '.ghsa-42h4-' + process.pid;
        try {
            fs.writeFileSync(tmp, action.patched, { flag: 'wx', mode: fs.statSync(action.f).mode });
            fs.renameSync(tmp, action.f);
        } finally {
            if (fs.existsSync(tmp)) fs.unlinkSync(tmp);
        }
    }
    for (const dir of packages) {
        const version = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8')).version;
        if (!fixedUpstream(version)) selfTest(require(path.join(dir, 'lib', 'helpers.js')).removeSubsets);
    }
    console.log('domutils mitigation verified: ' + packages.length + ' installed copies (' + actions.length + ' patched)');
}
if (require.main === module) run(path.join(__dirname, '..', 'node_modules'), process.argv.includes('--check'));
module.exports = { transform, run, selfTest };
