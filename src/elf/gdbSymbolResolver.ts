import { execFile, execFileSync } from 'child_process';
import * as fs from 'fs';
import { WatchNode, createWatchNode } from '../model/watchNode';

/**
 * Resolves variable addresses and struct layouts by invoking
 * `arm-none-eabi-gdb -batch` against an ELF file with DWARF debug info.
 */
export class GdbSymbolResolver {
    private gdbPath: string;
    private elfPath: string;
    private enumValueCache = new Map<string, Record<string, string> | null>();
    private static readonly MAX_AUTO_POINTER_DEREF_DEPTH = 3;

    constructor(gdbPath: string, elfPath: string) {
        this.gdbPath = gdbPath;
        this.elfPath = elfPath;
    }

    updateConfig(gdbPath: string, elfPath: string): void {
        this.gdbPath = gdbPath;
        this.elfPath = elfPath;
        this.resolvedGdbCache = null;
        this.enumValueCache.clear();
    }

    /**
     * Resolve a variable name to a complete WatchNode tree.
     * Steps:
     *   1. `print &variable` → extract address
     *   2. `ptype /o variable` → parse struct layout
     */
    async resolve(variableName: string): Promise<WatchNode> {
        const gdbCommands = [
            `file "${this.elfPath.replace(/"/g, '\\"')}"`,
            `print &(${variableName})`,
            `ptype /o (${variableName})`,
        ];

        const output = await this.runGdb(gdbCommands);

        // Extract address from "print &variable"
        const address = this.parseAddress(output, variableName);
        if (address === null) {
            const node = createWatchNode(variableName, variableName, '???', 0, 0, true);
            node.error = 'Symbol not found';
            return node;
        }

        // Parse type info from "ptype /o variable"
        const ptypeOutput = this.extractPtypeOutput(output);
        if (!ptypeOutput) {
            // Simple type — get size from ptype without /o
            const simpleType = this.parseSimpleType(output);
            const size = this.guessSize(simpleType);
            const node = createWatchNode(variableName, variableName, simpleType, address, size, true);
            await this.attachEnumValueNames(node);
            return node;
        }

        // Parse the struct/class layout
        const node = this.parsePtypeO(ptypeOutput, variableName, variableName, address, true, 0);
        await this.attachEnumValueNames(node);
        await this.attachStaticMemberValues(node);
        return node;
    }

    /**
     * Resolve only the address (for quick re-resolve after reflash).
     */
    async resolveAddress(variableName: string): Promise<number | null> {
        const output = await this.runGdb([
            `file "${this.elfPath.replace(/"/g, '\\"')}"`,
            `print &(${variableName})`,
        ]);
        return this.parseAddress(output, variableName);
    }

    /**
     * Resolve the compact type name for an expression using `whatis`.
     * Unlike `ptype /o`, this preserves pointer suffixes on top-level expressions.
     */
    async resolveType(variableName: string): Promise<string | null> {
        const output = await this.runGdb([
            `file "${this.elfPath.replace(/"/g, '\\"')}"`,
            `whatis ${variableName}`,
        ]);
        return this.parseWhatisType(output);
    }

    /**
     * Resolve a composite type layout (class/struct/union) and attach it to
     * the provided expression. Addresses in the returned tree are offsets from 0.
     */
    async resolveTypeLayout(
        typeName: string,
        nodeName: string,
        expression: string,
        pointerDepth: number,
    ): Promise<WatchNode | null> {
        for (const candidate of this.buildCompositeTypeCandidates(typeName)) {
            try {
                const output = await this.runGdb([
                    `file "${this.elfPath.replace(/"/g, '\\"')}"`,
                    `ptype /o ${candidate}`,
                ]);
                const ptypeOutput = this.extractPtypeOutput(output);
                if (!ptypeOutput) { continue; }
                const root = this.parsePtypeO(ptypeOutput, nodeName, expression, 0, false, pointerDepth);
                await this.attachEnumValueNames(root);
                await this.attachStaticMemberValues(root);
                return root;
            } catch {
                // Try next candidate spelling.
            }
        }
        return null;
    }

