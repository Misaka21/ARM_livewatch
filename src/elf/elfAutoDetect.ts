import * as vscode from 'vscode';
import * as path from 'path';
import * as fs from 'fs';

/**
 * Auto-detect the ELF file path by checking multiple sources:
 *   1. livewatch.elfPath setting (explicit, highest priority)
 *   2. launch.json cortex-debug "executable" field
 *   3. Glob search for .elf files in common build directories
 *
 * Returns the resolved absolute path, or '' if nothing found.
 */
export async function autoDetectElfPath(): Promise<string> {
    // 1. Check explicit setting
    const configured = vscode.workspace.getConfiguration('livewatch').get<string>('elfPath', '');
    if (configured) {
        const abs = resolveWorkspacePath(configured);
        if (abs && fs.existsSync(abs)) { return abs; }
    }

    // 2. Read from launch.json cortex-debug configurations
    const fromLaunch = await readFromLaunchJson();
    if (fromLaunch) { return fromLaunch; }

    // 3. Glob search for .elf files in workspace
    const fromGlob = await searchForElfFiles();
    if (fromGlob) { return fromGlob; }

    return '';
}

/**
 * Read the "executable" field from cortex-debug launch configurations.
 */
async function readFromLaunchJson(): Promise<string | null> {
    const workspaceFolder = vscode.workspace.workspaceFolders?.[0];
    if (!workspaceFolder) { return null; }

    const launchConfig = vscode.workspace.getConfiguration('launch', workspaceFolder.uri);
    const configurations = launchConfig.get<any[]>('configurations', []);

    for (const config of configurations) {
        // Check cortex-debug, cppdbg, and platformio configurations
        if (config.type === 'cortex-debug' || config.type === 'cppdbg' || config.type === 'platformio-debug') {
            const exe: string | undefined = config.executable || config.program;
            if (exe) {
                const resolved = resolveVariables(exe, workspaceFolder);
                if (fs.existsSync(resolved)) {
                    return resolved;
                }
            }
        }
    }

    return null;
}

/**
 * Search workspace for ELF files in common build output directories.
 * Supports .elf, .axf (Keil), .out (IAR) — all are ELF format.
 * Picks the most recently modified one.
 */
async function searchForElfFiles(): Promise<string | null> {
    const patterns = [
        // CMake
        '**/build/**/*.elf',
        '**/cmake-build-*/**/*.elf',
        // STM32CubeIDE
        '**/Debug/**/*.elf',
        '**/Release/**/*.elf',
        // PlatformIO
        '**/.pio/build/**/*.elf',
        // Keil MDK (.axf is ELF format)
        '**/Objects/**/*.axf',
        '**/Listings/**/*.axf',
        // IAR (.out is ELF format)
        '**/Debug/Exe/**/*.out',
        '**/Release/Exe/**/*.out',
        // Meson
        '**/builddir/**/*.elf',
        // Generic
        '**/out/**/*.elf',
        '**/output/**/*.elf',
        '**/bin/**/*.elf',
    ];

    let bestPath: string | null = null;
    let bestMtime = 0;

    for (const pattern of patterns) {
        const uris = await vscode.workspace.findFiles(pattern, '**/node_modules/**', 10);
        for (const uri of uris) {
            try {
                const stat = fs.statSync(uri.fsPath);
                if (stat.mtimeMs > bestMtime) {
                    bestMtime = stat.mtimeMs;
                    bestPath = uri.fsPath;
                }
            } catch {
                // skip
            }
        }
    }

    return bestPath;
}

/**
 * Resolve a path relative to the workspace root.
 */
function resolveWorkspacePath(p: string): string | null {
    if (path.isAbsolute(p)) { return p; }
    const root = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
    if (!root) { return null; }
    return path.resolve(root, p);
}

/**
 * Resolve VS Code variables like ${workspaceFolder}, ${workspaceRoot}, ${workspaceFolderBasename}.
 */
function resolveVariables(value: string, folder: vscode.WorkspaceFolder): string {
    let result = value;
    result = result.replace(/\$\{workspaceFolder\}/g, folder.uri.fsPath);
    result = result.replace(/\$\{workspaceRoot\}/g, folder.uri.fsPath);
    result = result.replace(/\$\{workspaceFolderBasename\}/g, path.basename(folder.uri.fsPath));
    // If still relative, resolve against workspace
    if (!path.isAbsolute(result)) {
        result = path.resolve(folder.uri.fsPath, result);
    }
    return result;
}
