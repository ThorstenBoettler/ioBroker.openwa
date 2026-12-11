'use strict';

/*
 * Created with @iobroker/create-adapter v3.1.5
 */

const utils = require('@iobroker/adapter-core');
const { sendMessage, toButtonAnswer, normalizeServerUrl } = require('./lib/send');
const { checkSession } = require('./lib/connection');
const { ensureSessionStarted, fetchQrCode, findSession, qrCodeHtml } = require('./lib/session');
const {
    dockerServerUrl,
    generateApiKey,
    isVersionAtLeast,
    installedPluginVersion,
    MIN_API_KEY_LENGTH,
    MIN_PLUGIN_VERSION,
} = require('./lib/docker');

/** How often the connection to Open-WA is re-checked (ms) */
const CONNECTION_CHECK_INTERVAL = 60 * 1000;

/** How often the QR code is read while a session waits to be linked (ms) */
const QR_POLL_INTERVAL = 5 * 1000;

/** How long the QR code is shown after the session was started or began to wait for it (ms) */
const QR_WATCH_DURATION = 10 * 60 * 1000;

/** Session states in which the QR code is (or will soon be) shown */
const WAITING_FOR_LINK = ['initializing', 'qr_ready', 'authenticating'];

/** Time OpenWA needs to start in a new container; failed checks are not reported as errors before (ms) */
const DOCKER_BOOT_TIME = 3 * 60 * 1000;

