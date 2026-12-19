'use strict';

/**
 * Unit tests for the send logic. fetch is replaced by a stub, no Open-WA server is needed.
 */

const { expect } = require('chai');
const sinon = require('sinon');
const {
    sendMessage,
    toButtonAnswer,
    defaultFilename,
    normalizeServerUrl,
    normalizeChatId,
    maskPhone,
    shortenText,
} = require('./lib/send');
const { checkSession, resolveContactPhone } = require('./lib/connection');
const { ensureSessionStarted, fetchQrCode, qrCodeHtml } = require('./lib/session');
const {
    dockerServerUrl,
    dockerPort,
    dockerBind,
    generateApiKey,
    isVersionAtLeast,
    installedPluginVersion,
} = require('./lib/docker');

/**
 * Creates the context sendMessage needs, with a stubbed logger.
 *
 * @param {Record<string, unknown>} [overrides] - properties to override
 */
function createCtx(overrides = {}) {
    return {
        serverUrl: 'http://openwa:2785',
        sessionId: 'mySession',
        apiToken: 'secret',
        log: { info: sinon.stub(), warn: sinon.stub(), error: sinon.stub(), debug: sinon.stub() },
        ...overrides,
    };
}

/**
 * @param {number} status - HTTP status
 * @param {unknown} body - response body
 */
function fakeResponse(status, body) {
    return {
        ok: status >= 200 && status < 300,
        status,
        text: async () => (typeof body === 'string' ? body : JSON.stringify(body)),
    };
}

describe('helpers', () => {
    it('normalizeServerUrl removes trailing slashes and whitespace', () => {
        expect(normalizeServerUrl(' http://host:2785/ ')).to.equal('http://host:2785');
        expect(normalizeServerUrl('http://host:2785//')).to.equal('http://host:2785');
        expect(normalizeServerUrl(undefined)).to.equal('');
    });

    it('defaultFilename uses the extension of the MIME type', () => {
        expect(defaultFilename('image', 'image/jpeg')).to.equal('image.jpg');
        expect(defaultFilename('audio', 'audio/ogg; codecs=opus')).to.equal('audio.ogg');
        expect(defaultFilename('document', 'application/pdf')).to.equal('document.pdf');
        expect(defaultFilename('document', 'text/csv')).to.equal('document.pdf');
    });
});

describe('log masking', () => {
    it('masks phone numbers and keeps the last 3 digits', () => {
        expect(maskPhone('4917612345678@c.us')).to.equal('**********678@c.us');
        expect(maskPhone('chat 4917612345678@c.us from 4915112345')).to.equal(
            'chat **********678@c.us from *******345',
        );
        expect(maskPhone('session 12345')).to.equal('session 12345');
        expect(maskPhone(undefined)).to.equal('');
    });

    it('shortens long message texts', () => {
        expect(shortenText('short')).to.equal("'short'");
        expect(shortenText('This is a rather long message text')).to.equal("'This is a rather lon…' (34 chars)");
    });
});

describe('normalizeChatId', () => {
    it('keeps ids that already contain @', () => {
        expect(normalizeChatId('4915112345678@c.us', 'private')).to.deep.equal({ chatId: '4915112345678@c.us' });
        expect(normalizeChatId('123456789@lid', 'private')).to.deep.equal({ chatId: '123456789@lid' });
        expect(normalizeChatId('120363000000000000@g.us', 'private')).to.deep.equal({
            chatId: '120363000000000000@g.us',
        });
    });

    it('cleans up phone numbers', () => {
        expect(normalizeChatId('+49 151 123-456 78', 'private')).to.deep.equal({ chatId: '4915112345678@c.us' });
        expect(normalizeChatId('0049 (151) 12345678', 'private')).to.deep.equal({ chatId: '4915112345678@c.us' });
        expect(normalizeChatId(4915112345678, 'private')).to.deep.equal({ chatId: '4915112345678@c.us' });
    });

    it('rejects numbers without country code and invalid input', () => {
        expect(normalizeChatId('0151 12345678', 'private')).to.have.property('error');
        expect(normalizeChatId('Max', 'private')).to.have.property('error');
        expect(normalizeChatId('  ', 'private')).to.deep.equal({ error: 'Empty recipient' });
    });

    it('builds group ids', () => {
        expect(normalizeChatId('123456789-1620000000', 'group')).to.deep.equal({ chatId: '123456789-1620000000@g.us' });
        expect(normalizeChatId('my group', 'group')).to.have.property('error');
    });
});

