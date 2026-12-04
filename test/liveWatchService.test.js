const { test } = require('node:test');
const assert = require('node:assert/strict');
const net = require('node:net');
const Module = require('node:module');
const { once } = require('node:events');
const { createWatchNode, DisplayFormat } = require('../out/model/watchNode');

// Only the editor host and ELF lookup are replaced. Memory traffic uses the real
// OpenOCD adapter against a loopback-only TCL fixture, never a physical device.
test('polling, decimal edits and raw formats round-trip through OpenOCD TCL', { timeout: 10000 }, async t => {
    const base = 0x20000000;
    const memory = Buffer.alloc(128);
    memory.writeUInt32LE(0x3FA66666, 0);
    memory.writeDoubleLE(1.3, 8);
    memory.writeUInt32LE(base + 64, 16);
    memory.writeFloatLE(1.3, 33); // Packed struct field crossing a word boundary.
    memory.writeDoubleLE(1.3, 37);
    memory.writeDoubleLE(1.3, 64);
    const commands = [];
    const sockets = new Set();
    let failAddress;
    const server = net.createServer(socket => {
        sockets.add(socket);
        socket.on('close', () => sockets.delete(socket));
        socket.setEncoding('utf8');
        let buffered = '';
        socket.on('data', data => {
            buffered += data;
            let end;
            while ((end = buffered.indexOf('\x1a')) >= 0) {
                const command = buffered.slice(0, end);
                buffered = buffered.slice(end + 1);
                commands.push(command);
                const [operation, addressText, argument] = command.split(' ');
                const address = Number(addressText);
                if (operation === 'ocd_mdw') {
                    const words = [];
                    for (let i = 0; i < Number(argument); i++) {
                        words.push(memory.readUInt32LE(address - base + i * 4).toString(16).padStart(8, '0'));
                    }
                    socket.write(`${addressText}: ${words.join(' ')}\x1a`);
                } else if (operation === 'ocd_mww') {
                    if (address === failAddress) { socket.destroy(); return; }
                    memory.writeUInt32LE(Number(argument), address - base);
                    socket.write('\x1a');
                } else {
                    socket.write('invalid command name\x1a');
                }
            }
        });
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    t.after(() => {
        for (const socket of sockets) { socket.destroy(); }
        server.close();
    });

    const scalar = createWatchNode('scalar', 'scalar', 'volatile float', base, 4, true);
    const wide = createWatchNode('wide', 'wide', 'double', base + 8, 8, true);
    const pointer = createWatchNode('pointer', 'pointer', 'double *', base + 16, 4, true);
    const target = createWatchNode('*pointer', '*(pointer)', 'double', 0, 8);
    target.pointerDeref = true;
    target.relativeAddress = 0;
    pointer.children.push(target);
    const packed = createWatchNode('packed', 'packed', 'struct Packed', base + 32, 16, true);
    packed.children.push(createWatchNode('f', 'packed.f', 'float', base + 33, 4));
    packed.children.push(createWatchNode('d', 'packed.d', 'double', base + 37, 8));
    const symbols = new Map([scalar, wide, pointer, packed].map(n => [n.name, n]));
    const settings = {
        openocdHost: '127.0.0.1', openocdPort: server.address().port,
        pollInterval: 200, elfPath: 'fixture.elf',
    };
    const originalLoad = Module._load;
    let LiveWatchService;
    try {
        Module._load = function (request, parent, isMain) {
            if (request === 'vscode') {
                return { workspace: {
                    getConfiguration: () => ({ get: (key, fallback) => settings[key] ?? fallback }),
                    onDidChangeConfiguration: () => ({ dispose() {} }),
                } };
            }
            if (request === '../elf/elfAutoDetect') {
                return { autoDetectElfPath: async () => ({ path: 'fixture.elf' }) };
            }
            if (request === '../elf/gdbSymbolResolver') {
                return { GdbSymbolResolver: class {
                    updateConfig() {}
                    async resolve(name) { return structuredClone(symbols.get(name)); }
                } };
            }
            return originalLoad.call(this, request, parent, isMain);
        };
        ({ LiveWatchService } = require('../out/service/liveWatchService'));
    } finally {
        Module._load = originalLoad;
    }
    const service = new LiveWatchService({ workspaceState: {
        get: (_key, fallback) => fallback, update: async () => {},
    } });
    t.after(() => service.dispose());
    const events = [];
    let nextTree;
    service.onEvent(event => {
        events.push(event);
        if (event.type === 'treeUpdate' && nextTree) {
            const resolve = nextTree;
            nextTree = undefined;
            resolve(event.rows);
        }
    });
    for (const name of symbols.keys()) { await service.addWatch(name); }
    t.mock.timers.enable({ apis: ['setInterval'] });
    await service.connect();
    const updated = new Promise(resolve => { nextTree = resolve; });
    t.mock.timers.tick(200);
    const rows = await updated;
    for (const id of ['scalar', 'wide', '*(pointer)', 'packed.f', 'packed.d']) {
        assert.equal(rows.find(row => row.id === id).value, '1.3', id);
    }
    service.togglePause();
    await service.writeValue('scalar', '2.5');
    assert.ok(commands.includes('ocd_mww 0x20000000 0x40200000'));
    assert.equal(service.getRows().find(row => row.id === 'scalar').value, '2.5');
    service.setDisplayFormat('scalar', DisplayFormat.Hex);
    let row = service.getRows().find(row => row.id === 'scalar');
    assert.equal(row.value, '0x40200000');
    assert.equal(row.editValue, '2.5');
    await service.writeValue('scalar', '1.3');
    assert.equal(memory.readUInt32LE(0), 0x3FA66666);
    await service.writeValue('wide', '2.5');
    assert.equal(memory.readDoubleLE(8), 2.5);
    assert.ok(commands.includes('ocd_mww 0x20000008 0x0'));
    assert.ok(commands.includes('ocd_mww 0x2000000c 0x40040000'));
    await service.writeValue('*(pointer)', '-1.3');
    assert.equal(memory.readDoubleLE(64), -1.3);

    const writesBefore = commands.filter(c => c.startsWith('ocd_mww')).length;
    await service.writeValue('scalar', '1.3garbage');
    assert.equal(commands.filter(c => c.startsWith('ocd_mww')).length, writesBefore);
    assert.match(events.at(-1).message, /Invalid value/);

    failAddress = base + 12;
    await service.writeValue('wide', '1.3');
    assert.equal(events.at(-1).errorCode, 'write_failed');
    assert.match(events.at(-1).message, /partially updated/);
    assert.equal(service.getRows().find(row => row.id === 'wide').value, '2.5');
});