/** Interval of the checks while the container boots (ms) */
const DOCKER_BOOT_CHECK_INTERVAL = 10 * 1000;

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

        // OpenWA runs in a container started by @iobroker/plugin-docker
        this.dockerMode = false;
        // when the container was reported as started, 0 before
        this.dockerReadyAt = 0;
        this.bootCheckTimer = undefined;

        // QR code shown in the instance settings
        this.qrTimer = undefined;
        this.qrWatching = false;
        this.qrWatchUntil = 0;
        this.qrSessionId = '';
        this.lastQrHtml = '';
        this.unloading = false;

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
        await this.setObjectNotExistsAsync('info.qrCode', {
            type: 'state',
            common: {
                role: 'html',
                name: 'QR code to link WhatsApp (HTML)',
                type: 'string',
                read: true,
                write: false,
                def: '',
            },
            native: {},
        });
        await this.setStateAsync('info.connection', false, true);
        await this.setStateAsync('info.sessionStatus', 'unknown', true);
        await this.setStateAsync('info.qrCode', '', true);

        this.sessionId = String(this.config.sessionID || '').trim();

        if (this.config.dockerEnabled) {
            if (!(await this.prepareDocker())) {
                return;
            }
        } else {
            this.serverUrl = normalizeServerUrl(this.config.serverIp);
            if (!this.serverUrl) {
                this.log.warn('No server URL has been entered. Please configure the adapter!');
                return;
            }
        }
        this.log.info(`Connect to Open-WA Server: ${this.serverUrl}`);
        // Do not block onReady on the network: start the first check and the interval right away
        this.connectionCheckTimer = this.setInterval(() => this.checkConnection(), CONNECTION_CHECK_INTERVAL);
        if (!this.dockerMode) {
            void this.checkConnection();
        }
    }

    /**
     * Prepares the OpenWA container: makes sure it gets a valid API key and lets the docker plugin start it.
     * The container is labeled with iobWaitForReady, so the plugin starts it only when told so here.
     *
     * @returns {Promise<boolean>} false if the adapter cannot go on (it may be restarted with a new key)
     */
    async prepareDocker() {
        this.dockerMode = true;

        // Older versions of the plugin hand the encrypted API key to the container
        const pluginVersion = installedPluginVersion();
        if (!isVersionAtLeast(pluginVersion, MIN_PLUGIN_VERSION)) {
            this.log.error(
                `Running Open-WA in Docker needs @iobroker/plugin-docker ${MIN_PLUGIN_VERSION} or newer, found ${
                    pluginVersion || 'none'
                }. Please update the adapter.`,
            );
            return false;
        }

        // OpenWA takes the key only on its first start and refuses one shorter than 32 characters
        const apiToken = String(this.config.apiToken || '');
        if (apiToken.length < MIN_API_KEY_LENGTH) {
            this.log.info(
                apiToken
                    ? `The API token has less than ${MIN_API_KEY_LENGTH} characters, which Open-WA does not accept. A new one is generated, the instance restarts`
                    : 'Generating the API token for the Open-WA container, the instance restarts',
            );
            // Changing the native configuration restarts the instance, which then starts the container with this key
            await this.extendForeignObjectAsync(`system.adapter.${this.namespace}`, {
                native: { apiToken: this.encrypt(generateApiKey()) },
            });
            return false;
        }

        const plugin = this.getPluginInstance('docker');
        if (!plugin) {
            this.log.error('The docker plugin is not loaded, the Open-WA container cannot be started');
            return false;
        }

        this.serverUrl = dockerServerUrl(this.config);
        this.log.info(
            `Starting the Open-WA container (engine ${this.config.dockerEngine || 'whatsapp-web.js'}). The first start downloads the image, this can take several minutes`,
        );
        plugin
            .instanceIsReady()
            .then(() => {
                if (this.unloading) {
                    return;
                }
                this.log.info(`Open-WA container is running, dashboard: ${this.serverUrl}`);
                this.dockerReadyAt = Date.now();
                void this.checkConnection();
            })
            .catch(error => this.log.error(`Cannot start the Open-WA container: ${error.message}`));
        return true;
    }

    /**
     * @returns {{serverUrl: string, sessionId: string, apiToken: string}} settings to reach Open-WA
     */
    connectionContext() {
        return {
            serverUrl: this.serverUrl,
            sessionId: this.sessionId,
            apiToken: String(this.config.apiToken || ''),
        };
    }

    /**
     * Checks Open-WA and the WhatsApp session, updates info.connection and info.sessionStatus.
     * Logs only when something changes, so the periodic check does not flood the log.
     */
    async checkConnection() {
        if (this.checkRunning || this.unloading) {
            return;
        }
        if (this.dockerMode && !this.dockerReadyAt) {
            this.log.debug('Open-WA container is not started yet');
            return;
        }
        this.checkRunning = true;
        try {
            this.log.debug(`Checking connection to ${this.serverUrl}, session '${this.sessionId}'`);
            const result = await checkSession(this.connectionContext());

            if (result.sessionId && result.sessionId !== this.sessionId) {
                this.sessionId = result.sessionId;
            }

            // A new container needs a while until Open-WA answers: check more often and do not report errors yet.
            // Only while it does not answer at all - any answer is reported right away.
            if (this.dockerMode && result.unreachable && Date.now() - this.dockerReadyAt < DOCKER_BOOT_TIME) {
                this.log.debug(`Open-WA in the container is not ready yet: ${result.reason}`);
                if (this.bootCheckTimer) {
                    this.clearTimeout(this.bootCheckTimer);
                }
                this.bootCheckTimer = this.setTimeout(() => {
                    this.bootCheckTimer = undefined;
                    void this.checkConnection();
                }, DOCKER_BOOT_CHECK_INTERVAL);
                return;
            }

            const fingerprint = `${result.connected}|${result.status}|${result.reason}`;
            if (fingerprint !== this.lastCheckFingerprint) {
                this.lastCheckFingerprint = fingerprint;
                if (result.notice) {
                    this.log.info(result.notice);
                }
                if (result.connected) {
                    this.log.info(`Successfully connected to Open-WA, WhatsApp session status: ${result.status}`);
                } else if (result.noSession) {
                    this.log.warn(
                        'Open-WA is reachable and accepts the API token, but no WhatsApp session is configured. Create it with "Start session and show QR code" in the instance settings, or enter the ID or name of an existing session',
                    );
                } else {
                    this.log.error(`Connection to Open-WA failed: ${this.withDockerHint(result)}`);
                }
                await this.setStateAsync('info.sessionStatus', result.status, true);
                await this.setStateAsync('info.connection', result.connected, true);

                // The session started to wait for a QR code: show it in the instance settings
                if (WAITING_FOR_LINK.includes(result.status) && !this.qrWatching && result.sessionId) {
                    this.watchQrCode(result.sessionId);
                }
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
     * Adds a hint for the container to the reason of a failed check.
     *
     * @param {{reason: string, unreachable?: boolean}} result - result of the check
     * @returns {string} reason
     */
    withDockerHint(result) {
        if (!this.dockerMode) {
            return result.reason;
        }
        if (/status 401/.test(result.reason)) {
            return `${result.reason}. Open-WA keeps the API token of its first start: if the token was changed afterwards, enter the old one again`;
        }
        if (result.unreachable) {
            return `${result.reason}. Check the Open-WA container in the log and with "docker ps"`;
        }
        return result.reason;
    }

    /**
     * Starts to show the QR code of a session in info.qrCode, until it is linked or QR_WATCH_DURATION passed.
     *
     * @param {string} sessionId - session id
     */
    watchQrCode(sessionId) {
        this.qrSessionId = sessionId;
        this.qrWatchUntil = Date.now() + QR_WATCH_DURATION;
        if (!this.qrWatching) {
            this.qrWatching = true;
            void this.pollQrCode();
        }
    }

    /**
     * Reads the QR code once and plans the next read while the session waits to be linked.
     */
    async pollQrCode() {
        this.qrTimer = undefined;
        if (this.unloading) {
            return;
        }
        let status = 'unknown';
        try {
            const ctx = this.connectionContext();
            const qr = await fetchQrCode(ctx, this.qrSessionId);
            if (qr.qrCode) {
                status = qr.status || 'qr_ready';
                await this.setQrCode(qrCodeHtml(qr.qrCode));
            } else {
                // No QR code right now: the session is starting, was linked or stopped. The watched session
                // may not be the configured one yet (not saved), so ask for its status directly.
                await this.setQrCode('');
                const found = await findSession(ctx, this.qrSessionId);
                status = found.session ? String(found.session.status || 'unknown') : 'unknown';
                await this.checkConnection();
            }
        } catch (error) {
            this.log.debug(`Cannot read the QR code: ${error.message}`);
        }

        if (this.unloading) {
            return;
        }
        if (WAITING_FOR_LINK.includes(status) && Date.now() < this.qrWatchUntil) {
            this.qrTimer = this.setTimeout(() => this.pollQrCode(), QR_POLL_INTERVAL);
            return;
        }
        if (WAITING_FOR_LINK.includes(status)) {
            this.log.info(
                'The QR code is no longer shown. Start the session in the instance settings to show it again',
            );
        }
        this.qrWatching = false;
        await this.setQrCode('');
    }

    /**
     * @param {string} html - HTML of the QR code, empty to remove it
     */
    async setQrCode(html) {
        if (html !== this.lastQrHtml) {
            this.lastQrHtml = html;
            await this.setStateAsync('info.qrCode', html, true);
        }
    }

    /**
     * Is called when adapter shuts down - callback has to be called under any circumstances!
     *
     * @param {() => void} callback - Callback function
     */
    onUnload(callback) {
        try {
            this.unloading = true;
            if (this.connectionCheckTimer) {
                this.clearInterval(this.connectionCheckTimer);
                this.connectionCheckTimer = undefined;
            }
            if (this.bootCheckTimer) {
                this.clearTimeout(this.bootCheckTimer);
                this.bootCheckTimer = undefined;
            }
            if (this.qrTimer) {
                this.clearTimeout(this.qrTimer);
                this.qrTimer = undefined;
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
     * The instance settings send "startSession" to create and start the session.
     *
     * @param {ioBroker.Message} obj - Message object
     */
    onMessage(obj) {
        if (typeof obj !== 'object' || !obj.message) {
            return;
        }
        if (obj.command === 'startSession') {
            void this.onStartSession(obj);
            return;
        }
        if (obj.command === 'testSend') {
            void this.onTestSend(obj);
            return;
        }
        if (obj.command !== 'send') {
            return;
        }
        const ctx = { ...this.connectionContext(), log: this.log };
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

    /**
     * Sends a test message from the "Test" tab of the instance settings, with the saved settings.
     * Answers the sendTo button with `result` or `error`.
     *
     * @param {ioBroker.Message} obj - Message object with `{to, type, msgType, text, url}`
     */
    async onTestSend(obj) {
        const message = typeof obj.message === 'object' ? obj.message : {};
        // The settings send "undefined" for fields that were never filled in
        /** @param {unknown} value - field of the settings */
        const field = value => {
            const text = value === undefined || value === null ? '' : String(value).trim();
            return text === 'undefined' || text === 'null' ? '' : text;
        };
        const msgType = field(message.msgType) || 'text';
        const result = await sendMessage(
            { ...this.connectionContext(), log: this.log },
            {
                to: field(message.to),
                type: field(message.type) || 'private',
                msgType,
                text: field(message.text),
                url: msgType === 'text' ? '' : field(message.url),
            },
        ).catch(error => ({ success: false, error: error.message }));
        if (obj.callback) {
            this.sendTo(obj.from, obj.command, toButtonAnswer(result), obj.callback);
        }
    }

    /**
     * Creates the session if needed, starts it and shows its QR code in the instance settings.
     * Answers the sendTo button of the settings with `result` or `error`.
     *
     * @param {ioBroker.Message} obj - Message object with `{session: string}`
     */
    async onStartSession(obj) {
        /** @param {{result?: string, error?: string, native?: Record<string, string>}} answer - answer for the button */
        const reply = answer => obj.callback && this.sendTo(obj.from, obj.command, answer, obj.callback);

        if (!this.serverUrl) {
            reply({ error: 'TEXT_NO_SERVER' });
            return;
        }
        if (this.dockerMode && !this.dockerReadyAt) {
            reply({ error: 'TEXT_CONTAINER_STARTING' });
            return;
        }
        const message = typeof obj.message === 'object' ? obj.message : {};
        const requested = String(message.session || '').trim();

        const result = await ensureSessionStarted(this.connectionContext(), requested || this.sessionId);
        if (result.error || !result.session) {
            this.log.warn(`Cannot start the WhatsApp session: ${result.error}`);
            reply({ error: result.error || 'Unknown error' });
            return;
        }
        const name = String(result.session.name || result.name);
        if (result.created) {
            this.log.info(`Created the WhatsApp session '${name}' in Open-WA`);
        }

        if (result.session.status === 'action_required') {
            reply({ error: 'TEXT_SESSION_ACTION_REQUIRED' });
            return;
        }
        const linked = result.session.status === 'ready';
        if (!linked) {
            this.watchQrCode(String(result.session.id));
        }
        reply({
            result: linked ? 'TEXT_SESSION_LINKED' : 'TEXT_SCAN_QR_CODE',
            // The field was empty: fill in the name of the session, the user has to save it
            native: requested ? undefined : { sessionID: name },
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
