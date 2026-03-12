import * as vscode from 'vscode';
import { OpenOcdTclClient } from '../transport/openOcdTclClient';
import { GdbSymbolResolver } from '../elf/gdbSymbolResolver';
import { autoDetectElfPath } from '../elf/elfAutoDetect';
import {
    WatchNode,
    DisplayFormat,
    createWatchNode,
    flattenTree,
    formatValue,
    parseWriteValue,
    ViewRow,
} from '../model/watchNode';

export type ConnectionState = 'connected' | 'disconnected' | 'connecting';

export type ServiceErrorCode =
    | 'connect_failed'
    | 'write_failed'
    | 'read_failed'
    | 'generic';

export interface ServiceEvent {
    type: 'treeUpdate' | 'connectionChange' | 'error' | 'pauseChange' | 'addWatchResult';
    rows?: ViewRow[];
    connectionState?: ConnectionState;
    paused?: boolean;
    message?: string;
    errorCode?: ServiceErrorCode;
    addWatchName?: string;
    addWatchSuccess?: boolean;
    addWatchReqId?: number;
}

/**
 * Central service that coordinates:
 *   - GDB symbol resolution (ELF/DWARF)
 *   - OpenOCD TCL memory reading
 *   - Polling scheduler
 *   - Watch node state management
 */
export class LiveWatchService implements vscode.Disposable {
    private ocd: OpenOcdTclClient;
    private gdb: GdbSymbolResolver;
    private watchList: WatchNode[] = [];
    private pollTimer: ReturnType<typeof setInterval> | null = null;
    private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
    private reconnectInFlight: boolean = false;
    private paused: boolean = false;
    private polling: boolean = false;
    private connectionState: ConnectionState = 'disconnected';
    private listeners: ((event: ServiceEvent) => void)[] = [];
    private context: vscode.ExtensionContext;
    private disposed: boolean = false;

    constructor(context: vscode.ExtensionContext) {
        this.context = context;
        const config = vscode.workspace.getConfiguration('livewatch');
        this.ocd = new OpenOcdTclClient(
            config.get('openocdHost', '127.0.0.1'),
            config.get('openocdPort', 6666),
        );
        this.gdb = new GdbSymbolResolver(
            config.get('gdbPath', 'arm-none-eabi-gdb'),
            config.get('elfPath', ''),
        );

        // Restore saved watch list
        const saved = context.workspaceState.get<string[]>('livewatch.variables', []);
        // We'll resolve these after connection
        this.savedVariables = saved;

        // Listen for config changes
        this.disposables.push(
            vscode.workspace.onDidChangeConfiguration(e => {
                if (e.affectsConfiguration('livewatch')) {
                    this.applyConfig();
                }
            })
        );
    }

    private savedVariables: string[] = [];
    private disposables: vscode.Disposable[] = [];
    private static readonly MIN_VALID_ADDR = 0x10000;
    private static readonly RECONNECT_MIN_MS = 1000;
    private static readonly RECONNECT_MAX_MS = 2000;
    private static readonly RAM_REGIONS: Array<{ start: number; end: number }> = [
        // STM32 SRAM
        { start: 0x20000000, end: 0x40000000 },
        // STM32 CCM / DTCM-like regions used by some projects for heap
        { start: 0x10000000, end: 0x20000000 },
    ];

    onEvent(listener: (event: ServiceEvent) => void): void {
        this.listeners.push(listener);
    }

    private emit(event: ServiceEvent): void {
        for (const fn of this.listeners) {
            fn(event);
        }
    }

    private emitTree(): void {
        const rows = flattenTree(this.watchList);
        this.emit({ type: 'treeUpdate', rows });
    }

    private emitConnection(): void {
        this.emit({ type: 'connectionChange', connectionState: this.connectionState });
    }

    // ── Configuration ──────────────────────────────────────────

