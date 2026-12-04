const { test } = require('node:test');
const assert = require('node:assert/strict');
const Module = require('node:module');
const { createWatchNode } = require('../out/model/watchNode');

class OpenOcdFixture {
    static latest;
    attempts = [];
    reads = 0;
    cancelOnDisconnect = true;
    constructor() { OpenOcdFixture.latest = this; }
    connect() {
        return new Promise((resolve, reject) => {
            this.attempts.push({ resolve, reject });
        });
    }
    disconnect() {
        if (this.cancelOnDisconnect) {
            for (const attempt of this.attempts) { attempt.reject(new Error('Connection cancelled')); }
        }
    }
    async readMemory32(_address, count) {
        this.reads++;
        return Array(count).fill(123);
    }
    updateConfig() {}
}

let resolveSymbol = async name => createWatchNode(name, name, 'int', 0x20000000, 4, true);
const originalLoad = Module._load;
let LiveWatchService;
try {
    Module._load = function (request, parent, isMain) {
        if (request === 'vscode') {
            return { workspace: {
                getConfiguration: () => ({ get: (_key, fallback) => fallback }),
                onDidChangeConfiguration: () => ({ dispose() {} }),
            } };
        }
        if (request === '../transport/openOcdTclClient') {
            return { OpenOcdTclClient: OpenOcdFixture };
        }
        if (request === '../elf/elfAutoDetect') {
            return { autoDetectElfPath: async () => ({ path: 'fixture.elf' }) };
        }
        if (request === '../elf/gdbSymbolResolver') {
            return { GdbSymbolResolver: class {
                updateConfig() {}
                async resolve(name) { return resolveSymbol(name); }
            } };
        }
        return originalLoad.call(this, request, parent, isMain);
    };
    ({ LiveWatchService } = require('../out/service/liveWatchService'));
} finally {
    Module._load = originalLoad;
}

function setup(t, saved = []) {
    t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
    const service = new LiveWatchService({ workspaceState: {
        get: () => saved, update: async () => {},
    } });
    const events = [];
    service.onEvent(event => events.push(event));
    t.after(() => service.dispose());
    return { service, client: OpenOcdFixture.latest, events };
}

// All fixture operations use only resolved promises, not wall-clock waits.
async function flushPromises() {
    for (let i = 0; i < 20; i++) { await Promise.resolve(); }
}

test('close stops memory polling and reconnect, preserves watches, and open resumes', async t => {
    const { service, client } = setup(t);
    await service.addWatch('value');
    const opening = service.startWatching();
    client.attempts[0].resolve();
    await opening;
    t.mock.timers.tick(200);
    await flushPromises();
    assert.equal(client.reads, 1);
    assert.equal(service.getRows()[0].value, '123');
    service.togglePause();
    service.stopWatching();
    assert.equal(service.getConnectionState(), 'disconnected');
    t.mock.timers.tick(20000);
    await flushPromises();
    await service.autoConnect();
    assert.equal(client.attempts.length, 1);
    assert.equal(client.reads, 1);
    assert.equal(service.getRows()[0].name, 'value');
    const reopening = service.startWatching();
    client.attempts[1].resolve();
    await reopening;
    assert.equal(service.getConnectionState(), 'connected');
    assert.equal(service.isPaused(), false);
    t.mock.timers.tick(200);
    await flushPromises();
    assert.equal(client.reads, 2);
});

test('closing during connection and immediately reopening cannot revive the old attempt', async t => {
    const { service, client, events } = setup(t);
    const opening = service.startWatching();
    assert.equal(service.getConnectionState(), 'connecting');
    service.stopWatching();
    const reopening = service.startWatching();
    const duplicateOpen = service.startWatching();
    await flushPromises();
    assert.equal(client.attempts.length, 2);
    client.attempts[1].resolve();
    await Promise.all([opening, reopening, duplicateOpen]);
    assert.equal(service.getConnectionState(), 'connected');
    assert.equal(events.filter(e => e.type === 'error').length, 0);
});

test('a late successful connection after close does not start polling or automatic reconnect', async t => {
    const { service, client, events } = setup(t);
    client.cancelOnDisconnect = false;
    await service.addWatch('value');
    const opening = service.startWatching();
    service.stopWatching();
    client.attempts[0].resolve();
    await opening;
    t.mock.timers.tick(20000);
    await flushPromises();
    assert.equal(service.getConnectionState(), 'disconnected');
    assert.equal(client.reads, 0);
    assert.equal(client.attempts.length, 1);
    assert.equal(events.filter(e => e.type === 'error').length, 0);
});

test('close cancels scheduled retries, while open restores automatic reconnect after failures', async t => {
    const { service, client, events } = setup(t);
    const opening = service.startWatching();
    client.attempts[0].reject(new Error('Connection refused'));
    await opening;
    assert.equal(events.at(-1).errorCode, 'connect_failed');
    service.stopWatching();
    t.mock.timers.tick(20000);
    await flushPromises();
    assert.equal(client.attempts.length, 1);
    const reopening = service.startWatching();
    client.attempts[1].reject(new Error('Connection refused'));
    await reopening;
    t.mock.timers.tick(2100);
    await flushPromises();
    assert.equal(client.attempts.length, 3);
    client.attempts[2].resolve();
    await flushPromises();
    assert.equal(service.getConnectionState(), 'connected');
});

test('close during saved-symbol restoration cannot restart polling and reopen restores remaining watches', async t => {
    const { service, client } = setup(t, ['first', 'second']);
    let finishResolution;
    const originalResolve = resolveSymbol;
    resolveSymbol = name => new Promise(resolve => {
        finishResolution = () => resolve(createWatchNode(name, name, 'int', 0x20000000, 4, true));
    });
    t.after(() => { resolveSymbol = originalResolve; });
    const opening = service.startWatching();
    client.attempts[0].resolve();
    await flushPromises();
    assert.equal(typeof finishResolution, 'function');
    service.stopWatching();
    finishResolution();
    await opening;
    t.mock.timers.tick(20000);
    await flushPromises();
    assert.equal(client.reads, 0);
    assert.equal(client.attempts.length, 1);
    resolveSymbol = originalResolve;
    const reopening = service.startWatching();
    client.attempts[1].resolve();
    await reopening;
    assert.deepEqual(service.getRows().map(row => row.name), ['first', 'second']);
});
