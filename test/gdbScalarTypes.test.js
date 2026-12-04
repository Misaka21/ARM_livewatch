const { test } = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync, spawnSync } = require('node:child_process');
const { mkdtempSync, writeFileSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const path = require('node:path');
const { GdbSymbolResolver } = require('../out/elf/gdbSymbolResolver');
const { formatValue, parseWriteWords } = require('../out/model/watchNode');

const gcc = process.env.ARM_GCC || 'arm-none-eabi-gcc';
const gdb = process.env.ARM_GDB || 'arm-none-eabi-gdb';
const available = spawnSync(gcc, ['--version']).status === 0 &&
    spawnSync(gdb, ['--version']).status === 0;

for (const signedChar of [false, true]) {
    test(`real ARM GDB resolves bool/integer typedefs, enum widths and char signed=${signedChar}`, {
        skip: !available, timeout: 60000,
    }, async () => {
        const dir = mkdtempSync(path.join(tmpdir(), 'livewatch-scalar-'));
        try {
            const source = path.join(dir, 'fixture.cpp');
            const elf = path.join(dir, 'fixture.elf');
            writeFileSync(source, `
                #include <stdint.h>
                typedef bool Flag;
                typedef uint8_t Byte;
                typedef int16_t Difference;
                typedef uint64_t Counter;
                typedef uint16_t Float; // C/C++ typedef names are case-sensitive, not built-in float.
                volatile Float notFloat = 54321;
                enum class Tiny : uint8_t { Maximum = 250 };
                enum class Small : int8_t { Negative = -3 };
                enum class Wide : uint64_t { Maximum = 18446744073709551615ULL };
                typedef Tiny Mode;
                struct Values {
                    volatile Flag enabled;
                    const volatile Byte count;
                    volatile int8_t delta;
                    Difference difference;
                    Counter total;
                    int64_t negative;
                    char character;
                    Mode mode;
                    Small small;
                    Wide wide;
                } values = {true, 250, -3, -1234, 18446744073709551615ULL,
                    (-9223372036854775807LL - 1), (char)253,
                    Tiny::Maximum, Small::Negative, Wide::Maximum};
                Byte *bytePtr = (Byte *)&values.count;
                Counter *counterPtr = &values.total;
                Counter *counterArray[2] = {&values.total, &values.total};
                template<typename T> struct Wrapper { uint16_t value; };
                Wrapper<int *> wrapped = {123};
            `);
            const flags = ['-g', '-O0', '-mcpu=cortex-m4', '-mthumb', '-nostdlib',
                '-Wl,-e,0', '-Wl,-Tdata=0x20000000'];
            if (signedChar) { flags.push('-fsigned-char'); }
            execFileSync(gcc, [...flags, source, '-o', elf]);
            const resolver = new GdbSymbolResolver(gdb, elf);
            const notFloat = await resolver.resolve('notFloat');
            assert.deepEqual(notFloat.scalarType, { kind: 'integer', signed: false });
            assert.equal(notFloat.size, 2);
            assert.equal(formatValue(notFloat, 54321), '54321');
            const root = await resolver.resolve('values');
            assert.equal(root.error, undefined);
            const fields = new Map(root.children.map(n => [n.name, n]));
            assert.deepEqual(fields.get('enabled').scalarType, { kind: 'boolean' });
            assert.equal(fields.get('enabled').size, 1);
            assert.equal(formatValue(fields.get('enabled'), 1), '1');
            assert.deepEqual(fields.get('count').scalarType, { kind: 'integer', signed: false });
            assert.equal(fields.get('count').size, 1);
            assert.equal(formatValue(fields.get('count'), 250), '250');
            assert.deepEqual(parseWriteWords('250', fields.get('count')), [250]);
            assert.deepEqual(fields.get('delta').scalarType, { kind: 'integer', signed: true });
            assert.equal(formatValue(fields.get('delta'), 0xFD), '-3');
            assert.equal(formatValue(fields.get('difference'), 0xFB2E), '-1234');
            assert.equal(fields.get('total').size, 8);
            fields.get('total').rawHighWord = 0xFFFFFFFF;
            assert.equal(formatValue(fields.get('total'), 0xFFFFFFFF), '18446744073709551615');
            fields.get('negative').rawHighWord = 0x80000000;
            assert.equal(formatValue(fields.get('negative'), 0), '-9223372036854775808');
            assert.equal(fields.get('character').scalarType.signed, signedChar);
            let character = '253';
            if (signedChar) { character = '-3'; }
            assert.equal(formatValue(fields.get('character'), 0xFD), character);
            assert.equal(fields.get('mode').size, 1);
            assert.deepEqual(fields.get('mode').scalarType, { kind: 'enum', signed: false });
            assert.match(formatValue(fields.get('mode'), 250), /Maximum \(250\)$/);
            assert.deepEqual(fields.get('small').scalarType, { kind: 'enum', signed: true });
            assert.match(formatValue(fields.get('small'), 0xFD), /Negative \(-3\)$/);
            fields.get('wide').rawHighWord = 0xFFFFFFFF;
            assert.match(formatValue(fields.get('wide'), 0xFFFFFFFF), /Maximum \(18446744073709551615\)$/);
            const wrapped = await resolver.resolve('wrapped');
            assert.equal(wrapped.scalarType, undefined);
            assert.equal(wrapped.children[0].name, 'value');
            assert.equal(wrapped.children[0].scalarType.kind, 'integer');
            const pointers = await resolver.resolve('counterArray');
            assert.equal(pointers.children.length, 2);
            assert.ok(pointers.children.every(n => n.scalarType.kind === 'pointer'));
            for (const expression of ['bytePtr', 'counterPtr']) {
                const pointer = await resolver.resolve(expression);
                assert.equal(pointer.children[0].pointerCompositePending, false);
                assert.equal(pointer.children[0].scalarType.kind, 'integer');
            }
        } finally {
            rmSync(dir, { recursive: true, force: true });
        }
    });
}