    private applyConfig(): void {
        const config = vscode.workspace.getConfiguration('livewatch');
        this.ocd.updateConfig(
            config.get('openocdHost', '127.0.0.1'),
            config.get('openocdPort', 6666),
        );
        this.gdb.updateConfig(
            config.get('gdbPath', 'arm-none-eabi-gdb'),
            config.get('elfPath', ''),
        );
        // Restart polling with new interval
        if (this.pollTimer) {
            this.stopPolling();
            this.startPolling();
        }
    }

    getElfPath(): string {
        return vscode.workspace.getConfiguration('livewatch').get('elfPath', '') || this.detectedElfPath;
    }

    // ── Connection ─────────────────────────────────────────────

    async connect(): Promise<void> {
        if (this.connectionState === 'connected' || this.connectionState === 'connecting') { return; }
        this.stopReconnectLoop();
        this.connectionState = 'connecting';
        this.emitConnection();

        try {
            await this.ocd.connect();
            this.connectionState = 'connected';
            this.emitConnection();
            this.stopReconnectLoop();

            // Restore saved watches
            if (this.savedVariables.length > 0 && this.watchList.length === 0) {
                for (const name of this.savedVariables) {
                    await this.addWatch(name, false);
                }
                this.savedVariables = [];
            }

            this.startPolling();
        } catch (err: any) {
            this.connectionState = 'disconnected';
            this.emitConnection();
            this.scheduleReconnect();
            throw err;
        }
    }

    async tryConnect(silent: boolean = true): Promise<void> {
        try {
            await this.connect();
        } catch (err: any) {
            if (!silent) {
                const message = err instanceof Error ? err.message : String(err);
                this.emit({
                    type: 'error',
                    errorCode: 'connect_failed',
                    message: `OpenOCD connect failed (${this.ocd.endpoint}): ${message}. If using cortex-debug, check Debug Console for "tcl_port" and set livewatch.openocdPort.`,
                });
            }
        }
    }

    disconnect(): void {
        this.stopPolling();
        this.ocd.disconnect();
        this.connectionState = 'disconnected';
        this.emitConnection();
        this.scheduleReconnect();
    }

    getConnectionState(): ConnectionState {
        return this.connectionState;
    }

    // ── Watch management ───────────────────────────────────────

    async addWatch(variableName: string, save: boolean = true, reqId?: number): Promise<void> {
        const name = variableName.trim();
        if (!name) { return; }

        // Check duplicate
        if (this.watchList.some(n => n.name === name)) {
            this.emit({
                type: 'addWatchResult',
                addWatchName: name,
                addWatchSuccess: false,
                addWatchReqId: reqId,
                message: `"${name}" is already being watched`,
            });
            return;
        }

        let node: WatchNode;
        let addMessage: string | undefined;

        // Auto-detect ELF if not configured
        await this.ensureElfPath();
        const elfPath = this.getElfPath();
        if (!elfPath) {
            addMessage = 'No ELF file found. Set livewatch.elfPath or add a cortex-debug launch config.';
            node = this.makeErrorWatchNode(name, addMessage);
        } else {
            try {
                node = await this.gdb.resolve(name);
                if (node.error) {
                    addMessage = node.error;
                    node = this.makeErrorWatchNode(name, addMessage, node);
                } else {
                    try {
                        await this.resolveRuntimePointerChainAddress(node);
                    } catch (err: any) {
                        addMessage = err instanceof Error ? err.message : String(err);
                        node = this.makeErrorWatchNode(name, addMessage, node);
                    }
                }
            } catch (err: any) {
                addMessage = `Failed to resolve "${name}": ${err.message}`;
                node = this.makeErrorWatchNode(name, addMessage);
            }
        }

        this.watchList.push(node);
        this.emitTree();
        this.emit({
            type: 'addWatchResult',
            addWatchName: name,
            addWatchSuccess: true,
            addWatchReqId: reqId,
            message: addMessage,
        });

        if (save) {
            this.saveWatchList();
        }
    }

