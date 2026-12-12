'use strict';

/*
 * Created with @iobroker/create-adapter v3.1.5
 */

const utils = require('@iobroker/adapter-core');
const { sendMessage, normalizeServerUrl, maskPhone, shortenText } = require('./lib/send');
const { checkSession, resolveContactPhone } = require('./lib/connection');
const { EventClient, MessageFilter, toStateValues, withoutMediaData } = require('./lib/receive');

/** How often the connection to Open-WA is re-checked (ms) */
const CONNECTION_CHECK_INTERVAL = 60 * 1000;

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
        this.connectionCheckTimer = undefined;
        this.checkRunning = false;
        // result of the last connection check, to log only changes
        this.lastCheckFingerprint = '';
        this.eventClient = null;
        this.messageFilter = null;
        this.eventsConnected = false;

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
            if (this.messageFilter && result.connected) {
                if (result.phone) {
                    this.messageFilter.setOwnPhone(result.phone);
                }
                this.startEvents();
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
                    this.log.error(`Error handling Open-WA event ${event}: ${error.message}`),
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
                    this.log.error(`Cannot set info.eventsConnected: ${error.message}`),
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
            await this.setStateAsync('info.sessionStatus', status, true);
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
                const phone = await resolveContactPhone(
                    {
                        serverUrl: this.serverUrl,
                        sessionId: this.sessionId,
                        apiToken: String(this.config.apiToken || ''),
                    },
                    idToResolve,
                );
                this.messageFilter.setIdPhone(idToResolve, phone);
                this.log.debug(
                    `Privacy id ${maskPhone(idToResolve)} belongs to ${phone ? maskPhone(phone) : 'an unknown number'}`,
                );
            } catch (error) {
                this.log.warn(`Could not resolve privacy id ${maskPhone(idToResolve)}: ${error.message}`);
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
            if (this.connectionCheckTimer) {
                this.clearInterval(this.connectionCheckTimer);
                this.connectionCheckTimer = undefined;
            }
            if (this.eventClient) {
                this.eventClient.stop();
                this.eventClient = null;
                if (this.eventsConnected) {
                    this.eventsConnected = false;
                    // best effort, the database may already be gone during shutdown
                    this.setState('info.eventsConnected', false, true);
                }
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
        if (typeof obj !== 'object' || !obj.message) {
            return;
        }
        if (obj.command !== 'send') {
            this.log.warn(`Unknown command '${obj.command}' received via sendTo`);
            if (obj.callback) {
                this.sendTo(obj.from, obj.command, { success: false, error: 'Unknown command' }, obj.callback);
            }
            return;
        }
        const ctx = {
            serverUrl: this.serverUrl,
            sessionId: this.sessionId,
            apiToken: String(this.config.apiToken || ''),
            log: this.log,
        };
        const payload = typeof obj.message === 'object' ? obj.message : {};
        if (this.messageFilter) {
            // its echo in the chat with yourself must not be taken as a new command
            this.messageFilter.rememberOwnSend(payload.caption || payload.text);
        }
        sendMessage(ctx, payload)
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
