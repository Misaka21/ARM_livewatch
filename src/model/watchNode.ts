/**
 * Display format for watch values
 */
export enum DisplayFormat {
    Auto = 'auto',
    Hex = 'hex',
    Decimal = 'decimal',
    Float = 'float',
    Binary = 'binary',
}

/** Scalar semantics from GDB; byte width remains node.size, never the JS number width. */
export type ScalarType =
    | { kind: 'boolean' }
    | { kind: 'integer' | 'enum'; signed: boolean }
    | { kind: 'pointer' }
    | { kind: 'float' | 'double' };

/**
 * Represents a single node in the watch tree.
 * Root nodes are top-level watched variables.
 * Children are struct fields, array elements, etc.
 */
export interface WatchNode {
    id: string;
    name: string;            // Display name: "kp_", "[0]", etc.
    expression: string;      // Full GDB expression for symbol resolution
    typeName: string;        // Type string: "float", "struct PidConfig", etc.
    address: number;         // Absolute memory address
    size: number;            // Size in bytes
    children: WatchNode[];
    value: string;           // Formatted display value
    rawValue: number;        // Low 32-bit word
    rawHighWord?: number;   // High word for any 64-bit scalar
    scalarType?: ScalarType;
    byteOrder?: 'little' | 'big'; // Target byte order reported by GDB
    floatType?: 'float' | 'double'; // Underlying type resolved from a GDB typedef
    hasRawValue: boolean;    // Raw bits available from a read or acknowledged write
    displayFormat: DisplayFormat;
    expanded: boolean;
    isRoot: boolean;
    changed: boolean;        // Value changed since last poll
    error?: string;          // Error message if resolution failed
    enumValueNames?: Record<string, string>; // key: integer value (string), value: enum label
    pointerDeref?: boolean;  // Synthetic child node for one-level pointer dereference
    pointerDerefDepth?: number; // Auto-deref nesting depth for pointer chains
    pointerCompositePending?: boolean; // Composite pointer deref layout not resolved yet
    relativeAddress?: number; // Offset relative to pointer target base (for dynamic rebasing)
    pointerBaseExpr?: string; // Root pointer expression used to resolve runtime base
    pointerStorageAddress?: number; // Address where pointer value is stored
    pointerBaseType?: string; // Cached pointer type name
}

/**
 * Serializable form sent to the WebView as flattened rows.
 */
export interface ViewRow {
    id: string;
    depth: number;
    name: string;
    value: string;
    address: string;
    typeName: string;
    hasChildren: boolean;
    expanded: boolean;
    changed: boolean;
    isInput: boolean;        // Last row — the add-variable input
    displayFormat: string;
    editValue?: string;      // Plain decimal input, independent of raw display modes/enum labels
    editable?: boolean;
    error?: string;
}

/**
 * Create a new empty WatchNode
 */
export function createWatchNode(
    name: string,
    expression: string,
    typeName: string,
    address: number,
    size: number,
    isRoot: boolean = false,
): WatchNode {
    let id = expression;
    if (isRoot) { id = name; }
    return {
        id,
        name,
        expression,
        typeName,
        address,
        size,
        children: [],
        value: '',
        rawValue: 0,
        hasRawValue: false,
        displayFormat: DisplayFormat.Auto,
        expanded: isRoot,
        isRoot,
        changed: false,
    };
}

/**
 * Flatten a WatchNode tree into ViewRows for the WebView,
 * respecting expanded/collapsed state.
 */
export function flattenTree(nodes: WatchNode[], depth: number = 0): ViewRow[] {
    const rows: ViewRow[] = [];
    for (const node of nodes) {
        let value = node.value;
        if (node.error) { value = `<${node.error}>`; }
        let address = '';
        if (node.address) {
            address = `0x${node.address.toString(16).toUpperCase().padStart(8, '0')}`;
        }
        let editValue: string | undefined;
        if (node.hasRawValue && getScalarType(node)) {
            editValue = formatNumericValue(node, node.rawValue);
        }
        rows.push({
            id: node.id,
            depth,
            name: node.name,
            value,
            address,
            editValue,
            editable: !!getScalarType(node) && node.size > 0 && node.address > 0,
            typeName: node.typeName,
            hasChildren: node.children.length > 0,
            expanded: node.expanded,
            changed: node.changed,
            isInput: false,
            displayFormat: node.displayFormat,
            error: node.error,
        });
        if (node.expanded && node.children.length > 0) {
            rows.push(...flattenTree(node.children, depth + 1));
        }
    }
    return rows;
}

// ── Value Formatting ────────────────────────────────────────────

const buf = new ArrayBuffer(4);
const f32 = new Float32Array(buf);
const u32 = new Uint32Array(buf);
const doubleView = new DataView(new ArrayBuffer(8));

