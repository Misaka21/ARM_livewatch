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

    constructor(gdbPath: string, elfPath: string) {
        this.gdbPath = gdbPath;
        this.elfPath = elfPath;
    }

    updateConfig(gdbPath: string, elfPath: string): void {
        this.gdbPath = gdbPath;
        this.elfPath = elfPath;
        this.resolvedGdbCache = null;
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
            `print &${variableName}`,
            `ptype /o ${variableName}`,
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
            return node;
        }

        // Parse the struct/class layout
        const node = this.parsePtypeO(ptypeOutput, variableName, variableName, address, true);
        return node;
    }

    /**
     * Resolve only the address (for quick re-resolve after reflash).
     */
    async resolveAddress(variableName: string): Promise<number | null> {
        const output = await this.runGdb([
            `file "${this.elfPath.replace(/"/g, '\\"')}"`,
            `print &${variableName}`,
        ]);
        return this.parseAddress(output, variableName);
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
            return match[1].trim();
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
    ): WatchNode {
        const lines = ptypeOutput.split('\n');

        // Extract top-level type name
        const typeMatch = lines[0].match(/type\s*=\s*(class|struct|union)\s*(\w+)/);
        const topTypeName = typeMatch ? typeMatch[2] : nodeName;

        // Extract top-level total size (use the last match, nested types also emit this line)
        const totalSizeMatches = [...ptypeOutput.matchAll(/total size \(bytes\):\s+(\d+)/g)];
        const totalSize = totalSizeMatches.length > 0
            ? parseInt(totalSizeMatches[totalSizeMatches.length - 1][1])
            : 0;

        const root = createWatchNode(nodeName, expression, topTypeName, baseAddress, totalSize, isRoot);

        // Parse fields
        this.parseFields(lines, 1, root, expression, baseAddress, 0);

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

            // Check for nested struct/class/union opening
            const nestedMatch = line.match(
                /\/\*\s+(\d+)\s+\|\s+(\d+)\s+\*\/\s+(struct|class|union)\s+(\w+)\s*\{/
            );
            if (nestedMatch) {
                const absOffset = parseInt(nestedMatch[1]);
                const relOffset = Math.max(0, absOffset - parentOffset);
                const size = parseInt(nestedMatch[2]);
                const nestedTypeName = nestedMatch[4];
                // Find the closing line to get the field name
                i++;
                const result = this.findNestedEnd(lines, i);
                const fieldName = result.name;
                const arraySize = result.arraySize;
                const endIdx = result.endLine;

                const fieldExpr = `${parentExpr}.${fieldName}`;
                const fieldAddr = baseAddress + relOffset;

                if (arraySize > 0) {
                    // Array of structs
                    const elemSize = size / arraySize;
                    const arrNode = createWatchNode(
                        fieldName, fieldExpr, `${nestedTypeName}[${arraySize}]`,
                        fieldAddr, size, false,
                    );
                    for (let ai = 0; ai < arraySize; ai++) {
                        const elemNode = createWatchNode(
                            `[${ai}]`, `${fieldExpr}[${ai}]`, nestedTypeName,
                            fieldAddr + ai * elemSize, elemSize, false,
                        );
                        // Parse the nested struct fields for each element
                        // (they all share the same layout, just different base addresses)
                        this.parseFields(
                            lines,
                            i,
                            elemNode,
                            `${fieldExpr}[${ai}]`,
                            fieldAddr + ai * elemSize,
                            absOffset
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
                    this.parseFields(lines, i, nestedNode, fieldExpr, fieldAddr, absOffset);
                    parent.children.push(nestedNode);
                }

                i = endIdx + 1;
                continue;
            }

            // Regular field: /* offset | size */   type name;
            const fieldMatch = line.match(
                /\/\*\s+(\d+)\s+\|\s+(\d+)\s+\*\/\s+(.+?)\s+(\w+)(\[(\d+)\])?\s*;/
            );
            if (fieldMatch) {
                const absOffset = parseInt(fieldMatch[1]);
                const relOffset = Math.max(0, absOffset - parentOffset);
                const size = parseInt(fieldMatch[2]);
                let typeName = fieldMatch[3].trim();
                const fieldName = fieldMatch[4];
                const arraySize = fieldMatch[6] ? parseInt(fieldMatch[6]) : 0;

                const fieldExpr = `${parentExpr}.${fieldName}`;
                const fieldAddr = baseAddress + relOffset;

                if (arraySize > 0) {
                    // Array field
                    const elemSize = size / arraySize;
                    typeName = typeName.replace(/\s*$/, '');
                    const arrNode = createWatchNode(
                        fieldName, fieldExpr, `${typeName}[${arraySize}]`,
                        fieldAddr, size, false,
                    );
                    for (let ai = 0; ai < arraySize; ai++) {
                        const elemNode = createWatchNode(
                            `[${ai}]`, `${fieldExpr}[${ai}]`, typeName,
                            fieldAddr + ai * elemSize, elemSize, false,
                        );
                        arrNode.children.push(elemNode);
                    }
                    parent.children.push(arrNode);
                } else {
                    // Scalar field
                    const node = createWatchNode(
                        fieldName, fieldExpr, typeName,
                        fieldAddr, size, false,
                    );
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
}