    // ── GDB process execution ──────────────────────────────────

    private runGdb(commands: string[]): Promise<string> {
        return new Promise((resolve, reject) => {
            const args = ['-batch'];
            for (const cmd of commands) {
                args.push('-ex', cmd);
            }

            const resolvedGdb = this.resolveGdbPath();

            // Extend PATH so child process can find GDB and its dependencies
            const extraPaths = ['/opt/homebrew/bin', '/usr/local/bin', '/opt/local/bin'];
            const currentPath = process.env.PATH || '';
            const env = {
                ...process.env,
                PATH: extraPaths.join(':') + ':' + currentPath,
            };

            execFile(resolvedGdb, args, {
                timeout: 10000,
                maxBuffer: 1024 * 1024,
                env,
            }, (error, stdout, stderr) => {
                // GDB -batch exits 0 on success, may print warnings to stderr
                if (error && !stdout) {
                    reject(new Error(`GDB failed: ${error.message}\n${stderr}`));
                    return;
                }
                resolve(stdout);
            });
        });
    }

    /**
     * Resolve the actual GDB executable path.
     * If the configured path isn't absolute, search common locations.
     */
    private resolvedGdbCache: string | null = null;
    private resolveGdbPath(): string {
        if (this.resolvedGdbCache) { return this.resolvedGdbCache; }

        // If absolute path and exists, use it
        if (this.gdbPath.startsWith('/') && fs.existsSync(this.gdbPath)) {
            this.resolvedGdbCache = this.gdbPath;
            return this.gdbPath;
        }

        // Search common locations
        const candidates = [
            `/opt/homebrew/bin/${this.gdbPath}`,
            `/usr/local/bin/${this.gdbPath}`,
            `/opt/local/bin/${this.gdbPath}`,
            `/usr/bin/${this.gdbPath}`,
        ];

        for (const candidate of candidates) {
            if (fs.existsSync(candidate)) {
                this.resolvedGdbCache = candidate;
                return candidate;
            }
        }

        // Try `which` as a last resort
        try {
            const result = execFileSync('/usr/bin/env', ['which', this.gdbPath], {
                timeout: 3000,
                env: {
                    ...process.env,
                    PATH: `/opt/homebrew/bin:/usr/local/bin:/opt/local/bin:${process.env.PATH || ''}`,
                },
            }).toString().trim();
            if (result && fs.existsSync(result)) {
                this.resolvedGdbCache = result;
                return result;
            }
        } catch {
            // ignore
        }

        // Return as-is, let execFile report the error
        return this.gdbPath;
    }

    // ── Address parsing ────────────────────────────────────────

