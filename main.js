'use strict';

/*
 * Created with @iobroker/create-adapter v3.1.5
 */

const utils = require('@iobroker/adapter-core');
const { sendMessage, toButtonAnswer, normalizeServerUrl, maskPhone, shortenText } = require('./lib/send');
const { checkSession, resolveContactPhone } = require('./lib/connection');
const { EventClient, MessageFilter, toStateValues, withoutMediaData } = require('./lib/receive');
const { registerSentryFilter, safeErrorMessage } = require('./lib/sentry');
const { ensureSessionStarted, fetchQrCode, findSession, qrCodeHtml } = require('./lib/session');
const {
    dockerServerUrl,
    dockerPort,
    dockerBind,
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

/** Events the adapter subscribes to when receiving is enabled */
const SUBSCRIBED_EVENTS = ['message.received', 'message.sent', 'session.status'];

/**
 * States of a received message. "text" is written last, so a script that triggers on it
 * already finds the other values of the same message.
 *
 * @type {Record<string, {name: string, type: ioBroker.CommonType, role: string, def: ioBroker.StateValue}>}
 */
const RECEIVED_STATES = {
    from: { name: 'Sender (phone number or id)', type: 'string', role: 'text', def: '' },
    fromName: { name: 'Sender name', type: 'string', role: 'text', def: '' },
    chatId: { name: 'Chat id (use it as recipient for a reply)', type: 'string', role: 'text', def: '' },
    timestamp: { name: 'Time of the message', type: 'number', role: 'date', def: 0 },
    type: { name: 'Message type (text, image, ...)', type: 'string', role: 'text', def: '' },
    isGroup: { name: 'Message from a group', type: 'boolean', role: 'indicator', def: false },
    fromMe: { name: 'Written by yourself in the chat with yourself', type: 'boolean', role: 'indicator', def: false },
    messageId: { name: 'Message id', type: 'string', role: 'text', def: '' },
    json: { name: 'Complete message as JSON', type: 'string', role: 'json', def: '' },
    text: { name: 'Text of the last received message', type: 'string', role: 'text', def: '' },
};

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
        // session id or name as entered in the settings, to resolve the name again if the session is recreated
        this.configuredSession = '';
        // last value written to info.sessionStatus, by the check or by an event
        this.sessionStatus = '';
        this.connectionCheckTimer = undefined;
        this.checkRunning = false;
        // result of the last connection check, to log only changes
        this.lastCheckFingerprint = '';
        this.eventClient = null;
        this.messageFilter = null;
        this.eventsConnected = false;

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
        // keep phone numbers, chat ids and message texts out of error reports (Sentry plugin)
        try {
            if (registerSentryFilter(this)) {
                this.log.debug('Privacy filter for error reports registered');
            }
        } catch (error) {
            this.log.debug(`Cannot register the privacy filter for error reports: ${safeErrorMessage(error)}`);
        }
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
        this.sessionStatus = 'unknown';
        await this.setStateAsync('info.qrCode', '', true);

        this.configuredSession = String(this.config.sessionID || '').trim();
        this.sessionId = this.configuredSession;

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

        if (this.config.receiveEnabled) {
            await this.createReceiveObjects();
            this.messageFilter = new MessageFilter({
                selfChat: this.config.receiveSelfChat,
                groups: this.config.receiveGroups,
                allowlist: this.config.receiveAllowlist,
            });
            if (!this.config.receiveSelfChat && !String(this.config.receiveAllowlist || '').trim()) {
                this.log.warn(
                    'Receiving is enabled, but neither the chat with yourself nor an allowed sender is configured: no message will be passed on',
                );
            }
        } else {
            await this.resetEventsConnected();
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

        // docker-compose.yaml publishes this port, an invalid value would keep the container from starting
        const port = dockerPort(this.config);
        if (port.error) {
            this.log.error(`${port.error}. Please correct it in the instance settings`);
            return false;
        }

        // OpenWA takes the key only on its first start and refuses one shorter than 32 characters
        const apiToken = String(this.config.apiToken || '');
        if (apiToken.length < MIN_API_KEY_LENGTH) {
            await this.saveGeneratedApiKey(apiToken);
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
                // only now: a container that did not start does not hold the port
                void this.registerDockerPort(port.port);
                void this.checkConnection();
            })
            .catch(error => this.log.error(`Cannot start the Open-WA container: ${safeErrorMessage(error)}`));
        return true;
    }

    /**
     * Generates an API key for the container and saves it in the instance configuration, which restarts the
     * instance. Only a key that can be decrypted again is saved, and a failed save does not restart the
     * instance, so a broken key cannot lead to endless restarts.
     *
     * @param {string} apiToken - the current (too short) token
     */
    async saveGeneratedApiKey(apiToken) {
        this.log.info(
            apiToken
                ? `The API token has less than ${MIN_API_KEY_LENGTH} characters, which Open-WA does not accept. A new one is generated, the instance restarts`
                : 'Generating the API token for the Open-WA container, the instance restarts',
        );
        try {
            const key = generateApiKey();
            const encrypted = this.encrypt(key);
            if (this.decrypt(encrypted) !== key) {
                throw new Error('the encrypted key cannot be decrypted again');
            }
            // Changing the native configuration restarts the instance, which then starts the container with this key
            await this.extendForeignObjectAsync(`system.adapter.${this.namespace}`, {
                native: { apiToken: encrypted },
            });
        } catch (error) {
            this.log.error(
                `Cannot save the generated API token (${safeErrorMessage(error)}). Please enter an API token with at least ${MIN_API_KEY_LENGTH} characters in the instance settings`,
            );
        }
    }

    /**
     * Registers the host port of the container as used by this instance, so admin can warn about a second
     * instance or adapter on the same port. Older js-controller versions do not know this, which is fine.
     *
     * @param {number} port - published port
     */
    async registerDockerPort(port) {
        // registerUsedResource and its feature flag are not in the type definitions yet
        const register = Reflect.get(this, 'registerUsedResource');
        const feature = /** @type {ioBroker.SupportedFeature} */ (String('CONTROLLER_USED_RESOURCES'));
        if (typeof register !== 'function' || !this.supportsFeature(feature)) {
            this.log.debug('js-controller does not support the used resources registry, Docker port not registered');
            return;
        }
        try {
            await register.call(this, 'tcpPort', { port, bind: dockerBind(this.config) });
        } catch (error) {
            this.log.warn(`Cannot register the Docker port ${port} as used resource: ${safeErrorMessage(error)}`);
        }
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
     * Remembers the text of a message the adapter is about to send, so its echo in the chat
     * with yourself is not taken as a received message.
     *
     * @param {Record<string, unknown>} payload - message to send
     */
    rememberOwnSend(payload) {
        if (this.messageFilter) {
            this.messageFilter.rememberOwnSend(payload.caption || payload.text);
        }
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
            const result = await checkSession({ ...this.connectionContext(), sessionName: this.configuredSession });

            if (result.sessionId && result.sessionId !== this.sessionId) {
                this.sessionId = result.sessionId;
            }
            if (this.messageFilter && result.connected) {
                if (result.phone) {
                    this.messageFilter.setOwnPhone(result.phone);
                }
                this.startEvents();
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
                await this.setSessionStatus(result.status);
                await this.setStateAsync('info.connection', result.connected, true);

                // The session started to wait for a QR code: show it in the instance settings
                if (WAITING_FOR_LINK.includes(result.status) && !this.qrWatching && result.sessionId) {
                    this.watchQrCode(result.sessionId);
                }
            } else {
                // an event may have changed the status in between, the check has the last word
                await this.setSessionStatus(result.status);
                if (!result.connected) {
                    this.log.debug(`Connection to Open-WA still failing: ${result.reason}`);
                }
            }
        } catch (error) {
            this.log.error(`Connection check failed: ${safeErrorMessage(error)}`);
        } finally {
            this.checkRunning = false;
        }
    }

    /**
     * Writes info.sessionStatus if it changed.
     *
     * @param {string} status - session status reported by Open-WA
     */
    async setSessionStatus(status) {
        if (status === this.sessionStatus) {
            return;
        }
        this.sessionStatus = status;
        await this.setStateAsync('info.sessionStatus', status, true);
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
            this.pollQrCode().catch(error => this.log.debug(`QR code polling failed: ${safeErrorMessage(error)}`));
        }
    }

    /**
     * Sets info.eventsConnected to false if the state exists (it is only created when receiving is enabled).
     */
    async resetEventsConnected() {
        const obj = await this.getObjectAsync('info.eventsConnected');
        if (obj) {
            await this.setStateAsync('info.eventsConnected', false, true);
        }
    }

    /**
     * Creates the objects for received messages (only when receiving is enabled).
     */
    async createReceiveObjects() {
        await this.setObjectNotExistsAsync('info.eventsConnected', {
            type: 'state',
            common: {
                role: 'indicator.connected',
                name: 'Connected to the Open-WA event stream (receiving messages)',
                type: 'boolean',
                read: true,
                write: false,
                def: false,
            },
            native: {},
        });
        await this.setStateAsync('info.eventsConnected', false, true);
        await this.setObjectNotExistsAsync('received', {
            type: 'channel',
            common: { name: 'Last received message' },
            native: {},
        });
        for (const [id, def] of Object.entries(RECEIVED_STATES)) {
            await this.setObjectNotExistsAsync(`received.${id}`, {
                type: 'state',
                common: { ...def, read: true, write: false },
                native: {},
            });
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
            this.log.debug(`Cannot read the QR code: ${safeErrorMessage(error)}`);
        }

        if (this.unloading) {
            return;
        }
        if (WAITING_FOR_LINK.includes(status) && Date.now() < this.qrWatchUntil) {
            this.qrTimer = this.setTimeout(
                () =>
                    this.pollQrCode().catch(error =>
                        this.log.debug(`QR code polling failed: ${safeErrorMessage(error)}`),
                    ),
                QR_POLL_INTERVAL,
            );
            return;
        }
        if (WAITING_FOR_LINK.includes(status)) {
            this.log.info(
                'The QR code is no longer shown. Start the session in the instance settings to show it again',
            );
        }
        this.qrWatching = false;
        try {
            await this.setQrCode('');
        } catch (error) {
            this.log.debug(`Cannot clear the QR code: ${safeErrorMessage(error)}`);
        }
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
     * Opens the event connection to Open-WA, or reopens it when the session id changed.
     */
    startEvents() {
        if (this.eventClient) {
            if (this.eventClient.options.sessionId === this.sessionId) {
                return;
            }
            this.eventClient.stop();
        }
        this.log.debug(`Subscribing to Open-WA events of session '${this.sessionId}'`);
        this.eventClient = new EventClient({
            serverUrl: this.serverUrl,
            apiToken: String(this.config.apiToken || ''),
            sessionId: this.sessionId,
            events: SUBSCRIBED_EVENTS,
            onEvent: (event, data) => {
                this.handleEvent(event, data).catch(error =>
                    this.log.error(`Error handling Open-WA event ${event}: ${safeErrorMessage(error)}`),
                );
            },
            onConnection: (connected, reason) => {
                if (connected === this.eventsConnected) {
                    return;
                }
                this.eventsConnected = connected;
                if (connected) {
                    this.log.info('Receiving WhatsApp messages from Open-WA');
                } else {
                    this.log.warn(`Event connection to Open-WA lost (${reason || 'unknown reason'}), reconnecting`);
                }
                this.setStateAsync('info.eventsConnected', connected, true).catch(error =>
                    this.log.error(`Cannot set info.eventsConnected: ${safeErrorMessage(error)}`),
                );
            },
            onError: text => this.log.error(`Open-WA event connection: ${text}`),
        });
        this.eventClient.start();
    }

    /**
     * Handles one event from Open-WA.
     *
     * @param {string} event - event name
     * @param {import('./lib/receive').OpenWaMessage & {status?: string}} data - event data
     */
    async handleEvent(event, data) {
        if (event === 'session.status') {
            const status = String(data.status || 'unknown');
            this.log.debug(`Session status changed to '${status}'`);
            await this.setSessionStatus(status);
            return;
        }
        if (event !== 'message.received' && event !== 'message.sent') {
            return;
        }
        if (!this.messageFilter) {
            return;
        }
        const idToResolve = this.messageFilter.idToResolve(data);
        if (idToResolve) {
            // WhatsApp may hold the chat with yourself under a privacy id: ask Open-WA whose number it is
            try {
                const phone = await resolveContactPhone(this.connectionContext(), idToResolve);
                this.messageFilter.setIdPhone(idToResolve, phone);
                this.log.debug(
                    `Privacy id ${maskPhone(idToResolve)} belongs to ${phone ? maskPhone(phone) : 'an unknown number'}`,
                );
            } catch (error) {
                this.log.warn(`Could not resolve privacy id ${maskPhone(idToResolve)}: ${safeErrorMessage(error)}`);
            }
        }
        const decision = this.messageFilter.check(event, data);
        if (!decision.accept) {
            this.log.debug(
                `Ignored ${event} ${maskPhone(data.id)} (chat ${maskPhone(data.chatId)}, from ${maskPhone(data.from)}, to ${maskPhone(data.to)}): ${decision.reason}`,
            );
            return;
        }
        const values = toStateValues(data);
        this.log.info(`WhatsApp message received (${decision.reason}, type ${values.type})`);
        this.log.debug(`Received from ${maskPhone(values.from)}: ${shortenText(values.text)}`);
        for (const id of Object.keys(RECEIVED_STATES)) {
            if (id === 'json' || id === 'text') {
                continue;
            }
            await this.setStateAsync(`received.${id}`, values[id], true);
        }
        await this.setStateAsync('received.json', JSON.stringify(withoutMediaData(data)), true);
        await this.setStateAsync('received.text', values.text, true);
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
            if (this.eventClient) {
                this.eventClient.stop();
                this.eventClient = null;
                if (this.eventsConnected) {
                    this.eventsConnected = false;
                    // best effort, the database may already be gone during shutdown
                    this.setState('info.eventsConnected', false, true, () => {});
                }
            }
            callback();
        } catch (error) {
            this.log.error(`Error during unloading: ${safeErrorMessage(error)}`);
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
            this.onStartSession(obj).catch(error =>
                this.log.error(`Error in startSession: ${safeErrorMessage(error)}`),
            );
            return;
        }
        if (obj.command === 'testSend') {
            this.onTestSend(obj).catch(error => this.log.error(`Error in testSend: ${safeErrorMessage(error)}`));
            return;
        }
        if (obj.command !== 'send') {
            this.log.warn(`Unknown command '${obj.command}' received via sendTo`);
            if (obj.callback) {
                this.sendTo(obj.from, obj.command, { success: false, error: 'Unknown command' }, obj.callback);
            }
            return;
        }
        const ctx = { ...this.connectionContext(), log: this.log };
        const payload = typeof obj.message === 'object' ? obj.message : {};
        this.rememberOwnSend(payload);
        sendMessage(ctx, payload)
            .catch(error => {
                this.log.error(`Critical error while sending: ${safeErrorMessage(error)}`);
                return { success: false, error: safeErrorMessage(error) };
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
        const payload = {
            to: field(message.to),
            type: field(message.type) || 'private',
            msgType,
            text: field(message.text),
            url: msgType === 'text' ? '' : field(message.url),
        };
        this.rememberOwnSend(payload);
        const result = await sendMessage({ ...this.connectionContext(), log: this.log }, payload).catch(error => ({
            success: false,
            error: safeErrorMessage(error),
        }));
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
