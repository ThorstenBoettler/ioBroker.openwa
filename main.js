'use strict';

/*
 * Created with @iobroker/create-adapter v3.1.5
 */

const utils = require('@iobroker/adapter-core');
const { sendMessage, normalizeServerUrl } = require('./lib/send');
const { checkSession } = require('./lib/connection');

/** How often the connection to Open-WA is re-checked (ms) */
const CONNECTION_CHECK_INTERVAL = 60 * 1000;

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
        // result of the last connection check, to log only changes
        this.lastCheckFingerprint = '';

        this.on('ready', this.onReady.bind(this));
        this.on('message', this.onMessage.bind(this));
        this.on('unload', this.onUnload.bind(this));
    }

    /**
     * Is called when databases are connected and adapter received configuration.
     */
    async onReady() {
        // created by io-package.json on install/update, this covers instances that were not updated yet
        await this.setObjectNotExistsAsync('info.sessionStatus', {
            type: 'state',
            common: {
                role: 'info.status',
                name: 'WhatsApp session status in Open-WA',
                type: 'string',
                read: true,
                write: false,
                def: 'unknown',
            },
            native: {},
        });
        await this.setStateAsync('info.connection', false, true);
        await this.setStateAsync('info.sessionStatus', 'unknown', true);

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
     * Checks Open-WA and the WhatsApp session, updates info.connection and info.sessionStatus.
     * Logs only when something changes, so the periodic check does not flood the log.
     */
    async checkConnection() {
        if (this.checkRunning) {
            return;
        }
        this.checkRunning = true;
        try {
            this.log.debug(`Checking connection to ${this.serverUrl}, session '${this.sessionId}'`);
            const result = await checkSession({
                serverUrl: this.serverUrl,
                sessionId: this.sessionId,
                apiToken: String(this.config.apiToken || ''),
            });

            if (result.sessionId && result.sessionId !== this.sessionId) {
                this.sessionId = result.sessionId;
            }

            const fingerprint = `${result.connected}|${result.status}|${result.reason}`;
            if (fingerprint !== this.lastCheckFingerprint) {
                this.lastCheckFingerprint = fingerprint;
                if (result.notice) {
                    this.log.info(result.notice);
                }
                if (result.connected) {
                    this.log.info(`Successfully connected to Open-WA, WhatsApp session status: ${result.status}`);
                } else {
                    this.log.error(`Connection to Open-WA failed: ${result.reason}`);
                }
                await this.setStateAsync('info.sessionStatus', result.status, true);
                await this.setStateAsync('info.connection', result.connected, true);
            } else if (!result.connected) {
                this.log.debug(`Connection to Open-WA still failing: ${result.reason}`);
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
