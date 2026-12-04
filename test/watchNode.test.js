const { test } = require('node:test');
const assert = require('node:assert/strict');
const {
    DisplayFormat, createWatchNode, flattenTree, formatValue,
    floatingType, parseWriteValue, parseWriteWords,
} = require('../out/model/watchNode');

function node(type = 'float', size = 4) {
    return createWatchNode('value', 'value', type, 0x20000000, size, true);
}

test('qualified float types display and encode decimal values', () => {
    for (const type of ['float', 'volatile float', 'const volatile float', 'float const']) {
        const value = node(type);
        assert.equal(formatValue(value, 0x3FA66666), '1.3');
        assert.deepEqual(parseWriteWords('1.3', value), [0x3FA66666]);
        assert.deepEqual(parseWriteWords('2', value), [0x40000000]);
        assert.deepEqual(parseWriteWords('-1.25e-1', value), [0xBE000000]);
    }
    for (const type of ['float *', 'float[2]', 'struct float_data', 'float &']) {
        assert.equal(floatingType(type), undefined);
    }
});

test('typedef metadata preserves the displayed type while formatting floating values', () => {
    const value = node('float32_t');
    value.floatType = 'float';
    assert.equal(formatValue(value, 0x3FA66666), '1.3');
    assert.deepEqual(parseWriteWords('1.3', value), [0x3FA66666]);
    assert.equal(flattenTree([value])[0].typeName, 'float32_t');
});

test('Float display mode also selects float input for otherwise integer storage', () => {
    const value = node('uint32_t');
    value.displayFormat = DisplayFormat.Float;
    assert.equal(formatValue(value, 0x3FA66666), '1.3');
    assert.deepEqual(parseWriteWords('1.3', value), [0x3FA66666]);
    assert.deepEqual(parseWriteWords('0x3FA66666', value), [0x3FA66666]);
});

test('Hex and Binary retain raw bits, but float edit values stay decimal', () => {
    const value = node();
    value.hasRawValue = true;
    value.rawValue = 0x3FA66666;
    value.displayFormat = DisplayFormat.Hex;
    value.value = formatValue(value, value.rawValue);
    assert.equal(value.value, '0x3FA66666');
    assert.equal(flattenTree([value])[0].editValue, '1.3');
    assert.deepEqual(parseWriteWords('1.3', value), [0x3FA66666]);
    assert.deepEqual(parseWriteWords('0x3FA66666', value), [0x3FA66666]);
    value.displayFormat = DisplayFormat.Binary;
    assert.equal(formatValue(value, value.rawValue), '0b00111111101001100110011001100110');
    assert.deepEqual(parseWriteWords('0b00111111101001100110011001100110', value), [0x3FA66666]);
    value.displayFormat = DisplayFormat.Decimal;
    assert.equal(formatValue(value, value.rawValue), '1.3');
});

test('double uses both words for decimal display, edits and raw formats', () => {
    const value = node('volatile double', 8);
    value.rawValue = 0xCCCCCCCD;
    value.rawHighWord = 0x3FF4CCCC;
    value.hasRawValue = true;
    assert.equal(formatValue(value, value.rawValue), '1.3');
    assert.deepEqual(parseWriteWords('1.3', value), [0xCCCCCCCD, 0x3FF4CCCC]);
    value.displayFormat = DisplayFormat.Hex;
    assert.equal(formatValue(value, value.rawValue), '0x3FF4CCCCCCCCCCCD');
    assert.equal(flattenTree([value])[0].editValue, '1.3');
    assert.deepEqual(parseWriteWords('0x3FF4CCCCCCCCCCCD', value), [0xCCCCCCCD, 0x3FF4CCCC]);
    value.displayFormat = DisplayFormat.Binary;
    assert.equal(formatValue(value, value.rawValue).length, 66);
    assert.deepEqual(parseWriteWords('0x10000000000000000', value), null);
    assert.deepEqual(parseWriteWords('-0', value), [0, 0x80000000]);
});

test('floating input rejects trailing junk and overflow instead of writing a partial number', () => {
    for (const input of ['', '1.3oops', '1,3', '1e', '0xXYZ', '0b102',
        '0x100000000', '0b100000000000000000000000000000000', '1e9999', '3.5e38']) {
        assert.equal(parseWriteValue(input, 'float'), null, input);
    }
    for (const input of ['', '1.3oops', '0xXYZ', '1e9999']) {
        assert.equal(parseWriteWords(input, node('double', 8)), null, input);
    }
    assert.equal(parseWriteValue('  .5  ', 'float'), 0x3F000000);
});

test('special floating values, subnormals and high-precision values round-trip', () => {
    const value = node();
    for (const bits of [0, 0x80000000, 1, 0x007FFFFF, 0x00800000,
        0x3F800001, 0x3EAAAAAB, 0x7F7FFFFF, 0xFF7FFFFF, 0x7F800000, 0xFF800000]) {
        const text = formatValue(value, bits);
        assert.equal(parseWriteValue(text, 'float'), bits, text);
    }
    assert.equal(formatValue(value, 0x7FC00000), 'NaN');
    assert.equal(parseWriteValue('NaN', 'float'), 0x7FC00000);
    assert.equal(parseWriteValue('inf', 'float'), 0x7F800000);
    assert.equal(parseWriteValue('-Infinity', 'float'), 0xFF800000);
});

test('double special values and precise decimals round-trip without losing the high word', () => {
    const value = node('double', 8);
    for (const input of ['1.2345678901234567', '5e-324', '1.7976931348623157e308',
        '-0', 'Infinity', '-Infinity', 'NaN']) {
        const words = parseWriteWords(input, value);
        assert.notEqual(words, null);
        value.rawHighWord = words[1];
        assert.deepEqual(parseWriteWords(formatValue(value, words[0]), value), words, input);
    }
});

test('integers and enums retain semantics; booleans and pointers default to decimal', () => {
    assert.equal(formatValue(node('int32_t'), 0xFFFFFFFF), '-1');
    assert.equal(formatValue(node('int8_t', 1), 0xFF), '-1');
    assert.equal(formatValue(node('int16_t', 2), 0xFFFF), '-1');
    assert.equal(formatValue(node('bool', 1), 1), '1');
    assert.equal(formatValue(node('float *'), 0x20001000), '536875008');
    assert.equal(parseWriteValue('123', 'int'), 123);
    assert.equal(parseWriteValue('true', 'bool'), 1);
    const enumeration = node('enum Mode');
    enumeration.enumValueNames = { 1: 'Active' };
    assert.equal(formatValue(enumeration, 1), 'Active (1)');
});
