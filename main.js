'use strict';

/*
 * Created with @iobroker/create-adapter v3.1.5
 */

const utils = require('@iobroker/adapter-core');
const { sendMessage, normalizeServerUrl } = require('./lib/send');

/** How often the connection to Open-WA is re-checked (ms) */
const CONNECTION_CHECK_INTERVAL = 60 * 1000;
/** Timeout for the connection check (ms) */
const CONNECTION_CHECK_TIMEOUT = 10 * 1000;

class Openwa extends utils.Adapter {
    /**
     * @param {Partial<utils.AdapterOptions>} [options] - Adapter options
     */
    constructor(options) {
        super({
            ...options,
            name: 'openwa',
        });
        this.serverUrl = '';
        this.sessionId = '';
        this.connectionCheckTimer = undefined;
        this.checkRunning = false;
        // last known connection state, null = not checked yet
        this.lastConnectionState = null;

        this.on('ready', this.onReady.bind(this));
        this.on('message', this.onMessage.bind(this));
        this.on('unload', this.onUnload.bind(this));
    }

    /**
     * Is called when databases are connected and adapter received configuration.
     */
    async onReady() {
        await this.setStateAsync('info.connection', false, true);

        this.serverUrl = normalizeServerUrl(this.config.serverIp);
        this.sessionId = String(this.config.sessionID || '').trim();

        if (!this.serverUrl) {
            this.log.warn('No server URL has been entered. Please configure the adapter!');
            return;
        }
        if (!this.sessionId) {
            this.log.warn('No session ID has been entered. Messages cannot be sent until it is configured!');
        }

        this.log.info(`Connect to Open-WA Server: ${this.serverUrl}`);
        // Do not block onReady on the network: start the first check and the interval right away
        this.connectionCheckTimer = this.setInterval(() => this.checkConnection(), CONNECTION_CHECK_INTERVAL);
        void this.checkConnection();
    }

    /**
     * Checks the connection to Open-WA and updates info.connection.
     * Logs only when the connection state changes, so the periodic check does not flood the log.
     */
    async checkConnection() {
        if (this.checkRunning) {
            return;
        }
        this.checkRunning = true;
        try {
            let connected = false;
            let reason = '';
            const url = `${this.serverUrl}/api/auth/validate`;
            this.log.debug(`Checking connection: POST ${url}`);
            try {
                const response = await fetch(url, {
                    method: 'POST',
                    headers: {
                        'x-api-key': String(this.config.apiToken || ''),
                        'Content-Type': 'application/json',
                    },
                    signal: AbortSignal.timeout(CONNECTION_CHECK_TIMEOUT),
                });
                // consume the body so the connection is released
                await response.text().catch(() => '');
                this.log.debug(`Connection check answered with status ${response.status}`);
                connected = response.ok;
                if (!connected) {
                    reason = `Open-WA responded with status ${response.status} -> Check API Key!`;
                }
            } catch (error) {
                reason =
                    error.name === 'TimeoutError'
                        ? `No answer within ${CONNECTION_CHECK_TIMEOUT / 1000} s (is the URL/port correct and Open-WA running?)`
                        : `${error.message}${error.cause ? ` (${error.cause.code || error.cause.message})` : ''}`;
            }

            if (connected !== this.lastConnectionState) {
                this.lastConnectionState = connected;
                if (connected) {
                    this.log.info('Successfully connected to Open-WA!');
                } else {
                    this.log.error(`Connection to Open-WA failed: ${reason}`);
                }
                await this.setStateAsync('info.connection', connected, true);
            } else if (!connected) {
                this.log.debug(`Connection to Open-WA still failing: ${reason}`);
            }
        } catch (error) {
            this.log.error(`Connection check failed: ${error.message}`);
        } finally {
            this.checkRunning = false;
        }
    }

    /**
     * Is called when adapter shuts down - callback has to be called under any circumstances!
     *
     * @param {() => void} callback - Callback function
     */
    onUnload(callback) {
        try {
            if (this.connectionCheckTimer) {
                this.clearInterval(this.connectionCheckTimer);
                this.connectionCheckTimer = undefined;
            }
            callback();
        } catch (error) {
            this.log.error(`Error during unloading: ${error.message}`);
            callback();
        }
    }

    /**
     * Called when another script (e.g. your Blockly script)
     * executes the command sendTo("openwa.0", "send", { to: "...", text: "..." }).
     * The callback always receives an object with `success`.
     *
     * @param {ioBroker.Message} obj - Message object
     */
    onMessage(obj) {
        if (typeof obj !== 'object' || !obj.message || obj.command !== 'send') {
            return;
        }
        const ctx = {
            serverUrl: this.serverUrl,
            sessionId: this.sessionId,
            apiToken: String(this.config.apiToken || ''),
            log: this.log,
        };
        sendMessage(ctx, typeof obj.message === 'object' ? obj.message : {})
            .catch(error => {
                this.log.error(`Critical error while sending: ${error.message}`);
                return { success: false, error: error.message };
            })
            .then(result => {
                if (obj.callback) {
                    this.sendTo(obj.from, obj.command, result, obj.callback);
                }
            });
    }
}

if (require.main !== module) {
    // Export the constructor in compact mode
    /**
     * @param {Partial<utils.AdapterOptions>} [options] - Adapter options
     */
    module.exports = options => new Openwa(options);
} else {
    // otherwise start the instance directly
    new Openwa();
}