    private makeErrorWatchNode(name: string, message: string, source?: WatchNode): WatchNode {
        const node = source ?? createWatchNode(name, name, '???', 0, 0, true);
        node.error = message;
        node.value = '';
        node.rawValue = 0;
        node.address = 0;
        node.size = 0;
        node.children = [];
        node.expanded = true;
        return node;
    }

    /**
     * Auto-detect ELF path if not explicitly set.
     * Checks launch.json cortex-debug config, then searches build directories.
     */
    private async ensureElfPath(): Promise<void> {
        const current = vscode.workspace.getConfiguration('livewatch').get<string>('elfPath', '');
        if (current) { return; }

        const detected = await autoDetectElfPath();
        if (detected) {
            // Update GDB resolver with detected path (don't persist to settings — it's auto)
            this.gdb.updateConfig(
                vscode.workspace.getConfiguration('livewatch').get('gdbPath', 'arm-none-eabi-gdb'),
                detected,
            );
            this.detectedElfPath = detected;
        }
    }

    private detectedElfPath: string = '';

    /**
     * For `->` expressions, GDB-in-ELF mode may return only an offset
     * (e.g. 0x2c). Recover the real address by reading the runtime pointer.
     */
    private async resolveRuntimePointerChainAddress(root: WatchNode): Promise<void> {
        if (!root.expression.includes('->')) { return; }
        if (this.isLikelyRamAddress(root.address)) { return; }
        if (root.address >= LiveWatchService.MIN_VALID_ADDR) {
            throw new Error(
                `Resolved non-RAM address for "${root.expression}" (0x${root.address.toString(16)})`
            );
        }
        if (!this.ocd.isConnected) {
            throw new Error('Pointer-chain expression needs active target connection');
        }

        const firstArrowIdx = root.expression.indexOf('->');
        const pointerExpr = root.expression.slice(0, firstArrowIdx).trim();
        if (!pointerExpr) { return; }

        // Left side of `->` is a pointer expression by definition.
        // Resolve its storage address, then read the runtime pointer value.
        const pointerStorageAddr = await this.gdb.resolveAddress(pointerExpr);
        if (pointerStorageAddr === null || pointerStorageAddr < LiveWatchService.MIN_VALID_ADDR) {
            throw new Error(`Failed to resolve pointer base: ${pointerExpr}`);
        }

        const words = await this.ocd.readMemory32(pointerStorageAddr, 1);
        if (words.length === 0) {
            throw new Error(`Cannot read pointer value: ${pointerExpr}`);
        }
        const pointerValue = words[0] >>> 0;
        if (!this.isLikelyRamAddress(pointerValue)) {
            throw new Error(`Pointer "${pointerExpr}" is not a RAM address (0x${pointerValue.toString(16)})`);
        }
        this.shiftNodeAddress(root, pointerValue);
    }

    private shiftNodeAddress(node: WatchNode, delta: number): void {
        // Synthetic/static nodes use address=0,size=0 and must not be rebased.
        if (node.size > 0 || node.isRoot) {
            node.address += delta;
        }
        for (const child of node.children) {
            this.shiftNodeAddress(child, delta);
        }
    }

    private isLikelyRamAddress(address: number): boolean {
        for (const region of LiveWatchService.RAM_REGIONS) {
            if (address >= region.start && address < region.end) {
                return true;
            }
        }
        return false;
    }

    removeWatch(nodeId: string): void {
        // Find the root node that owns this id
        const rootIdx = this.watchList.findIndex(n => n.id === nodeId || this.findNode(n, nodeId) !== null);
        if (rootIdx !== -1) {
            // Only remove root-level watches
            const root = this.findRootForId(nodeId);
            if (root) {
                this.watchList = this.watchList.filter(n => n !== root);
                this.emitTree();
                this.saveWatchList();
            }
        }
    }

    clearAll(): void {
        this.watchList = [];
        this.emitTree();
        this.saveWatchList();
    }

