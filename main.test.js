'use strict';

/**
 * Unit tests for the send logic. fetch is replaced by a stub, no Open-WA server is needed.
 */

const { expect } = require('chai');
const sinon = require('sinon');
const { sendMessage, defaultFilename, normalizeServerUrl, normalizeChatId } = require('./lib/send');
const { checkSession } = require('./lib/connection');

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
