const { test } = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync, spawnSync } = require('node:child_process');
const { mkdtempSync, writeFileSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const path = require('node:path');
const { GdbSymbolResolver } = require('../out/elf/gdbSymbolResolver');
const { formatValue } = require('../out/model/watchNode');

const gcc = process.env.ARM_GCC || 'arm-none-eabi-gcc';
const gdb = process.env.ARM_GDB || 'arm-none-eabi-gdb';
const available = spawnSync(gcc, ['--version']).status === 0 &&
    spawnSync(gdb, ['--version']).status === 0;

test('real GDB expands qualified typedefs in scalars, structs, arrays and pointer previews', {
    skip: !available, timeout: 60000,
}, async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'livewatch-float-'));
    try {
        const source = path.join(dir, 'fixture.c');
        const elf = path.join(dir, 'fixture.elf');
        writeFileSync(source, `
            typedef float float32_t;
            typedef double float64_t;
            volatile float32_t scalar = 1.3f;
            float64_t precise = 1.3;
            struct Values {
                volatile float direct;
                float32_t aliased;
                float64_t wide;
                float32_t samples[2];
            } values = {1.3f, 1.3f, 1.3, {1.3f, 2.0f}};
            float32_t *measurePtr = &values.aliased;
        `);
        execFileSync(gcc, ['-g', '-O0', '-mcpu=cortex-m4', '-mthumb', '-nostdlib',
            '-Wl,-e,0', '-Wl,-Tdata=0x20000000', source, '-o', elf]);
        const resolver = new GdbSymbolResolver(gdb, elf);
        const scalar = await resolver.resolve('scalar');
        assert.equal(scalar.error, undefined);
        assert.equal(scalar.floatType, 'float');
        assert.equal(formatValue(scalar, 0x3FA66666), '1.3');
        const precise = await resolver.resolve('precise');
        assert.equal(precise.floatType, 'double');
        assert.equal(precise.size, 8);
        const values = await resolver.resolve('values');
        assert.equal(values.error, undefined);
        assert.equal(values.children.find(n => n.name === 'direct').floatType, 'float');
        assert.equal(values.children.find(n => n.name === 'aliased').floatType, 'float');
        assert.equal(values.children.find(n => n.name === 'wide').floatType, 'double');
        const samples = values.children.find(n => n.name === 'samples');
        assert.equal(samples.children.length, 2);
        assert.ok(samples.children.every(n => n.floatType === 'float'));
        const pointer = await resolver.resolve('measurePtr');
        assert.equal(pointer.floatType, undefined);
        assert.equal(pointer.children[0].floatType, 'float');
        assert.equal(pointer.children[0].size, 4);
        assert.equal(pointer.children[0].pointerCompositePending, false);
    } finally {
        rmSync(dir, { recursive: true, force: true });
    }
});
