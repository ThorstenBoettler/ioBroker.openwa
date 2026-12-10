const path = require('path');
const http = require('http');
const { expect } = require('chai');
const { tests } = require('@iobroker/testing');

const PORT = 18785;

/**
 * Starts a fake Open-WA server.
 *
 * @param {boolean} answer - false = accept requests but never answer
 */
async function startFakeOpenWa(answer) {
    const server = http.createServer((req, res) => {
        if (answer) {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end('{"valid":true}');
        }
    });
    await new Promise(resolve => server.listen(PORT, '127.0.0.1', () => resolve(undefined)));
    return server;
}

// Run integration tests - See https://github.com/ioBroker/testing for a detailed explanation and further options
tests.integration(path.join(__dirname, '..'), {
    defineAdditionalTests({ suite }) {
        for (const [name, answer, expected] of [
            ['Open-WA answers', true, true],
            ['Open-WA does not answer', false, false],
        ]) {
            suite(`Connection check: ${name}`, getHarness => {
                let server;
                before(async () => {
                    server = await startFakeOpenWa(answer);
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
                    await new Promise(resolve => setTimeout(resolve, answer ? 3000 : 12000));
                    const state = await harness.states.getStateAsync('openwa.0.info.connection');
                    expect(state && state.val).to.equal(expected);
                    await harness.stopAdapter();
                });
            });
        }
    },
});
