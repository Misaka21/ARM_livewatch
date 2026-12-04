const { test } = require('node:test');
const assert = require('node:assert/strict');
const {
    createWatchNode, DisplayFormat, formatValue, flattenTree, parseWriteWords, scalarTypeFromName,
} = require('../out/model/watchNode');

function node(type, size) {
    return createWatchNode('value', 'value', type, 0x20000000, size, true);
}

test('qualified bool and byte values use their actual scalar interpretation', () => {
    const flag = node('const volatile bool', 1);
    assert.equal(formatValue(flag, 1), '1');
    assert.equal(formatValue(flag, 0), '0');
    assert.deepEqual(parseWriteWords('true', flag), [1]);
    assert.deepEqual(parseWriteWords('0', flag), [0]);
    const byte = node('volatile uint8_t', 1);
    assert.equal(formatValue(byte, 250), '250');
    assert.deepEqual(parseWriteWords('250', byte), [250]);
    const delta = node('const volatile int8_t', 1);
    assert.equal(formatValue(delta, 0xFD), '-3');
    assert.deepEqual(parseWriteWords('-3', delta), [0xFD]);
    delta.displayFormat = DisplayFormat.Decimal;
    assert.equal(formatValue(delta, 0x80), '-128');
});

test('signed and unsigned 64-bit decimal values preserve every bit', () => {
    const wide = node('uint64_t', 8);
    wide.rawHighWord = 0xFFFFFFFF;
    assert.equal(formatValue(wide, 0xFFFFFFFF), '18446744073709551615');
    assert.deepEqual(parseWriteWords('18446744073709551615', wide), [0xFFFFFFFF, 0xFFFFFFFF]);
    const signed = node('int64_t', 8);
    signed.rawHighWord = 0x80000000;
    assert.equal(formatValue(signed, 0), '-9223372036854775808');
    assert.deepEqual(parseWriteWords('-9223372036854775808', signed), [0, 0x80000000]);
    wide.displayFormat = DisplayFormat.Hex;
    assert.equal(formatValue(wide, 0xFFFFFFFF), '0xFFFFFFFFFFFFFFFF');
});

test('decimal editor values are independent of raw display modes and enum labels', () => {
    const signed = node('int8_t', 1);
    signed.rawValue = 0xFD;
    signed.hasRawValue = true;
    signed.displayFormat = DisplayFormat.Hex;
    signed.value = formatValue(signed, signed.rawValue);
    assert.equal(signed.value, '0xFD');
    assert.equal(flattenTree([signed])[0].editValue, '-3');
    const enumeration = node('enum Mode', 1);
    enumeration.scalarType = { kind: 'enum', signed: true };
    enumeration.enumValueNames = { '-1': 'Off', '2': 'On' };
    enumeration.rawValue = 0xFF;
    enumeration.hasRawValue = true;
    enumeration.value = formatValue(enumeration, 0xFF);
    assert.equal(enumeration.value, 'Off (-1)');
    assert.equal(flattenTree([enumeration])[0].editValue, '-1');
    assert.deepEqual(parseWriteWords('-1', enumeration), [0xFF]);
});

test('aggregate/template names are not guessed as scalar pointers or floating-point aliases', () => {
    for (const type of ['Wrapper<int *>', 'Wrapper<float>', 'uint8_t[2]', 'int *[2]', 'Float']) {
        assert.equal(scalarTypeFromName(type), undefined, type);
    }
    for (const type of ['int *', 'int (*)[2]', 'void (*)(int)', 'Wrapper<int *> *']) {
        assert.deepEqual(scalarTypeFromName(type), { kind: 'pointer' }, type);
    }
});

test('integer input requires a complete in-range value for the declared type', () => {
    const byte = node('uint8_t', 1);
    for (const input of ['256', '-1', '1.3', '250garbage', '', '0x100', '0b102']) {
        assert.equal(parseWriteWords(input, byte), null, input);
    }
    for (const input of ['128', '-129', '1e3']) {
        assert.equal(parseWriteWords(input, node('int8_t', 1)), null, input);
    }
    assert.deepEqual(parseWriteWords('0xFF', node('int8_t', 1)), [0xFF]);
    assert.deepEqual(parseWriteWords('-32768', node('int16_t', 2)), [0x8000]);
    assert.deepEqual(parseWriteWords('4294967295', node('uint32_t', 4)), [0xFFFFFFFF]);
    assert.equal(parseWriteWords('18446744073709551616', node('uint64_t', 8)), null);
    assert.equal(parseWriteWords('9223372036854775808', node('int64_t', 8)), null);
    assert.equal(parseWriteWords('2', node('bool', 1)), null);
});