describe('checkSession', () => {
    let fetchStub;
    const ctx = { serverUrl: 'http://openwa:2785', sessionId: 'my-bot', apiToken: 'secret' };

    beforeEach(() => {
        fetchStub = sinon.stub(global, 'fetch');
    });

    afterEach(() => {
        sinon.restore();
    });

    it('is connected when the session is ready', async () => {
        fetchStub.resolves(fakeResponse(200, { id: 'my-bot', status: 'ready' }));
        const result = await checkSession(ctx);
        expect(result).to.include({ connected: true, status: 'ready', sessionId: 'my-bot' });
        expect(fetchStub.firstCall.args[0]).to.equal('http://openwa:2785/api/sessions/my-bot');
    });

    it('is not connected while the session waits for the QR code', async () => {
        fetchStub.resolves(fakeResponse(200, { id: 'my-bot', status: 'qr_ready' }));
        const result = await checkSession(ctx);
        expect(result).to.include({ connected: false, status: 'qr_ready' });
        expect(result.reason).to.contain('QR');
    });

    it('resolves a session name to its id', async () => {
        fetchStub.onFirstCall().resolves(fakeResponse(404, { message: 'not found' }));
        fetchStub.onSecondCall().resolves(fakeResponse(200, [{ id: 'abc-123', name: 'my-bot', status: 'ready' }]));
        const result = await checkSession(ctx);
        expect(result).to.include({ connected: true, sessionId: 'abc-123' });
        expect(fetchStub.secondCall.args[0]).to.equal('http://openwa:2785/api/sessions?name=my-bot');
    });

    it('resolves the configured name again when the session was recreated with a new id', async () => {
        fetchStub.onFirstCall().resolves(fakeResponse(404, { message: 'not found' }));
        fetchStub.onSecondCall().resolves(fakeResponse(200, [{ id: 'new-456', name: 'my-bot', status: 'ready' }]));
        const result = await checkSession({ ...ctx, sessionId: 'old-123', sessionName: 'my-bot' });
        expect(result).to.include({ connected: true, sessionId: 'new-456' });
        expect(fetchStub.firstCall.args[0]).to.equal('http://openwa:2785/api/sessions/old-123');
        expect(fetchStub.secondCall.args[0]).to.equal('http://openwa:2785/api/sessions?name=my-bot');
    });

    it('reports an unknown session', async () => {
        fetchStub.onFirstCall().resolves(fakeResponse(404, { message: 'not found' }));
        fetchStub.onSecondCall().resolves(fakeResponse(200, []));
        const result = await checkSession(ctx);
        expect(result.connected).to.be.false;
        expect(result.reason).to.contain('not found');
    });

    it('reports a rejected API key', async () => {
        fetchStub.resolves(fakeResponse(401, { message: 'Unauthorized' }));
        const result = await checkSession(ctx);
        expect(result.connected).to.be.false;
        expect(result.reason).to.contain('API key');
    });

    it('falls back to validating the key when it may not read sessions', async () => {
        fetchStub.onFirstCall().resolves(fakeResponse(403, { message: 'Forbidden' }));
        fetchStub.onSecondCall().resolves(fakeResponse(200, { valid: true }));
        const result = await checkSession(ctx);
        expect(result).to.include({ connected: true, status: 'unknown' });
        expect(fetchStub.secondCall.args[0]).to.equal('http://openwa:2785/api/auth/validate');
    });

    it('reports network errors', async () => {
        fetchStub.rejects(Object.assign(new Error('fetch failed'), { cause: { code: 'ECONNREFUSED' } }));
        const result = await checkSession(ctx);
        expect(result.connected).to.be.false;
        expect(result.reason).to.equal('fetch failed (ECONNREFUSED)');
        expect(result.unreachable).to.be.true;
    });

    it('reports a reachable server without configured session as such, not as unreachable', async () => {
        fetchStub.resolves(fakeResponse(200, { valid: true }));
        const result = await checkSession({ ...ctx, sessionId: '' });
        expect(result).to.include({ connected: false, noSession: true });
        expect(result.unreachable).to.be.undefined;
        expect(fetchStub.firstCall.args[0]).to.equal('http://openwa:2785/api/auth/validate');
    });

    it('does not mark a server that answers with an error as unreachable', async () => {
        fetchStub.resolves(fakeResponse(500, { message: 'boom' }));
        const result = await checkSession(ctx);
        expect(result.connected).to.be.false;
        expect(result.unreachable).to.be.undefined;
    });
});

