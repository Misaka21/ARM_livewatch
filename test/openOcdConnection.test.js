const { test } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const Module = require('node:module');

class SocketFixture extends EventEmitter {
    static latest;
    commands = [];
    constructor() { super(); SocketFixture.latest = this; }
    setEncoding() {}
    setTimeout() {}
    connect() {}
    destroy() {}
    write(command) { this.commands.push(command); }
}
const originalLoad = Module._load;
let OpenOcdTclClient;
try {
    Module._load = function (request, parent, isMain) {
        if (request === 'net') { return { Socket: SocketFixture }; }
        return originalLoad.call(this, request, parent, isMain);
    };
    ({ OpenOcdTclClient } = require('../out/transport/openOcdTclClient'));
} finally {
    Module._load = originalLoad;
}

test('disconnect during TCP connection settles the pending connection instead of hanging', async () => {
    const client = new OpenOcdTclClient();
    const opening = client.connect();
    const socket = SocketFixture.latest;
    const cancelled = assert.rejects(opening, /cancelled/);
    client.disconnect();
    socket.emit('close');
    await cancelled;
    assert.equal(client.isConnected, false);
});

test('late events from a closed socket do not disconnect or corrupt a newly opened session', async t => {
    const client = new OpenOcdTclClient();
    t.after(() => client.disconnect());
    const firstOpening = client.connect();
    const first = SocketFixture.latest;
    first.emit('connect');
    await firstOpening;
    client.disconnect();
    const secondOpening = client.connect();
    const second = SocketFixture.latest;
    second.emit('connect');
    await secondOpening;
    const reading = client.readMemory32(0x20000000, 1);
    first.emit('data', 'corrupt old payload\x1a');
    first.emit('error', new Error('late error'));
    first.emit('close');
    assert.equal(client.isConnected, true);
    assert.deepEqual(second.commands, ['ocd_mdw 0x20000000 1\x1a']);
    second.emit('data', '0x20000000: 3fa66666\x1a');
    assert.deepEqual(await reading, [0x3FA66666]);
});