export function normalizeScalarTypeName(typeName: string): string {
    return typeName.replace(/\b(const|volatile|restrict|__restrict|__restrict__)\b/g, ' ')
        .replace(/\s+/g, ' ').trim();
}

export function floatingType(typeName: string): 'float' | 'double' | undefined {
    const type = normalizeScalarTypeName(typeName);
    if (type === 'float' || type === 'double') { return type; }
    return undefined;
}

export function scalarTypeFromName(typeName: string): ScalarType | undefined {
    const type = normalizeScalarTypeName(typeName);
    // A '*' inside a C++ template argument is not a pointer to the whole object.
    let templateDepth = 0;
    let outerType = '';
    for (const character of type) {
        if (character === '<') { templateDepth++; }
        else if (character === '>') { templateDepth = Math.max(0, templateDepth - 1); }
        else if (templateDepth === 0) { outerType += character; }
    }
    if (outerType.includes('[') && !/\(\s*\*[\s*]*\)/.test(outerType)) { return undefined; }
    if (outerType.includes('*')) { return { kind: 'pointer' }; }
    if (type === 'bool' || type === '_Bool') { return { kind: 'boolean' }; }
    const float = floatingType(type);
    if (float) { return { kind: float }; }
    if (/^enum\b/.test(type)) { return { kind: 'enum', signed: true }; }
    const fixed = type.match(/^(u?)int(?:_least|_fast)?(?:8|16|32|64)_t$/);
    if (fixed) { return { kind: 'integer', signed: fixed[1] !== 'u' }; }
    if (type === 'size_t' || type === 'uintptr_t') { return { kind: 'integer', signed: false }; }
    if (type === 'ptrdiff_t' || type === 'intptr_t') { return { kind: 'integer', signed: true }; }
    if (/^(?:char|wchar_t|char8_t|char16_t|char32_t)$/.test(type)) {
        // AAPCS32 defaults; the resolver probes target signedness, including -fsigned-char.
        return { kind: 'integer', signed: false };
    }
    if (/^(?:unsigned|signed|short|long|int|char)(?: (?:unsigned|signed|short|long|int|char))*$/.test(type)) {
        return { kind: 'integer', signed: !type.includes('unsigned') };
    }
    return undefined;
}

export function getScalarType(node: WatchNode): ScalarType | undefined {
    if (node.scalarType) { return node.scalarType; }
    if (node.floatType) { return { kind: node.floatType }; }
    return scalarTypeFromName(node.typeName);
}

export function usesFloatInput(node: WatchNode): boolean {
    const type = getScalarType(node);
    return type?.kind === 'float' || type?.kind === 'double' || node.displayFormat === DisplayFormat.Float;
}

export function isDoubleNode(node: WatchNode): boolean {
    return node.size === 8 && (getScalarType(node)?.kind === 'double' || node.displayFormat === DisplayFormat.Float);
}

export function isWideScalar(node: WatchNode): boolean {
    return node.size === 8 && !!getScalarType(node);
}

function rawBits(node: WatchNode, lowWord: number): bigint | undefined {
    if (![1, 2, 4, 8].includes(node.size)) { return undefined; }
    let bits = BigInt(lowWord >>> 0);
    if (node.size === 8) {
        if (node.rawHighWord === undefined) { return undefined; }
        bits |= BigInt(node.rawHighWord >>> 0) << 32n;
    }
    return BigInt.asUintN(node.size * 8, bits);
}

function formatNumericValue(node: WatchNode, lowWord: number): string {
    if (usesFloatInput(node)) { return formatFloatingValue(node, lowWord); }
    const type = getScalarType(node);
    const bits = rawBits(node, lowWord);
    if (bits === undefined) { return ''; }
    if (type?.kind === 'boolean') {
        if (bits !== 0n) { return '1'; }
        return '0';
    }
    if (type?.kind === 'integer' || type?.kind === 'enum') {
        if (type.signed) { return BigInt.asIntN(node.size * 8, bits).toString(); }
        return bits.toString();
    }
    if (type?.kind === 'pointer') { return bits.toString(); }
    return '<unsupported type>';
}

function formatFloatingValue(node: WatchNode, rawWord: number): string {
    if (isDoubleNode(node)) {
        if (node.rawHighWord === undefined) { return ''; }
        doubleView.setUint32(0, rawWord, true);
        doubleView.setUint32(4, node.rawHighWord, true);
        const value = doubleView.getFloat64(0, true);
        if (Object.is(value, -0)) { return '-0'; }
        return value.toString();
    }
    u32[0] = rawWord;
    const value = f32[0];
    if (Object.is(value, -0)) { return '-0'; }
    if (!Number.isFinite(value)) { return value.toString(); }
    // Shortest decimal that round-trips to float32 (e.g. 1.3, not 1.29999995).
    for (let digits = 1; digits <= 9; digits++) {
        const candidate = Number(value.toPrecision(digits));
        if (Math.fround(candidate) === value) { return candidate.toString(); }
    }
    return value.toString();
}