describe('sendMessage', () => {
    let fetchStub;

    beforeEach(() => {
        fetchStub = sinon.stub(global, 'fetch').resolves(fakeResponse(200, { messageId: 'ABC', timestamp: 123 }));
    });

    afterEach(() => {
        sinon.restore();
    });

    /** Returns the request that was sent to Open-WA */
    function sentRequest() {
        const [url, options] = fetchStub.firstCall.args;
        return { url, body: JSON.parse(options.body) };
    }

    it('sends a text message and answers with an object', async () => {
        const result = await sendMessage(createCtx(), { to: '4915112345678', text: 'Hallo' });

        const { url, body } = sentRequest();
        expect(url).to.equal('http://openwa:2785/api/sessions/mySession/messages/send-text');
        expect(body).to.deep.equal({ chatId: '4915112345678@c.us', text: 'Hallo' });
        expect(result).to.deep.equal({ success: true, status: 200, id: 'ABC', timestamp: 123 });
    });

    it('uses a group chat when Blockly sends chatType "group"', async () => {
        await sendMessage(createCtx(), { to: '123-456', text: 'Hi', chatType: 'group' });
        expect(sentRequest().body.chatId).to.equal('123-456@g.us');
    });

    it('uses a group chat when a script sends type "group"', async () => {
        await sendMessage(createCtx(), { to: '123-456', text: 'Hi', type: 'group' });
        expect(sentRequest().body.chatId).to.equal('123-456@g.us');
    });

    it('keeps a chat ID that already has a suffix', async () => {
        await sendMessage(createCtx(), { to: '123-456@g.us', text: 'Hi' });
        expect(sentRequest().body.chatId).to.equal('123-456@g.us');
    });

    it('sends each media type to its own endpoint', async () => {
        for (const [msgType, endpoint] of [
            ['image', 'send-image'],
            ['video', 'send-video'],
            ['audio', 'send-audio'],
            ['document', 'send-document'],
        ]) {
            fetchStub.resetHistory();
            await sendMessage(createCtx(), { to: '49151', msgType, url: 'http://x/file' });
            expect(sentRequest().url).to.equal(`http://openwa:2785/api/sessions/mySession/messages/${endpoint}`);
        }
    });

    it('sends only the given media source and a custom file name', async () => {
        await sendMessage(createCtx(), {
            to: '49151',
            msgType: 'document',
            base64: 'AAAA',
            mimeType: 'text/csv',
            filename: 'report.csv',
        });
        const { body } = sentRequest();
        expect(body).to.not.have.property('url');
        expect(body.base64).to.equal('AAAA');
        expect(body.filename).to.equal('report.csv');
        expect(body.mimetype).to.equal('text/csv');
    });

    it('does not send a caption for audio', async () => {
        await sendMessage(createCtx(), { to: '49151', msgType: 'audio', url: 'http://x/a.mp3', caption: 'x' });
        expect(sentRequest().body).to.not.have.property('caption');
    });

    it('answers with an error object when the recipient is empty', async () => {
        const result = await sendMessage(createCtx(), { to: ' ', text: 'Hi' });
        expect(fetchStub.called).to.be.false;
        expect(result).to.deep.equal({ success: false, error: 'Empty recipient' });
    });

    it('answers with an error object when media data is missing', async () => {
        const result = await sendMessage(createCtx(), { to: '49151', msgType: 'image' });
        expect(fetchStub.called).to.be.false;
        expect(result).to.include({ success: false });
    });

    it('answers with an error object when no session ID is configured', async () => {
        const result = await sendMessage(createCtx({ sessionId: '' }), { to: '49151', text: 'Hi' });
        expect(fetchStub.called).to.be.false;
        expect(result).to.include({ success: false });
    });

    it('answers with an error object for an unknown message type', async () => {
        const result = await sendMessage(createCtx(), { to: '49151', text: 'Hi', msgType: 'sticker' });
        expect(fetchStub.called).to.be.false;
        expect(result).to.include({ success: false });
    });

    it('answers with an error object when Open-WA returns an error', async () => {
        fetchStub.resolves(fakeResponse(401, { message: 'Unauthorized' }));
        const result = await sendMessage(createCtx(), { to: '49151', text: 'Hi' });
        expect(result).to.deep.equal({ success: false, status: 401, error: { message: 'Unauthorized' } });
    });

    it('answers with an error object when the request fails', async () => {
        fetchStub.rejects(new Error('fetch failed'));
        const result = await sendMessage(createCtx(), { to: '49151', text: 'Hi' });
        expect(result).to.deep.equal({ success: false, error: 'fetch failed' });
    });
});

describe('docker helpers', () => {
    it('reaches the container on the published address', () => {
        expect(dockerServerUrl({ dockerBind: '127.0.0.1', dockerPort: 2785 })).to.equal('http://127.0.0.1:2785');
        expect(dockerServerUrl({ dockerBind: '192.168.1.5', dockerPort: '3000' })).to.equal('http://192.168.1.5:3000');
        expect(dockerServerUrl({ dockerBind: 'fd00::5', dockerPort: 2785 })).to.equal('http://[fd00::5]:2785');
    });

    it('uses the loopback address for all interfaces and defaults for missing values', () => {
        expect(dockerServerUrl({ dockerBind: '0.0.0.0', dockerPort: 2785 })).to.equal('http://127.0.0.1:2785');
        expect(dockerServerUrl({ dockerBind: '::', dockerPort: 2785 })).to.equal('http://127.0.0.1:2785');
        expect(dockerServerUrl({})).to.equal('http://127.0.0.1:2785');
    });

    it('checks the Docker port and address', () => {
        expect(dockerPort({ dockerPort: 3000 })).to.deep.equal({ port: 3000, error: '' });
        expect(dockerPort({ dockerPort: ' 3000 ' })).to.deep.equal({ port: 3000, error: '' });
        expect(dockerPort({})).to.deep.equal({ port: 2785, error: '' });
        expect(dockerPort({ dockerPort: '' })).to.deep.equal({ port: 2785, error: '' });
        for (const invalid of [0, 65536, -1, 80.5, 'abc']) {
            const result = dockerPort({ dockerPort: invalid });
            expect(result.port, String(invalid)).to.equal(2785);
            expect(result.error, String(invalid)).to.contain('1 to 65535');
        }
        expect(dockerBind({})).to.equal('127.0.0.1');
        expect(dockerBind({ dockerBind: ' 0.0.0.0 ' })).to.equal('0.0.0.0');
    });

    it('generates keys long enough for Open-WA', () => {
        const key = generateApiKey();
        expect(key).to.match(/^[0-9a-f]{64}$/);
        expect(generateApiKey()).to.not.equal(key);
    });

    it('compares versions', () => {
        expect(isVersionAtLeast('1.5.0', '1.5.0')).to.be.true;
        expect(isVersionAtLeast('1.10.0', '1.5.0')).to.be.true;
        expect(isVersionAtLeast('2.0.0-beta.1', '1.5.0')).to.be.true;
        expect(isVersionAtLeast('1.4.9', '1.5.0')).to.be.false;
        expect(isVersionAtLeast('', '1.5.0')).to.be.false;
    });

    it('finds the installed docker plugin', () => {
        expect(installedPluginVersion()).to.match(/^\d+\.\d+\.\d+/);
    });
});