    toggleExpand(nodeId: string): void {
        const node = this.findNodeInList(nodeId);
        if (node && node.children.length > 0) {
            node.expanded = !node.expanded;
            this.emitTree();
        }
    }

    setDisplayFormat(nodeId: string, format: DisplayFormat): void {
        const node = this.findNodeInList(nodeId);
        if (node) {
            node.displayFormat = format;
            // Re-format the value
            if (node.rawValue !== undefined) {
                node.value = formatValue(node, node.rawValue);
            }
            this.emitTree();
        }
    }

    async writeValue(nodeId: string, newValueStr: string): Promise<void> {
        const node = this.findNodeInList(nodeId);
        if (!node || node.address === undefined || node.address === null || node.address <= 0 || node.size <= 0) {
            this.emit({ type: 'error', message: 'Cannot write: node not found or no address' });
            return;
        }

        const rawValue = parseWriteValue(newValueStr, node.typeName);
        if (rawValue === null) {
            this.emit({ type: 'error', message: `Invalid value: "${newValueStr}" for type ${node.typeName}` });
            return;
        }

        try {
            if (node.size <= 1) {
                await this.ocd.writeMemory8(node.address, rawValue);
            } else if (node.size <= 2) {
                await this.ocd.writeMemory16(node.address, rawValue);
            } else {
                await this.ocd.writeMemory32(node.address, rawValue);
            }
        } catch (err: any) {
            this.emit({ type: 'error', errorCode: 'write_failed', message: `Write failed: ${err.message}` });
        }
    }

    async refreshSymbols(): Promise<void> {
        const names = this.watchList.map(n => n.name);
        this.watchList = [];
        for (const name of names) {
            await this.addWatch(name, false);
        }
    }

    // ── Polling ────────────────────────────────────────────────

    private startPolling(): void {
        if (this.pollTimer) { return; }
        const interval = vscode.workspace.getConfiguration('livewatch').get('pollInterval', 200);
        this.pollTimer = setInterval(() => this.pollOnce(), interval);
    }

    private stopPolling(): void {
        if (this.pollTimer) {
            clearInterval(this.pollTimer);
            this.pollTimer = null;
        }
    }

    togglePause(): void {
        this.paused = !this.paused;
        this.emit({ type: 'pauseChange', paused: this.paused });
    }

    isPaused(): boolean {
        return this.paused;
    }

    private async pollOnce(): Promise<void> {
        if (this.paused || this.polling || this.disposed) { return; }
        if (this.connectionState !== 'connected') { return; }

        this.polling = true;
        try {
            let anyChanged = false;
            for (const root of this.watchList) {
                if (root.error) { continue; }
                const changed = await this.readNodeValues(root);
                if (changed) { anyChanged = true; }
            }
            if (anyChanged) {
                this.emitTree();
            }
        } catch (err: any) {
            const message = err instanceof Error ? err.message : String(err);
            const isConnectionIssue =
                /not connected|connection|econnrefused|timeout|closed/i.test(message);

            if (isConnectionIssue) {
                // Connection lost — mark disconnected so user can reconnect
                this.stopPolling();
                this.connectionState = 'disconnected';
                this.emitConnection();
                this.scheduleReconnect();
                return;
            }

            this.emit({ type: 'error', errorCode: 'read_failed', message: `Memory read failed: ${message}` });
        } finally {
            this.polling = false;
        }
    }

    /**
     * Read memory for a node and all its children.
     * For struct nodes, read the entire block at once for efficiency.
     * Returns true if any value changed.
     * Throws on connection errors so pollOnce can detect disconnect.
     */
    private async readNodeValues(node: WatchNode): Promise<boolean> {
        if (node.address === undefined || node.address === null || node.size === 0) { return false; }

        const wordCount = Math.ceil(node.size / 4);
        const words = await this.ocd.readMemory32(node.address, wordCount);
        if (words.length === 0) { return false; }

        return this.applyValues(node, words, node.address);
    }