/**
 * Format target bits using resolved scalar semantics, not the textual TCL radix.
 * rawWord is the low word; 64-bit scalars also require node.rawHighWord.
 */
export function formatValue(node: WatchNode, rawWord: number): string {
    const type = getScalarType(node);
    if (node.children.length > 0 && type?.kind !== 'pointer') { return ''; }
    const bits = rawBits(node, rawWord);
    if (bits === undefined) { return ''; }
    if (node.displayFormat === DisplayFormat.Hex) {
        return '0x' + bits.toString(16).toUpperCase().padStart(node.size * 2, '0');
    }
    if (node.displayFormat === DisplayFormat.Binary) {
        return '0b' + bits.toString(2).padStart(node.size * 8, '0');
    }
    const value = formatNumericValue(node, rawWord);
    if (node.displayFormat === DisplayFormat.Auto && type?.kind === 'enum') {
        const label = node.enumValueNames?.[value];
        if (label) { return `${label} (${value})`; }
    }
    return value;
}

/**
 * Parse a user-entered string into a raw 32-bit value suitable for writing back.
 * Supports: "15.0" (float), "0x1234" (hex), "123" (decimal), "true"/"false".
 */
export function parseWriteValue(
    input: string, typeName: string, displayFormat: DisplayFormat = DisplayFormat.Auto,
): number | null {
    const type = normalizeScalarTypeName(typeName);
    let size = 4;
    if (/^(?:signed char|unsigned char|char|bool|_Bool|u?int8_t|char8_t)$/.test(type)) { size = 1; }
    else if (/short|u?int16_t|char16_t/.test(type)) { size = 2; }
    else if (/long long|double|u?int64_t/.test(type)) { size = 8; }
    const node = createWatchNode('', '', typeName, 0, size);
    node.displayFormat = displayFormat;
    const words = parseWriteWords(input, node);
    if (!words || words.length !== 1) { return null; }
    return words[0];
}

function parseFloatingInput(input: string): number | null {
    if (/^[+-]?nan$/i.test(input)) { return NaN; }
    if (/^[+]?inf(?:inity)?$/i.test(input)) { return Infinity; }
    if (/^-inf(?:inity)?$/i.test(input)) { return -Infinity; }
    if (!/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/i.test(input)) { return null; }
    const value = Number(input);
    if (!Number.isFinite(value)) { return null; }
    return value;
}

/** Encode UI input to raw words, low word first; memory byte order is handled by the service. */
export function parseWriteWords(input: string, node: WatchNode): number[] | null {
    const type = getScalarType(node);
    if (!type || ![1, 2, 4, 8].includes(node.size)) { return null; }
    const width = node.size * 8;
    let s = input.trim();
    if (type.kind === 'boolean') {
        if (/^true$/i.test(s)) { s = '1'; }
        else if (/^false$/i.test(s)) { s = '0'; }
    }
    if (type.kind === 'enum' && node.enumValueNames) {
        const entry = Object.entries(node.enumValueNames).find(([, name]) => name === s);
        if (entry) { s = entry[0]; }
    }
    let bits: bigint;
    if (/^0x[0-9a-f]+$|^0b[01]+$/i.test(s)) {
        bits = BigInt(s);
        if (bits >= (1n << BigInt(width))) { return null; }
    } else if (usesFloatInput(node)) {
        const value = parseFloatingInput(s);
        if (value === null) { return null; }
        if (isDoubleNode(node)) {
            doubleView.setFloat64(0, value, true);
            return [doubleView.getUint32(0, true), doubleView.getUint32(4, true)];
        }
        if (node.size !== 4) { return null; }
        f32[0] = value;
        if (Number.isFinite(value) && !Number.isFinite(f32[0])) { return null; }
        return [u32[0]];
    } else {
        if (!/^[+-]?\d+$/.test(s)) { return null; }
        const value = BigInt(s);
        let minimum = 0n;
        let maximum = (1n << BigInt(width)) - 1n;
        if ((type.kind === 'integer' || type.kind === 'enum') && type.signed) {
            minimum = -(1n << BigInt(width - 1));
            maximum = (1n << BigInt(width - 1)) - 1n;
        }
        if (value < minimum || value > maximum) { return null; }
        bits = BigInt.asUintN(width, value);
    }
    if (type.kind === 'boolean' && bits > 1n) { return null; }
    const low = Number(bits & 0xFFFFFFFFn);
    if (node.size === 8) { return [low, Number(bits >> 32n)]; }
    return [low];
}