describe('docker-compose.yaml', () => {
    const { readFileSync } = require('node:fs');
    const compose = readFileSync(`${__dirname}/docker-compose.yaml`, 'utf8');
    const ioPackage = require('./io-package.json');

    it('pins the image to a version and a digest', () => {
        expect(compose).to.match(/image: ghcr\.io\/rmyndharis\/openwa:\d+\.\d+\.\d+@sha256:[0-9a-f]{64}/);
    });

    it('only uses settings that exist in the native configuration', () => {
        const used = [...compose.matchAll(/\$\{config\.([a-zA-Z0-9]+)/g)].map(m => m[1]);
        expect(used).to.include.members(['dockerEnabled', 'apiToken', 'dockerBind', 'dockerPort', 'dockerEngine']);
        for (const attr of used) {
            expect(ioPackage.native, attr).to.have.property(attr);
        }
    });

    it('is declared for the docker plugin and shipped with the package', () => {
        expect(ioPackage.common.plugins.docker.iobDockerComposeFiles).to.deep.equal(['docker-compose.yaml']);
        expect(require('./package.json').files).to.include('docker-compose.yaml');
        expect(ioPackage.encryptedNative).to.include('apiToken');
    });
});

describe('session', () => {
    let fetchStub;
    const ctx = { serverUrl: 'http://openwa:2785', apiToken: 'secret' };
    const QR = 'data:image/png;base64,iVBORw0KGgo=';

    beforeEach(() => {
        fetchStub = sinon.stub(global, 'fetch');
    });

    afterEach(() => {
        sinon.restore();
    });

    it('creates and starts a session that does not exist', async () => {
        fetchStub.onCall(0).resolves(fakeResponse(404, { message: 'not found' }));
        fetchStub.onCall(1).resolves(fakeResponse(200, []));
        fetchStub.onCall(2).resolves(fakeResponse(201, { id: 'abc-1', name: 'iobroker', status: 'created' }));
        fetchStub.onCall(3).resolves(fakeResponse(200, { id: 'abc-1', status: 'initializing' }));

        const result = await ensureSessionStarted(ctx, '');

        expect(result).to.include({ created: true, started: true, name: 'iobroker' });
        expect(fetchStub.getCall(2).args[0]).to.equal('http://openwa:2785/api/sessions');
        expect(fetchStub.getCall(2).args[1]).to.include({ method: 'POST', body: '{"name":"iobroker"}' });
        expect(fetchStub.getCall(3).args[0]).to.equal('http://openwa:2785/api/sessions/abc-1/start');
    });

    it('starts an existing stopped session found by name', async () => {
        fetchStub.onCall(0).resolves(fakeResponse(400, { message: 'invalid id' }));
        fetchStub.onCall(1).resolves(fakeResponse(200, [{ id: 'abc-2', name: 'my-bot', status: 'disconnected' }]));
        fetchStub.onCall(2).resolves(fakeResponse(200, {}));

        const result = await ensureSessionStarted(ctx, 'my-bot');

        expect(result).to.include({ created: false, started: true });
        expect(fetchStub.getCall(2).args[0]).to.equal('http://openwa:2785/api/sessions/abc-2/start');
    });

    it('does not start a session that is already linked', async () => {
        fetchStub.resolves(fakeResponse(200, { id: 'abc-3', name: 'my-bot', status: 'ready' }));

        const result = await ensureSessionStarted(ctx, 'abc-3');

        expect(result).to.include({ created: false, started: false });
        expect(fetchStub.calledOnce).to.be.true;
    });

    it('accepts a session that is already starting', async () => {
        fetchStub.onCall(0).resolves(fakeResponse(200, { id: 'abc-4', name: 'x', status: 'failed' }));
        fetchStub.onCall(1).resolves(fakeResponse(400, { message: 'Session already started' }));

        const result = await ensureSessionStarted(ctx, 'abc-4');

        expect(result).to.not.have.property('error');
        expect(result.started).to.be.true;
    });

    it('rejects names Open-WA does not accept', async () => {
        fetchStub.onCall(0).resolves(fakeResponse(404, {}));
        fetchStub.onCall(1).resolves(fakeResponse(200, []));

        const result = await ensureSessionStarted(ctx, 'my bot!');

        expect(result.error).to.contain('no valid session name');
        expect(fetchStub.calledTwice).to.be.true;
    });

    it('reports a rejected API key and failed requests', async () => {
        fetchStub.resolves(fakeResponse(401, { message: 'Unauthorized' }));
        expect((await ensureSessionStarted(ctx, 'abc')).error).to.contain('401');

        fetchStub.rejects(Object.assign(new Error('fetch failed'), { cause: { code: 'ECONNREFUSED' } }));
        expect((await ensureSessionStarted(ctx, 'abc')).error).to.equal('fetch failed (ECONNREFUSED)');
    });

    it('reads the QR code', async () => {
        fetchStub.resolves(fakeResponse(200, { qrCode: QR, status: 'qr_ready' }));
        expect(await fetchQrCode(ctx, 'abc-1')).to.deep.equal({ qrCode: QR, status: 'qr_ready' });
        expect(fetchStub.firstCall.args[0]).to.equal('http://openwa:2785/api/sessions/abc-1/qr');
    });

    it('returns no QR code while there is none', async () => {
        fetchStub.resolves(fakeResponse(400, { message: 'QR code not ready' }));
        expect(await fetchQrCode(ctx, 'abc-1')).to.deep.equal({});
    });

    it('ignores QR codes that are no image data URL', async () => {
        fetchStub.resolves(fakeResponse(200, { qrCode: 'javascript:alert(1)', status: 'qr_ready' }));
        expect((await fetchQrCode(ctx, 'abc-1')).qrCode).to.be.undefined;
    });

    it('builds the HTML only for an image data URL', () => {
        expect(qrCodeHtml(QR)).to.match(/^<img src="data:image\/png;base64,iVBORw0KGgo="/);
        expect(qrCodeHtml('data:image/png;base64,"><script>')).to.equal('');
        expect(qrCodeHtml(undefined)).to.equal('');
    });
});

describe('toButtonAnswer', () => {
    it('reports success', () => {
        expect(toButtonAnswer({ success: true, id: 'x' })).to.deep.equal({ result: 'TEXT_TEST_SENT' });
    });

    it('passes on error texts', () => {
        expect(toButtonAnswer({ success: false, error: 'Empty message' })).to.deep.equal({ error: 'Empty message' });
    });

    it('turns an error answer of Open-WA into a text', () => {
        expect(toButtonAnswer({ success: false, status: 401, error: { message: 'Unauthorized' } })).to.deep.equal({
            error: 'Unauthorized (status 401)',
        });
        expect(toButtonAnswer({ success: false, status: 400, error: { message: ['a', 'b'] } })).to.deep.equal({
            error: 'a, b (status 400)',
        });
        expect(toButtonAnswer({ success: false, status: 500, error: {} })).to.deep.equal({ error: '{} (status 500)' });
        expect(toButtonAnswer({ success: false, status: 502 })).to.deep.equal({
            error: 'Open-WA responded with status 502',
        });
    });
});

describe('receive: phoneDigits / allowlist', () => {
    const { phoneDigits, parseAllowlist, isAllowedSender } = require('./lib/receive');

    it('phoneDigits handles ids and entered numbers', () => {
        expect(phoneDigits('4915112345678@c.us')).to.equal('4915112345678');
        expect(phoneDigits('4915112345678:12@s.whatsapp.net')).to.equal('4915112345678');
        expect(phoneDigits('+49 151 1234-5678')).to.equal('4915112345678');
        expect(phoneDigits('0049151')).to.equal('49151');
        expect(phoneDigits('12345@lid')).to.equal('');
        expect(phoneDigits('123-456@g.us')).to.equal('');
        expect(phoneDigits('')).to.equal('');
    });

    it('parseAllowlist splits on comma, semicolon and lines', () => {
        const list = parseAllowlist('+49 151 1, 0049152;\n12345@LID\n');
        expect([...list.entries]).to.deep.equal(['491511', '49152', '12345@lid']);
        expect(list.all).to.equal(false);
        expect(parseAllowlist(' * ').all).to.equal(true);
    });

    it('isAllowedSender matches number, senderPhone and group author', () => {
        const list = parseAllowlist('4915112345678');
        expect(isAllowedSender({ from: '4915112345678@c.us' }, list)).to.equal(true);
        expect(isAllowedSender({ from: '999@lid', senderPhone: '4915112345678' }, list)).to.equal(true);
        expect(isAllowedSender({ from: '999@lid', senderPhone: null }, list)).to.equal(false);
        expect(isAllowedSender({ from: '1-2@g.us', isGroup: true, author: '4915112345678@c.us' }, list)).to.equal(true);
        expect(isAllowedSender({ from: '4915100000000@c.us' }, list)).to.equal(false);
        expect(isAllowedSender({ from: '4915100000000@c.us' }, parseAllowlist(''))).to.equal(false);
    });
});

describe('receive: MessageFilter', () => {
    const { MessageFilter, toStateValues, withoutMediaData, OWN_SEND_MEMORY } = require('./lib/receive');
    const own = '4915112345678@c.us';

    /**
     * @param {Record<string, unknown>} [options] - filter options
     */
    function createFilter(options = {}) {
        let time = 1000000;
        const filter = new MessageFilter({
            selfChat: true,
            groups: false,
            allowlist: '4917000000000',
            now: () => time,
            ...options,
        });
        filter.setOwnPhone('4915112345678');
        return { filter, advance: ms => (time += ms) };
    }

    it('accepts a message written in the chat with yourself', () => {
        const { filter } = createFilter();
        const msg = { id: 'A', from: own, to: own, chatId: own, fromMe: true, body: 'Status Aquarium?' };
        expect(filter.check('message.sent', msg).accept).to.equal(true);
    });

    it('recognises the own chat by equal from/to when the chat id is a privacy id', () => {
        const { filter } = createFilter();
        filter.setOwnPhone('');
        const msg = { id: 'A', from: '77@lid', to: '77@lid', chatId: '77@lid', fromMe: true, body: 'x' };
        expect(filter.check('message.sent', msg).accept).to.equal(true);
    });

    it('recognises the own chat under a privacy id once its phone number is known', () => {
        const { filter } = createFilter();
        const msg = {
            id: 'L1',
            from: '4915112345678@c.us',
            to: '95077758197966@lid',
            chatId: '95077758197966@lid',
            fromMe: true,
            body: 'Status Aquarium?',
        };
        expect(filter.idToResolve(msg)).to.equal('95077758197966@lid');
        expect(filter.check('message.sent', msg).accept).to.equal(false);
        filter.setIdPhone('95077758197966@lid', '4915112345678');
        expect(filter.idToResolve(msg)).to.equal('');
        expect(filter.check('message.sent', { ...msg, id: 'L2' }).accept).to.equal(true);

        const other = { ...msg, id: 'L3', to: '111@lid', chatId: '111@lid' };
        filter.setIdPhone('111@lid', '4917000000000');
        expect(filter.idToResolve(other)).to.equal('');
        expect(filter.check('message.sent', other).accept).to.equal(false);
        expect(filter.idToResolve({ ...msg, fromMe: false })).to.equal('');
    });

    it('ignores own messages to other chats and when the own chat is disabled', () => {
        const { filter } = createFilter();
        const toOther = { id: 'B', from: own, to: '4917000000000@c.us', chatId: '4917000000000@c.us', fromMe: true };
        expect(filter.check('message.sent', toOther).accept).to.equal(false);
        const off = createFilter({ selfChat: false }).filter;
        expect(off.check('message.sent', { id: 'C', from: own, to: own, chatId: own, fromMe: true }).accept).to.equal(
            false,
        );
    });

    it('ignores the echo of a text the adapter sent, but only once and only for a while', () => {
        const { filter, advance } = createFilter();
        const msg = id => ({ id, from: own, to: own, chatId: own, fromMe: true, body: 'Temp: 25 °C' });
        filter.rememberOwnSend('Temp: 25 °C');
        expect(filter.check('message.sent', msg('1')).accept).to.equal(false);
        expect(filter.check('message.sent', msg('2')).accept).to.equal(true);
        filter.rememberOwnSend('Temp: 25 °C');
        advance(OWN_SEND_MEMORY + 1);
        expect(filter.check('message.sent', msg('3')).accept).to.equal(true);
    });

    it('filters received messages by allowlist, groups and repeats', () => {
        const { filter } = createFilter();
        const allowed = { id: 'R1', from: '4917000000000@c.us', chatId: '4917000000000@c.us', body: 'hi' };
        expect(filter.check('message.received', allowed).accept).to.equal(true);
        expect(filter.check('message.received', allowed).accept).to.equal(false);
        expect(filter.check('message.received', { id: 'R2', from: '4918000000000@c.us' }).accept).to.equal(false);
        const group = { id: 'R3', from: '1-2@g.us', isGroup: true, author: '4917000000000@c.us' };
        expect(filter.check('message.received', group).accept).to.equal(false);
        const withGroups = createFilter({ groups: true }).filter;
        expect(withGroups.check('message.received', group).accept).to.equal(true);
        expect(filter.check('message.received', { id: 'S', from: 'status@broadcast' }).accept).to.equal(false);
    });

    it('toStateValues and withoutMediaData', () => {
        const values = toStateValues({
            id: 'X',
            from: '1-2@g.us',
            chatId: '1-2@g.us',
            author: '4917000000000@c.us',
            isGroup: true,
            body: 'hallo',
            type: 'chat',
            timestamp: 1750000000,
            contact: { pushName: 'Anna' },
        });
        expect(values).to.include({
            text: 'hallo',
            from: '4917000000000',
            fromName: 'Anna',
            chatId: '1-2@g.us',
            timestamp: 1750000000000,
            isGroup: true,
            fromMe: false,
            messageId: 'X',
        });
        const stripped = withoutMediaData({ id: 'M', media: { mimetype: 'image/png', data: 'AAAA' } });
        expect(stripped.media).to.deep.equal({ mimetype: 'image/png', sizeBytes: 3 });
    });
});

describe('receive: EventClient', () => {
    const { EventClient } = require('./lib/receive');
    const { EventEmitter } = require('node:events');

    it('subscribes on connect and passes events of its session only', () => {
        const socket = new EventEmitter();
        socket.emit = function (name, ...args) {
            if (name === 'message' && args[0] && args[0].type === 'subscribe') {
                this.sent = args[0];
                return true;
            }
            return EventEmitter.prototype.emit.call(this, name, ...args);
        };
        socket.disconnect = sinon.stub();
        const io = sinon.stub().returns(socket);
        const onEvent = sinon.stub();
        const onConnection = sinon.stub();
        const client = new EventClient({
            serverUrl: 'http://openwa:2785',
            apiToken: 'secret',
            sessionId: 'S1',
            events: ['message.received'],
            onEvent,
            onConnection,
            onError: sinon.stub(),
            io,
        });
        client.start();
        expect(io.firstCall.args[0]).to.equal('http://openwa:2785/events');
        expect(io.firstCall.args[1].auth).to.deep.equal({ apiKey: 'secret' });

        socket.emit('connect');
        expect(socket.sent).to.include({ type: 'subscribe', sessionId: 'S1' });
        socket.emit('message', { type: 'subscribed' });
        expect(onConnection.calledWith(true)).to.equal(true);

        socket.emit('message', {
            type: 'event',
            payload: { event: 'message.received', sessionId: 'S1', data: { id: 1 } },
        });
        socket.emit('message', {
            type: 'event',
            payload: { event: 'message.received', sessionId: 'S2', data: { id: 2 } },
        });
        expect(onEvent.callCount).to.equal(1);
        expect(onEvent.firstCall.args).to.deep.equal(['message.received', { id: 1 }]);

        client.stop();
        expect(socket.disconnect.calledOnce).to.equal(true);
    });
});

describe('resolveContactPhone', () => {
    afterEach(() => sinon.restore());
    const ctx = { serverUrl: 'http://openwa:2785', sessionId: 'S1', apiToken: 'secret' };

    it('returns the phone number of a privacy id', async () => {
        const stub = sinon
            .stub(global, 'fetch')
            .resolves(fakeResponse(200, { contactId: '9@lid', phone: '4915112345678' }));
        expect(await resolveContactPhone(ctx, '9@lid')).to.equal('4915112345678');
        expect(stub.firstCall.args[0]).to.equal('http://openwa:2785/api/sessions/S1/contacts/9%40lid/phone');
    });

    it('returns null for an unknown id and throws on errors', async () => {
        const stub = sinon.stub(global, 'fetch');
        stub.onFirstCall().resolves(fakeResponse(200, { contactId: '9@lid', phone: null }));
        stub.onSecondCall().resolves(fakeResponse(409, {}));
        expect(await resolveContactPhone(ctx, '9@lid')).to.equal(null);
        let error;
        try {
            await resolveContactPhone(ctx, '9@lid');
        } catch (e) {
            error = e;
        }
        expect(error).to.be.an('error');
    });
});

describe('privacy: no phone numbers or message texts in errors', () => {
    const { scrubSentryEvent, registerSentryFilter, safeErrorMessage } = require('./lib/sentry');
    const { EventClient } = require('./lib/receive');

    afterEach(() => sinon.restore());

    it('masks the number in errors of invalid recipients', () => {
        expect(normalizeChatId('0151 98765432', 'private').error).to.not.include('98765432');
        expect(normalizeChatId('49151123456x', 'private').error).to.not.include('49151123456');
        expect(normalizeChatId('491511234567 x', 'group').error).to.not.include('491511234567');
    });

    it('does not log the answer of Open-WA when it is no JSON', async () => {
        sinon.stub(global, 'fetch').resolves(fakeResponse(500, 'Fehler für 4915112345678: Hallo Welt'));
        const ctx = createCtx();
        await sendMessage(ctx, { to: '4915112345678', text: 'Hallo' });
        const warnings = ctx.log.warn.getCalls().map(call => String(call.args[0]));
        expect(warnings.join(' ')).to.not.include('4915112345678');
        expect(warnings.join(' ')).to.not.include('Hallo Welt');
    });

    it('masks numbers in network errors', async () => {
        sinon.stub(global, 'fetch').rejects(new Error('failed for 4915112345678@c.us'));
        const ctx = createCtx();
        const result = await sendMessage(ctx, { to: '4915112345678', text: 'Hallo' });
        expect(result.error).to.not.include('4915112345678');
        expect(String(ctx.log.error.firstCall.args[0])).to.not.include('4915112345678');
    });

    it('masks numbers in the lastError of a session', async () => {
        sinon
            .stub(global, 'fetch')
            .resolves(fakeResponse(200, { id: 'S1', status: 'failed', lastError: 'Logged out 4915112345678' }));
        const result = await checkSession({ serverUrl: 'http://openwa:2785', sessionId: 'S1', apiToken: 'x' });
        expect(result.reason).to.include('Logged out');
        expect(result.reason).to.not.include('4915112345678');
    });

    it('masks numbers in errors of the session API', async () => {
        sinon.stub(global, 'fetch').resolves(fakeResponse(500, { message: 'Chat 4915112345678@c.us broken' }));
        const result = await ensureSessionStarted({ serverUrl: 'http://openwa:2785', apiToken: 'x' }, 'iobroker');
        expect(result.error).to.not.include('4915112345678');
    });

    it('masks numbers in errors of the event connection', () => {
        const handlers = {};
        const socket = { on: (name, fn) => (handlers[name] = fn), emit: sinon.stub() };
        const onError = sinon.stub();
        const onConnection = sinon.stub();
        const client = new EventClient({
            serverUrl: 'http://openwa:2785',
            apiToken: 'x',
            sessionId: 'S1',
            events: [],
            onEvent: sinon.stub(),
            onConnection,
            onError,
            io: () => socket,
        });
        client.start();
        handlers.message({ type: 'error', code: 'E1', message: 'unknown chat 4915112345678@c.us' });
        handlers.connect_error(new Error('refused for 4915112345678'));
        expect(String(onError.firstCall.args[0])).to.not.include('4915112345678');
        expect(String(onConnection.firstCall.args[1])).to.not.include('4915112345678');
    });

    it('safeErrorMessage masks numbers of any thrown value', () => {
        expect(safeErrorMessage(new Error('x 4915112345678'))).to.equal('x **********678');
        expect(safeErrorMessage('4915112345678@c.us')).to.equal('**********678@c.us');
        expect(safeErrorMessage(undefined)).to.equal('');
    });

    it('scrubs Sentry events: messages, exceptions, breadcrumbs, extra data', () => {
        const event = scrubSentryEvent({
            message: 'send to 4915112345678 failed',
            exception: {
                values: [
                    {
                        type: 'Error',
                        value: 'chat 4915112345678@c.us',
                        stacktrace: {
                            frames: [
                                {
                                    filename: '/opt/iobroker/node_modules/iobroker.openwa/main.js',
                                    lineno: 123456,
                                    vars: { text: 'Geheim' },
                                },
                            ],
                        },
                    },
                ],
            },
            breadcrumbs: [
                { category: 'console', message: "Message text: 'Geheimer Text'" },
                { category: 'http', data: { url: 'http://openwa/api/sessions/S1/contacts/123456789012%40lid/phone' } },
            ],
            extra: { chat: { id: '4915112345678@c.us' } },
        });
        const json = JSON.stringify(event);
        expect(json).to.not.include('4915112345678');
        expect(json).to.not.include('123456789012');
        expect(json).to.not.include('Geheim');
        expect(event.breadcrumbs).to.have.length(1);
        // stack frames stay usable
        expect(event.exception.values[0].stacktrace.frames[0].lineno).to.equal(123456);
        expect(event.exception.values[0].stacktrace.frames[0].filename).to.include('iobroker.openwa/main.js');
    });

    it('registers the filter only when the Sentry plugin is active', () => {
        const addEventProcessor = sinon.stub();
        const Sentry = { getGlobalScope: () => ({ addEventProcessor }) };
        const adapter = {
            supportsFeature: () => true,
            getPluginInstance: () => ({ getSentryObject: () => Sentry }),
        };
        expect(registerSentryFilter(adapter)).to.equal(true);
        expect(addEventProcessor.firstCall.args[0]).to.equal(scrubSentryEvent);

        expect(registerSentryFilter({ supportsFeature: () => true, getPluginInstance: () => null })).to.equal(false);
        expect(
            registerSentryFilter({
                supportsFeature: () => true,
                getPluginInstance: () => ({ getSentryObject: () => undefined }),
            }),
        ).to.equal(false);
        expect(registerSentryFilter({ supportsFeature: () => false })).to.equal(false);
    });
});

describe('redactResponse', () => {
    const { redactResponse } = require('./lib/send');

    it('masks numbers and shortens echoed message texts', () => {
        const text = redactResponse({
            messageId: 'true_4915112345678@c.us_ABC',
            body: 'Das ist eine sehr lange geheime Nachricht',
            base64: 'AAAA',
        });
        expect(text).to.not.include('4915112345678');
        expect(text).to.not.include('geheime Nachricht');
        expect(text).to.include('<4 chars>');
    });
});
