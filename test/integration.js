const path = require('path');
const http = require('http');
const { expect } = require('chai');
const { tests } = require('@iobroker/testing');

const PORT = 18785;

/**
 * Starts a fake Open-WA server.
 *
 * @param {string | null} sessionStatus - status of session "session", null = accept requests but never answer
 */
async function startFakeOpenWa(sessionStatus) {
    const server = http.createServer((req, res) => {
        if (sessionStatus === null) {
            return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        if (req.url === '/api/sessions/session') {
            res.end(JSON.stringify({ id: 'session', name: 'session', status: sessionStatus }));
        } else {
            res.end('{"valid":true}');
        }
    });
    await new Promise(resolve => server.listen(PORT, '127.0.0.1', () => resolve(undefined)));
    return server;
}

// Run integration tests - See https://github.com/ioBroker/testing for a detailed explanation and further options
tests.integration(path.join(__dirname, '..'), {
    defineAdditionalTests({ suite }) {
        for (const [name, sessionStatus, expected] of [
            ['session ready', 'ready', true],
            ['session waits for QR code', 'qr_ready', false],
            ['Open-WA does not answer', null, false],
        ]) {
            suite(`Connection check: ${name}`, getHarness => {
                let server;
                before(async () => {
                    server = await startFakeOpenWa(sessionStatus);
                });
                after(() => {
                    server.closeAllConnections();
                    server.close();
                });

                it(`sets info.connection to ${expected}`, async function () {
                    this.timeout(60000);
                    const harness = getHarness();
                    await harness.changeAdapterConfig('openwa', {
                        native: { serverIp: `http://127.0.0.1:${PORT}/`, apiToken: 'token', sessionID: 'session' },
                    });
                    await harness.startAdapterAndWait();
                    // the connection check times out after 10 s
                    await new Promise(resolve => setTimeout(resolve, sessionStatus === null ? 12000 : 3000));
                    const state = await harness.states.getStateAsync('openwa.0.info.connection');
                    expect(state && state.val).to.equal(expected);
                    const status = await harness.states.getStateAsync('openwa.0.info.sessionStatus');
                    expect(status && status.val).to.equal(sessionStatus || 'unknown');
                    await harness.stopAdapter();
                });
            });
        }
    },
});