    /**
     * Recursively apply read values to a node tree.
     * `words` is the full memory block, `blockBase` is the starting address.
     */
    private applyValues(node: WatchNode, words: number[], blockBase: number): boolean {
        let anyChanged = false;

        if (node.children.length === 0) {
            if (node.size <= 0 || node.address <= 0) {
                node.changed = false;
                return false;
            }
            // Leaf node — extract value from the word array
            const byteOffset = node.address - blockBase;
            const wordIndex = Math.floor(byteOffset / 4);
            if (wordIndex >= 0 && wordIndex < words.length) {
                let rawWord = words[wordIndex];

                // For sub-word types, mask appropriately
                const intraWordOffset = byteOffset % 4;
                if (node.size === 1) {
                    rawWord = (rawWord >>> (intraWordOffset * 8)) & 0xFF;
                } else if (node.size === 2) {
                    rawWord = (rawWord >>> (intraWordOffset * 8)) & 0xFFFF;
                }

                const prevRaw = node.rawValue;
                node.rawValue = rawWord;
                const newValue = formatValue(node, rawWord);

                if (node.value !== newValue) {
                    node.changed = true;
                    anyChanged = true;
                } else {
                    node.changed = false;
                }
                node.value = newValue;
            }
        } else {
            // Parent node — recurse into children
            node.changed = false;
            for (const child of node.children) {
                const childChanged = this.applyValues(child, words, blockBase);
                if (childChanged) { anyChanged = true; }
            }
        }

        return anyChanged;
    }

    // ── Node lookup helpers ────────────────────────────────────

    private findNodeInList(nodeId: string): WatchNode | null {
        for (const root of this.watchList) {
            const found = this.findNode(root, nodeId);
            if (found) { return found; }
        }
        return null;
    }

    private findNode(node: WatchNode, nodeId: string): WatchNode | null {
        if (node.id === nodeId) { return node; }
        for (const child of node.children) {
            const found = this.findNode(child, nodeId);
            if (found) { return found; }
        }
        return null;
    }

    private findRootForId(nodeId: string): WatchNode | null {
        for (const root of this.watchList) {
            if (root.id === nodeId || this.findNode(root, nodeId) !== null) {
                return root;
            }
        }
        return null;
    }

    // ── Persistence ────────────────────────────────────────────

    private saveWatchList(): void {
        const names = this.watchList.map(n => n.name);
        this.context.workspaceState.update('livewatch.variables', names);
    }

    // ── Current state ──────────────────────────────────────────

    getRows(): ViewRow[] {
        return flattenTree(this.watchList);
    }

    private scheduleReconnect(): void {
        if (this.disposed) { return; }
        if (this.connectionState === 'connected' || this.connectionState === 'connecting') { return; }
        if (this.reconnectTimer || this.reconnectInFlight) { return; }

        const span = LiveWatchService.RECONNECT_MAX_MS - LiveWatchService.RECONNECT_MIN_MS + 1;
        const delay = LiveWatchService.RECONNECT_MIN_MS + Math.floor(Math.random() * span);

        this.reconnectTimer = setTimeout(async () => {
            this.reconnectTimer = null;
            if (this.disposed || this.connectionState === 'connected' || this.connectionState === 'connecting') {
                return;
            }

            this.reconnectInFlight = true;
            try {
                await this.tryConnect(true);
            } finally {
                this.reconnectInFlight = false;
                if (!this.disposed && this.connectionState === 'disconnected') {
                    this.scheduleReconnect();
                }
            }
        }, delay);
    }

    private stopReconnectLoop(): void {
        if (this.reconnectTimer) {
            clearTimeout(this.reconnectTimer);
            this.reconnectTimer = null;
        }
    }

    // ── Dispose ────────────────────────────────────────────────

    dispose(): void {
        this.disposed = true;
        this.stopReconnectLoop();
        this.stopPolling();
        this.ocd.disconnect();
        for (const d of this.disposables) { d.dispose(); }
    }
}
