const { test } = require('node:test');
const assert = require('node:assert/strict');
const net = require('node:net');
const Module = require('node:module');
const { once } = require('node:events');
const { execFileSync, spawnSync } = require('node:child_process');
const { mkdtempSync, writeFileSync, readFileSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const path = require('node:path');
const { DisplayFormat } = require('../out/model/watchNode');

const gcc = process.env.ARM_GCC || 'arm-none-eabi-gcc';
const gdb = process.env.ARM_GDB || 'arm-none-eabi-gdb';
const objcopy = process.env.ARM_OBJCOPY || gcc.replace(/gcc(\.exe)?$/, 'objcopy$1');
const available = [gcc, gdb, objcopy].every(command => spawnSync(command, ['--version']).status === 0);
let settings = {};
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
            return { autoDetectElfPath: async () => ({ path: settings.elfPath }) };
        }
        return originalLoad.call(this, request, parent, isMain);
    };
    ({ LiveWatchService } = require('../out/service/liveWatchService'));
} finally {
    Module._load = originalLoad;
}

for (const endian of ['little', 'big']) {
    test(`real ARM ELF/GDB to simulated OpenOCD: ${endian}-endian scalar reads and writes`, {
        skip: !available, timeout: 60000,
    }, async t => {
        const dir = mkdtempSync(path.join(tmpdir(), 'livewatch-protocol-'));
        t.after(() => rmSync(dir, { recursive: true, force: true }));
        const source = path.join(dir, 'fixture.c');
        const elf = path.join(dir, 'fixture.elf');
        const binary = path.join(dir, 'fixture.bin');
        writeFileSync(source, `
            #include <stdint.h>
            #include <stdbool.h>
            typedef bool Flag;
            typedef uint8_t Byte;
            typedef uint64_t Counter;
            enum Mode { NEGATIVE = -3, POSITIVE = 2 };
            struct __attribute__((packed)) Values {
                volatile Flag enabled;
                volatile Byte count;
                int8_t delta;
                uint16_t half;
                int16_t difference;
                uint32_t word;
                int32_t signedWord;
                Counter total;
                int64_t negative;
                float fraction;
                double precise;
                enum Mode mode;
                Byte samples[2];
            } values = {true, 250, -3, 60000, -1234, 4000000000U, -123456789,
                18446744073709551615ULL, (-9223372036854775807LL - 1),
                1.3f, 1.3, NEGATIVE, {9, 10}};
            Byte *bytePtr = (Byte *)&values.count;
        `);
        const flags = ['-g', '-O0', '-mcpu=cortex-m4', '-mthumb', '-fshort-enums', '-nostdlib',
            '-Wl,-e,0', '-Wl,-Tdata=0x20000000'];
        if (endian === 'big') { flags.push('-mbig-endian'); }
        execFileSync(gcc, [...flags, source, '-o', elf]);
        execFileSync(objcopy, ['-O', 'binary', '-j', '.data', elf, binary]);
        const base = 0x20000000;
        const memory = Buffer.alloc(256);
        readFileSync(binary).copy(memory);
        const expected = Buffer.from(memory);
        const commands = [];
        const sockets = new Set();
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
                    const offset = address - base;
                    let response = '';
                    if (operation === 'ocd_mdw') {
                        assert.equal(address % 4, 0, 'TCL word reads must be aligned');
                        const words = [];
                        for (let i = 0; i < Number(argument); i++) {
                            let value = memory.readUInt32LE(offset + i * 4);
                            if (endian === 'big') { value = memory.readUInt32BE(offset + i * 4); }
                            words.push(value.toString(16).padStart(8, '0'));
                        }
                        response = `${addressText}: ${words.join(' ')}`;
                    } else if (operation === 'ocd_mww') {
                        assert.equal(address % 4, 0, 'TCL word writes must be aligned');
                        if (endian === 'big') { memory.writeUInt32BE(Number(argument), offset); }
                        else { memory.writeUInt32LE(Number(argument), offset); }
                    } else if (operation === 'ocd_mwh') {
                        assert.equal(address % 2, 0, 'TCL halfword writes must be aligned');
                        if (endian === 'big') { memory.writeUInt16BE(Number(argument), offset); }
                        else { memory.writeUInt16LE(Number(argument), offset); }
                    } else if (operation === 'ocd_mwb') {
                        memory.writeUInt8(Number(argument), offset);
                    } else {
                        response = 'invalid command name';
                    }
                    socket.write(response + '\x1a');
                }
            });
        });
        server.listen(0, '127.0.0.1');
        await once(server, 'listening');
        t.after(() => {
            for (const socket of sockets) { socket.destroy(); }
            server.close();
        });
        settings = { elfPath: elf, gdbPath: gdb, openocdHost: '127.0.0.1',
            openocdPort: server.address().port, pollInterval: 200 };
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
        for (const name of ['values', 'values.count', 'bytePtr']) { await service.addWatch(name); }
        assert.equal(events.filter(event => event.type === 'error').length, 0);
        assert.ok(service.getRows().every(row => !row.error));
        t.mock.timers.enable({ apis: ['setInterval'] });
        await service.startWatching();
        const updated = new Promise(resolve => { nextTree = resolve; });
        t.mock.timers.tick(200);
        await updated;
        function row(name) {
            const result = service.getRows().find(value => value.name === name);
            assert.ok(result, name);
            return result;
        }
        for (const [name, value] of Object.entries({ enabled: '1', count: '250', delta: '-3',
            half: '60000', difference: '-1234', word: '4000000000', signedWord: '-123456789',
            total: '18446744073709551615', negative: '-9223372036854775808',
            fraction: '1.3', precise: '1.3', 'values.count': '250', '*bytePtr': '250' })) {
            assert.equal(row(name).value, value, name);
            assert.equal(row(name).editValue, value, name);
        }
        assert.match(row('mode').value, /NEGATIVE \(-3\)$/);
        assert.equal(row('bytePtr').value, String(Number(row('count').address)));
        assert.equal(row('bytePtr').editable, true);
        service.toggleExpand(row('samples').id);
        assert.equal(row('[0]').value, '9');
        assert.equal(row('[1]').value, '10');
        service.togglePause();
        async function write(name, text, method, expectedValue) {
            const field = row(name);
            const offset = Number(field.address) - base;
            let suffix = 'LE';
            if (endian === 'big') { suffix = 'BE'; }
            let writer = method + suffix;
            if (method === 'writeUInt8' || method === 'writeInt8') { writer = method; }
            expected[writer](expectedValue, offset);
            await service.writeValue(field.id, text);
            assert.notEqual(events.at(-1).type, 'error', name);
            assert.deepEqual(memory, expected, `${name}: adjacent bytes must not change`);
        }
        await write('enabled', 'false', 'writeUInt8', 0);
        await write('count', '255', 'writeUInt8', 255);
        await write('delta', '-128', 'writeInt8', -128);
        await write('half', '54321', 'writeUInt16', 54321);
        await write('difference', '-32768', 'writeInt16', -32768);
        await write('word', '4294967295', 'writeUInt32', 0xFFFFFFFF);
        await write('signedWord', '-2147483648', 'writeInt32', -2147483648);
        await write('total', '9007199254740993', 'writeBigUInt64', 9007199254740993n);
        await write('negative', '-9007199254740993', 'writeBigInt64', -9007199254740993n);
        await write('fraction', '2.5', 'writeFloat', 2.5);
        await write('precise', '-1.3', 'writeDouble', -1.3);
        await write('mode', 'POSITIVE', 'writeInt8', 2);
        await write('[1]', '200', 'writeUInt8', 200);
        const newPointer = Number(row('[1]').address);
        await write('bytePtr', String(newPointer), 'writeUInt32', newPointer);
        const writesBefore = commands.filter(command => command.startsWith('ocd_mw')).length;
        await service.writeValue(row('count').id, '256');
        await service.writeValue(row('enabled').id, '2');
        assert.equal(commands.filter(command => command.startsWith('ocd_mw')).length, writesBefore);
        assert.match(events.at(-1).message, /Invalid value/);
        service.setDisplayFormat(row('delta').id, DisplayFormat.Hex);
        assert.equal(row('delta').value, '0x80');
        assert.equal(row('delta').editValue, '-128');
        assert.ok(commands.includes(`ocd_mwb ${row('count').address.toLowerCase()} 0xff`));
        service.togglePause();
        const refreshed = new Promise(resolve => { nextTree = resolve; });
        t.mock.timers.tick(200);
        await refreshed;
        assert.equal(row('*bytePtr').value, '200');
        assert.equal(row('values.count').value, '255');
        assert.equal(row('enabled').value, '0');
        assert.equal(row('total').value, '9007199254740993');
        assert.equal(row('negative').value, '-9007199254740993');
    });
}