    /**
     * Parse the address from `print &variable` output.
     * Examples:
     *   $1 = (PidController *) 0x20001000 <speed_pid>
     *   $1 = (float *) 0x20001000
     */
    private parseAddress(output: string, _varName: string): number | null {
        // Look for hex address in the print output
        const addrMatch = output.match(/\$\d+\s*=\s*\([^)]+\)\s*(0x[0-9a-fA-F]+)/);
        if (addrMatch) {
            return parseInt(addrMatch[1], 16);
        }
        // Fallback: any hex address after "= "
        const fallback = output.match(/=\s*(0x[0-9a-fA-F]+)/);
        if (fallback) {
            return parseInt(fallback[1], 16);
        }
        return null;
    }

    private parseWhatisType(output: string): string | null {
        const match = output.match(/type\s*=\s*(.+)/);
        if (!match) { return null; }
        return this.normalizeTypeName(match[1]);
    }

    // ── ptype /o parsing ───────────────────────────────────────

    /**
     * Extract the ptype /o output section from the full GDB output.
     */
    private extractPtypeOutput(output: string): string | null {
        const ptypeStart = output.indexOf('type = ');
        if (ptypeStart === -1) { return null; }
        const section = output.substring(ptypeStart);
        // Check if it's a struct/class/union
        if (!section.match(/type\s*=\s*(class|struct|union)/)) {
            return null;
        }
        return section;
    }

    /**
     * Parse simple (non-struct) type from ptype output.
     */
    private parseSimpleType(output: string): string {
        const match = output.match(/type\s*=\s*(.+)/);
        if (match) {
            return this.normalizeTypeName(match[1]);
        }
        return 'unknown';
    }

    /**
     * Guess the size of a simple type by name.
     */
    private guessSize(typeName: string): number {
        const t = typeName.toLowerCase().replace(/\s+/g, ' ').trim();
        if (t === 'float') { return 4; }
        if (t === 'double') { return 8; }
        if (t === 'bool' || t === '_bool') { return 1; }
        if (t.includes('int8') || t === 'char' || t === 'unsigned char' || t === 'signed char') { return 1; }
        if (t.includes('int16') || t === 'short' || t === 'unsigned short') { return 2; }
        if (t.includes('int64') || t === 'long long' || t === 'unsigned long long') { return 8; }
        if (t.includes('*')) { return 4; } // 32-bit pointer
        return 4; // Default: 32-bit
    }

    /**
     * Parse `ptype /o` output into a WatchNode tree.
     *
     * GDB ptype /o output format:
     *
     *   type = class PidController {
     *     private:
     *   /*    0      |     4 * /    float kp_;
     *   /*    4      |     4 * /    float ki_;
     *   /*   24      |    20 * /    struct FeedbackOverride {
     *   /*   24      |     4 * /        const float *angle_fb;
     *                                } fb_override_;
     *                                / * total size (bytes):   48 * /
     *                              }
     */
    private parsePtypeO(
        ptypeOutput: string,
        nodeName: string,
        expression: string,
        baseAddress: number,
        isRoot: boolean,
        pointerDepth: number,
    ): WatchNode {
        const lines = ptypeOutput.split('\n');

        // Extract top-level type name
        const typeMatch = lines[0].match(/type\s*=\s*(class|struct|union)\s+(.+?)\s*\{/);
        const topTypeName = typeMatch ? this.normalizeTypeName(typeMatch[2]) : nodeName;

        // Extract top-level total size (use the last match, nested types also emit this line)
        const totalSizeMatches = [...ptypeOutput.matchAll(/total size \(bytes\):\s+(\d+)/g)];
        const totalSize = totalSizeMatches.length > 0
            ? parseInt(totalSizeMatches[totalSizeMatches.length - 1][1])
            : 0;

        const root = createWatchNode(nodeName, expression, topTypeName, baseAddress, totalSize, isRoot);

        // Parse fields
        this.parseFields(lines, 1, root, expression, baseAddress, 0, topTypeName, pointerDepth);

        return root;
    }

    /**
     * Recursively parse field lines from ptype /o output.
     */
    private parseFields(
        lines: string[],
        startLine: number,
        parent: WatchNode,
        parentExpr: string,
        baseAddress: number,
        parentOffset: number,
        scopeTypeName: string,
        pointerDepth: number,
    ): number {
        let i = startLine;
        while (i < lines.length) {
            const line = lines[i];

            // Skip access specifiers: "private:", "public:", "protected:"
            if (line.match(/^\s*(private|public|protected)\s*:\s*$/)) {
                i++;
                continue;
            }

            // Skip empty lines, closing brace of top-level
            if (line.trim() === '' || line.trim() === '}' || line.trim() === '};') {
                i++;
                continue;
            }

            // Total size line
            if (line.match(/total size \(bytes\)/)) {
                i++;
                continue;
            }

            // Static members of current scope/class:
            //   static const uint8_t MAX_MOTORS;
            //   static struct DjiDriver::TxGroup tx_groups_[6];
            const staticMatch = line.match(/^\s*static\s+(.+?)\s+(\w+)(\[(\d+)\])?\s*;/);
            if (staticMatch) {
                const staticType = this.normalizeTypeName(staticMatch[1]);
                const fieldName = staticMatch[2];
                const arraySize = staticMatch[4] ? parseInt(staticMatch[4]) : 0;
                const staticExpr = `${scopeTypeName}::${fieldName}`;

                if (arraySize > 0) {
                    const arrNode = createWatchNode(
                        fieldName,
                        staticExpr,
                        `${staticType}[${arraySize}]`,
                        0,
                        0,
                        false,
                    );
                    arrNode.value = `[${arraySize}]`;
                    parent.children.push(arrNode);
                } else {
                    const node = createWatchNode(
                        fieldName,
                        staticExpr,
                        staticType,
                        0,
                        0,
                        false,
                    );
                    parent.children.push(node);
                }

                i++;
                continue;
            }

            // Check for nested struct/class/union opening
            const nestedMatch = line.match(
                /\/\*\s+(\d+)\s+\|\s+(\d+)\s+\*\/\s+(struct|class|union)(?:\s+(.+?))?\s*\{/
            );
            if (nestedMatch) {
                const absOffset = parseInt(nestedMatch[1]);
                const relOffset = Math.max(0, absOffset - parentOffset);
                const size = parseInt(nestedMatch[2]);
                const nestedTypeNameRaw = nestedMatch[4] || nestedMatch[3];
                const nestedTypeName = this.normalizeTypeName(nestedTypeNameRaw);
                // Find the closing line to get the field name
                i++;
                const result = this.findNestedEnd(lines, i);
                const fieldName = result.name;
                const arraySize = result.arraySize;
                const endIdx = result.endLine;

                const fieldExpr = this.composeMemberExpr(parentExpr, fieldName);
                const fieldAddr = baseAddress + relOffset;

                if (arraySize > 0) {
                    // Array of structs
                    const elemSize = size / arraySize;
                    const arrNode = createWatchNode(
                        fieldName, fieldExpr, `${nestedTypeName}[${arraySize}]`,
                        fieldAddr, size, false,
                    );
                    for (let ai = 0; ai < arraySize; ai++) {
                        const elemExpr = this.composeIndexExpr(fieldExpr, ai);
                        const elemNode = createWatchNode(
                            `[${ai}]`, elemExpr, nestedTypeName,
                            fieldAddr + ai * elemSize, elemSize, false,
                        );
                        // Parse the nested struct fields for each element
                        // (they all share the same layout, just different base addresses)
                        this.parseFields(
                            lines,
                            i,
                            elemNode,
                            elemExpr,
                            fieldAddr + ai * elemSize,
                            absOffset,
                            nestedTypeName,
                            pointerDepth,
                        );
                        arrNode.children.push(elemNode);
                    }
                    parent.children.push(arrNode);
                } else {
                    const nestedNode = createWatchNode(
                        fieldName, fieldExpr, nestedTypeName,
                        fieldAddr, size, false,
                    );
                    // Recursively parse nested fields
                    this.parseFields(lines, i, nestedNode, fieldExpr, fieldAddr, absOffset, nestedTypeName, pointerDepth);
                    parent.children.push(nestedNode);
                }

                i = endIdx + 1;
                continue;
            }

            // Regular field: /* offset | size */   type name;
            const fieldMatch = line.match(
                /\/\*\s+(\d+)\s+\|\s+(\d+)\s+\*\/\s+(.+?)\s*([*&]+)?\s*(\w+)(\[(\d+)\])?\s*;/
            );
            if (fieldMatch) {
                const absOffset = parseInt(fieldMatch[1]);
                const relOffset = Math.max(0, absOffset - parentOffset);
                const size = parseInt(fieldMatch[2]);
                let typeName = fieldMatch[3].trim();
                const ptrOrRef = fieldMatch[4] ? fieldMatch[4].trim() : '';
                const fieldName = fieldMatch[5];
                const arraySize = fieldMatch[7] ? parseInt(fieldMatch[7]) : 0;

                if (ptrOrRef) {
                    typeName = `${typeName} ${ptrOrRef}`.trim();
                }

                const fieldExpr = this.composeMemberExpr(parentExpr, fieldName);
                const fieldAddr = baseAddress + relOffset;

                if (arraySize > 0) {
                    // Array field
                    const elemSize = size / arraySize;
                    typeName = this.normalizeTypeName(typeName);
                    const arrNode = createWatchNode(
                        fieldName, fieldExpr, `${typeName}[${arraySize}]`,
                        fieldAddr, size, false,
                    );
                    for (let ai = 0; ai < arraySize; ai++) {
                        const elemExpr = this.composeIndexExpr(fieldExpr, ai);
                        const elemNode = createWatchNode(
                            `[${ai}]`, elemExpr, typeName,
                            fieldAddr + ai * elemSize, elemSize, false,
                        );
                        arrNode.children.push(elemNode);
                    }
                    parent.children.push(arrNode);
                } else {
                    // Scalar field
                    const normalizedType = this.normalizeTypeName(typeName);
                    const node = createWatchNode(
                        fieldName, fieldExpr, normalizedType,
                        fieldAddr, size, false,
                    );
                    const nextPointerDepth = pointerDepth + 1;
                    if (this.shouldCreatePointerDerefChild(normalizedType, nextPointerDepth)) {
                        const pointeeType = this.normalizePointeeType(normalizedType);
                        const isScalarPointee = this.isScalarPointeeType(pointeeType);
                        const derefNode = createWatchNode(
                            `*${fieldName}`,
                            this.composePointerDerefExpr(fieldExpr),
                            pointeeType,
                            0,
                            isScalarPointee ? this.guessSize(pointeeType) : 0,
                            false,
                        );
                        derefNode.pointerDeref = true;
                        derefNode.pointerDerefDepth = nextPointerDepth;
                        derefNode.pointerCompositePending = !isScalarPointee;
                        derefNode.relativeAddress = 0;
                        node.children.push(derefNode);
                    }
                    parent.children.push(node);
                }

                i++;
                continue;
            }

            // Closing brace of a nested struct: "} fieldname;"
            const closingMatch = line.match(/\}\s+(\w+)(\[(\d+)\])?\s*;/);
            if (closingMatch) {
                // End of nested struct — return to parent
                return i;
            }

            // Unrecognized line — skip
            i++;
        }
        return i;
    }

    /**
     * Starting from line `startIdx`, find the closing `} fieldName;` for a nested struct.
     * Handles nested-within-nested structs.
     */
    private findNestedEnd(
        lines: string[],
        startIdx: number,
    ): { name: string; arraySize: number; endLine: number } {
        let depth = 1;
        let i = startIdx;
        while (i < lines.length) {
            const line = lines[i];
            // Opening brace increases depth
            if (line.match(/\{[\s]*$/)) {
                depth++;
            }
            // Closing brace with field name
            const closeMatch = line.match(/\}\s+(\w+)(\[(\d+)\])?\s*;/);
            if (closeMatch) {
                depth--;
                if (depth === 0) {
                    return {
                        name: closeMatch[1],
                        arraySize: closeMatch[3] ? parseInt(closeMatch[3]) : 0,
                        endLine: i,
                    };
                }
            }
            // Plain closing brace (end of top-level type)
            if (line.trim() === '}' || line.trim() === '};') {
                depth--;
                if (depth <= 0) {
                    return { name: '', arraySize: 0, endLine: i };
                }
            }
            i++;
        }
        return { name: '', arraySize: 0, endLine: i };
    }

    private normalizeTypeName(typeName: string): string {
        return typeName.replace(/\s+/g, ' ').trim();
    }

    private isEnumType(typeName: string): boolean {
        return /^enum(\s+class)?\s+/i.test(this.normalizeTypeName(typeName));
    }

    private collectEnumTypes(node: WatchNode, out: Set<string>): void {
        if (this.isEnumType(node.typeName)) {
            out.add(this.normalizeTypeName(node.typeName));
        }
        for (const child of node.children) {
            this.collectEnumTypes(child, out);
        }
    }

    private applyEnumMap(node: WatchNode, enumTypeName: string, map: Record<string, string>): void {
        if (this.normalizeTypeName(node.typeName) === enumTypeName) {
            node.enumValueNames = map;
        }
        for (const child of node.children) {
            this.applyEnumMap(child, enumTypeName, map);
        }
    }

    private async attachEnumValueNames(root: WatchNode): Promise<void> {
        const enumTypes = new Set<string>();
        this.collectEnumTypes(root, enumTypes);
        if (enumTypes.size === 0) { return; }

        for (const enumType of enumTypes) {
            const enumMap = await this.resolveEnumMap(enumType);
            if (!enumMap || Object.keys(enumMap).length === 0) { continue; }
            this.applyEnumMap(root, enumType, enumMap);
        }
    }

    private async resolveEnumMap(enumTypeName: string): Promise<Record<string, string> | null> {
        const cached = this.enumValueCache.get(enumTypeName);
        if (cached !== undefined) {
            return cached;
        }

        for (const candidate of this.buildEnumTypeCandidates(enumTypeName)) {
            try {
                const output = await this.runGdb([
                    `file "${this.elfPath.replace(/"/g, '\\"')}"`,
                    `ptype ${candidate}`,
                ]);
                const parsed = this.parseEnumMap(output);
                if (parsed && Object.keys(parsed).length > 0) {
                    this.enumValueCache.set(enumTypeName, parsed);
                    return parsed;
                }
            } catch {
                // Try next candidate form.
            }
        }

        this.enumValueCache.set(enumTypeName, null);
        return null;
    }

    private parseEnumMap(output: string): Record<string, string> | null {
        const start = output.indexOf('{');
        const end = output.lastIndexOf('}');
        if (start === -1 || end === -1 || end <= start) { return null; }

        const body = output.substring(start + 1, end);
        const entries = body
            .split(',')
            .map(s => s.trim())
            .filter(Boolean);

        if (entries.length === 0) { return null; }

        const result: Record<string, string> = {};
        let currentValue = -1;

        for (const entry of entries) {
            const m = entry.match(/^([A-Za-z_]\w*(?:::\w+)*)\s*(?:=\s*(.+))?$/);
            if (!m) { continue; }
            const name = m[1];
            const explicit = m[2]?.trim();

            let value: number | null;
            if (explicit) {
                value = this.parseEnumValueLiteral(explicit);
                if (value === null) { continue; }
            } else {
                value = currentValue + 1;
            }

            currentValue = value;
            result[value.toString()] = name;
        }

        return Object.keys(result).length > 0 ? result : null;
    }

    private parseEnumValueLiteral(expr: string): number | null {
        // remove wrapping parentheses and suffixes like U/UL/LL
        let s = expr.trim();
        while (s.startsWith('(') && s.endsWith(')')) {
            s = s.slice(1, -1).trim();
        }
        s = s.replace(/([uUlL]+)$/g, '');
        if (/^-?0x[0-9a-fA-F]+$/.test(s)) {
            return parseInt(s, 16);
        }
        if (/^-?\d+$/.test(s)) {
            return parseInt(s, 10);
        }
        return null;
    }

    private async attachStaticMemberValues(root: WatchNode): Promise<void> {
        const staticLeaves: WatchNode[] = [];
        this.collectStaticLeaves(root, staticLeaves);
        for (const node of staticLeaves) {
            const value = await this.resolveExpressionValue(node.expression);
            if (value !== null) {
                node.value = value;
            }
        }
    }

    private collectStaticLeaves(node: WatchNode, out: WatchNode[]): void {
        if (
            node.children.length === 0 &&
            node.address === 0 &&
            node.size === 0 &&
            node.expression.includes('::') &&
            !node.typeName.includes('[')
        ) {
            out.push(node);
        }
        for (const child of node.children) {
            this.collectStaticLeaves(child, out);
        }
    }

    private async resolveExpressionValue(expression: string): Promise<string | null> {
        try {
            const output = await this.runGdb([
                `file "${this.elfPath.replace(/"/g, '\\"')}"`,
                `print ${expression}`,
            ]);
            const m = output.match(/\$\d+\s*=\s*([^\n]+)/);
            if (!m) { return null; }
            return m[1].trim();
        } catch {
            return null;
        }
    }

    private buildEnumTypeCandidates(enumTypeName: string): string[] {
        const normalized = this.normalizeTypeName(enumTypeName);
        const raw = normalized.replace(/^enum(\s+class)?\s+/i, '').trim();
        const candidates = [
            normalized,
            `enum ${raw}`,
            `enum class ${raw}`,
            raw,
        ];
        const unique = new Set<string>();
        for (const c of candidates) {
            if (c) { unique.add(c); }
        }
        return Array.from(unique);
    }

    private buildCompositeTypeCandidates(typeName: string): string[] {
        const normalized = this.normalizeTypeName(typeName);
        const stripped = this.normalizeTypeName(normalized.replace(/\b(const|volatile)\b/g, ' '));
        const raw = stripped.replace(/^(class|struct|union)\s+/, '').trim();
        const candidates = [
            normalized,
            stripped,
            raw,
            `struct ${raw}`,
            `class ${raw}`,
            `union ${raw}`,
        ];
        const unique = new Set<string>();
        for (const c of candidates) {
            if (c) { unique.add(c); }
        }
        return Array.from(unique);
    }

    private shouldCreatePointerDerefChild(typeName: string, nextPointerDepth: number): boolean {
        if (nextPointerDepth > GdbSymbolResolver.MAX_AUTO_POINTER_DEREF_DEPTH) {
            return false;
        }
        const normalized = this.normalizeTypeName(typeName);
        if (!normalized.includes('*')) { return false; }
        const pointee = this.normalizePointeeType(normalized).toLowerCase();
        if (!pointee || pointee === 'void') { return false; }
        return true;
    }

    private isScalarPointeeType(typeName: string): boolean {
        const pointee = this.normalizeTypeName(typeName).toLowerCase();
        return (
            pointee === 'float' ||
            pointee === 'double' ||
            pointee === 'bool' ||
            pointee === '_bool' ||
            pointee === 'char' ||
            pointee === 'signed char' ||
            pointee === 'unsigned char' ||
            pointee === 'int8_t' ||
            pointee === 'uint8_t' ||
            pointee === 'int16_t' ||
            pointee === 'uint16_t' ||
            pointee === 'int32_t' ||
            pointee === 'uint32_t' ||
            pointee === 'int' ||
            pointee === 'unsigned int' ||
            pointee === 'short' ||
            pointee === 'signed short' ||
            pointee === 'unsigned short' ||
            pointee === 'long' ||
            pointee === 'signed long' ||
            pointee === 'unsigned long' ||
            pointee.startsWith('enum ')
        );
    }

    private composeMemberExpr(parentExpr: string, fieldName: string): string {
        return `(${parentExpr}).${fieldName}`;
    }

    private composeIndexExpr(parentExpr: string, index: number): string {
        return `(${parentExpr})[${index}]`;
    }

    private composePointerDerefExpr(expr: string): string {
        return `*(${expr})`;
    }

    private normalizePointeeType(typeName: string): string {
        let t = this.normalizeTypeName(typeName);
        t = t.replace(/\s*\*+\s*$/, '');
        t = t.replace(/\b(const|volatile)\b/g, ' ');
        t = this.normalizeTypeName(t);
        t = t.replace(/^(class|struct|union)\s+/, '');
        return this.normalizeTypeName(t);
    }
}
