const { test } = require('node:test');
const assert = require('node:assert/strict');
const Module = require('node:module');
const { readFileSync } = require('node:fs');
const vm = require('node:vm');
const manifest = require('../package.json');

const handlers = new Map();
let provider;
let instance;
class ServiceFixture {
    connections = 0;
    automatic = 0;
    paused = false;
    constructor() { instance = this; }
    onEvent(listener) { this.listener = listener; }
    async tryConnect(silent) { this.connections++; this.silent = silent; }
    async autoConnect() { this.automatic++; }
    togglePause() { this.paused = !this.paused; }
    getRows() { return []; }
    getConnectionState() { return 'disconnected'; }
    isPaused() { return this.paused; }
    getElfPath() { return ''; }
    dispose() {}
}
const vscode = {
    Uri: { joinPath: (...parts) => parts.join('/') },
    commands: {
        registerCommand: (id, handler) => { handlers.set(id, handler); return { dispose() {} }; },
        executeCommand: async () => {},
    },
    window: {
        registerWebviewViewProvider: (_id, value) => { provider = value; return { dispose() {} }; },
    },
};
const originalLoad = Module._load;
let activate;
try {
    Module._load = function (request, parent, isMain) {
        if (request === 'vscode') { return vscode; }
        if (request === './service/liveWatchService' || request === '../service/liveWatchService') {
            return { LiveWatchService: ServiceFixture };
        }
        return originalLoad.call(this, request, parent, isMain);
    };
    ({ activate } = require('../out/extension'));
} finally {
    Module._load = originalLoad;
}

test('webview retains Connect and Pause/Resume without open/close controls', () => {
    const posted = [];
    const elements = new Map();
    const dot = { className: '' };
    const label = { textContent: '' };
    function element(id) {
        if (id === 'btn-open' || id === 'btn-close') { return null; }
        if (!elements.has(id)) {
            const listeners = new Map();
            elements.set(id, {
                disabled: false, textContent: '',
                addEventListener: (event, handler) => listeners.set(event, handler),
                querySelector(selector) {
                    if (selector === '.status-dot') { return dot; }
                    return label;
                },
                click() {
                    if (!this.disabled) { listeners.get('click')(); }
                },
            });
        }
        return elements.get(id);
    }
    let receive;
    vm.runInNewContext(readFileSync(require.resolve('../media/main.js'), 'utf8'), {
        acquireVsCodeApi: () => ({ postMessage: message => posted.push(message.type) }),
        document: {
            getElementById: element,
            querySelector: () => null,
            addEventListener() {},
        },
        window: { addEventListener: (_event, handler) => { receive = handler; } },
    });
    assert.deepEqual(posted, ['ready']);
    element('btn-connect').click();
    assert.equal(posted.at(-1), 'connect');
    receive({ data: { type: 'connectionState', state: 'connecting' } });
    assert.equal(element('btn-connect').disabled, true);
    assert.equal(element('btn-pause').disabled, true);
    assert.equal(dot.className, 'status-dot connecting');
    assert.equal(label.textContent, 'Connecting...');
    const sentBefore = posted.length;
    element('btn-connect').click();
    assert.equal(posted.length, sentBefore);
    receive({ data: { type: 'connectionState', state: 'disconnected' } });
    assert.equal(element('btn-connect').disabled, false);
    assert.equal(label.textContent, 'Connect');
    receive({ data: { type: 'connectionState', state: 'connected' } });
    assert.equal(element('btn-connect').disabled, true);
    assert.equal(label.textContent, 'Connected');
    assert.equal(element('btn-pause').disabled, false);
    receive({ data: { type: 'pauseState', paused: true } });
    assert.equal(element('btn-connect').disabled, true);
    assert.equal(element('btn-pause-label').textContent, 'Resume');
    assert.equal(element('status-text').textContent, 'Paused');
    element('btn-pause').click();
    assert.equal(posted.at(-1), 'togglePause');
});

test('removed title-bar and command-palette actions stay absent; external OpenOCD connection remains', t => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    activate({ extensionUri: '/extension', subscriptions: [] });
    for (const id of ['livewatch.open', 'livewatch.close']) {
        assert.equal(manifest.contributes.commands.some(command => command.command === id), false);
        const menus = manifest.contributes.menus?.['view/title'] || [];
        assert.equal(menus.some(menu => menu.command === id), false);
        assert.equal(handlers.has(id), false);
    }
    assert.ok(handlers.has('livewatch.pausePolling'));
    assert.ok(handlers.has('livewatch.resumePolling'));
    let receive;
    const posted = [];
    const webview = {
        cspSource: 'test-source',
        asWebviewUri: uri => uri,
        onDidReceiveMessage: callback => { receive = callback; },
        postMessage: message => posted.push(message),
    };
    provider.resolveWebviewView({ webview, visible: true, onDidChangeVisibility() {} }, {}, {});
    assert.equal(instance.automatic, 1);
    assert.match(webview.html, /id="btn-connect"[^>]*aria-label="Connect to OpenOCD"/);
    assert.doesNotMatch(webview.html, /id="btn-(?:open|close)"/);
    receive({ type: 'openLiveWatch' });
    receive({ type: 'closeLiveWatch' });
    assert.equal(instance.connections, 0);
    receive({ type: 'connect' });
    assert.equal(instance.connections, 1);
    assert.equal(instance.silent, false);
    instance.listener({ type: 'connectionChange', connectionState: 'connecting' });
    assert.deepEqual(posted.at(-1), { type: 'connectionState', state: 'connecting' });
});
