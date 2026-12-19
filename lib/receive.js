'use strict';

/**
 * Receiving WhatsApp messages from Open-WA over its Socket.IO "/events" namespace.
 * The filter logic is kept free of ioBroker so it can be unit tested.
 */

const { maskPhone } = require('./send');

/**
 * Message object as Open-WA sends it in message.received / message.sent (only the fields used here).
 *
 * @typedef {object} OpenWaMessage
 * @property {string} [id] - message id
 * @property {string} [from] - sender (in groups: the group)
 * @property {string} [to] - recipient
 * @property {string} [chatId] - chat the message belongs to
 * @property {string} [author] - sender in a group
 * @property {string} [body] - text or caption
 * @property {string} [type] - message type
 * @property {number} [timestamp] - epoch seconds
 * @property {boolean} [fromMe] - written by the account itself
 * @property {boolean} [isGroup] - message in a group
 * @property {boolean} [isStatusBroadcast] - status update
 * @property {string | null} [senderPhone] - phone number of a privacy id sender (RESOLVE_LID_TO_PHONE)
 * @property {{name?: string, pushName?: string}} [contact] - sender name
 * @property {{mimetype?: string, data?: string, sizeBytes?: number, caption?: string}} [media] - media info
 */

/** How long a text sent by the adapter is remembered to recognise its echo in the own chat (ms) */
const OWN_SEND_MEMORY = 2 * 60 * 1000;

/** How many message ids are remembered to drop repeated deliveries */
const SEEN_IDS_MAX = 200;

/**
 * Reduces a WhatsApp id or phone number to its digits, e.g. "4915112345678@c.us" -> "4915112345678".
 * Returns '' for privacy ids (@lid), groups and anything that is not a phone number.
 *
 * @param {unknown} value - chat id, phone number or number as entered
 * @returns {string} digits of the phone number, or ''
 */
function phoneDigits(value) {
    let text = String(value === undefined || value === null ? '' : value).trim();
    if (!text) {
        return '';
    }
    if (text.includes('@')) {
        const [user, domain] = text.split('@');
        if (domain !== 'c.us' && domain !== 's.whatsapp.net') {
            return '';
        }
        // "4915112345678:12@s.whatsapp.net" carries a device suffix
        text = user.split(':')[0];
    }
    text = text.replace(/[\s\-/().]/g, '');
    if (text.startsWith('+')) {
        text = text.slice(1);
    } else if (text.startsWith('00')) {
        text = text.slice(2);
    }
    return /^\d+$/.test(text) ? text : '';
}

/**
 * Parses the allowlist from the configuration.
 * Entries are separated by comma, semicolon or line breaks. "*" allows every sender.
 * Phone numbers are normalized to digits, other ids (e.g. "...@lid") are kept as they are.
 *
 * @param {unknown} raw - allowlist as configured
 * @returns {{all: boolean, entries: Set<string>}} parsed allowlist
 */
function parseAllowlist(raw) {
    const entries = new Set();
    let all = false;
    for (const part of String(raw || '').split(/[,;\n]+/)) {
        const item = part.trim();
        if (!item) {
            continue;
        }
        if (item === '*') {
            all = true;
            continue;
        }
        entries.add(phoneDigits(item) || item.replace(/\s+/g, '').toLowerCase());
    }
    return { all, entries };
}

/**
 * Returns the sender of a message: in groups the author, otherwise "from".
 *
 * @param {OpenWaMessage} msg - message object from Open-WA
 * @returns {string} sender id
 */
function senderOf(msg) {
    return String((msg.isGroup && msg.author) || msg.from || '');
}

/**
 * Checks a sender against the allowlist. Compares the phone number (also the senderPhone
 * Open-WA adds for privacy ids with RESOLVE_LID_TO_PHONE=true) and the raw id.
 *
 * @param {OpenWaMessage} msg - message object from Open-WA
 * @param {{all: boolean, entries: Set<string>}} allowlist - parsed allowlist
 * @returns {boolean} true if the sender is allowed
 */
function isAllowedSender(msg, allowlist) {
    if (allowlist.all) {
        return true;
    }
    const sender = senderOf(msg);
    const candidates = [phoneDigits(sender), phoneDigits(msg.senderPhone), sender.toLowerCase()];
    return candidates.some(candidate => candidate && allowlist.entries.has(candidate));
}

/**
 * Checks whether an own message (fromMe) was written in the chat with yourself
 * ("Message yourself"). That chat is identified by the own phone number, or by
 * a message whose sender and recipient are the same (e.g. when WhatsApp uses a privacy id).
 *
 * @param {OpenWaMessage} msg - message object from Open-WA
 * @param {string} ownPhone - phone number of the session (digits), may be ''
 * @param {Set<string>} [ownIds] - other ids of the own account, e.g. its privacy id "...@lid"
 * @returns {boolean} true for the own chat
 */
function isSelfChat(msg, ownPhone, ownIds) {
    if (!msg.fromMe || msg.isGroup) {
        return false;
    }
    const chat = String(msg.chatId || msg.to || '');
    if (ownPhone && phoneDigits(chat) === ownPhone) {
        return true;
    }
    if (ownIds && ownIds.has(chat.toLowerCase())) {
        return true;
    }
    const from = String(msg.from || '').split(':')[0];
    const to = String(msg.to || '').split(':')[0];
    return Boolean(from) && from === to;
}

/**
 * Filters incoming events. Keeps the state that is needed to decide:
 * - remembers texts the adapter sent itself, so their echo in the own chat does not trigger scripts again
 * - remembers message ids, so a repeated delivery is dropped
 */
class MessageFilter {
    /**
     * @param {object} options - filter options
     * @param {boolean} options.selfChat - accept own messages in the chat with yourself
     * @param {boolean} options.groups - accept messages from groups
     * @param {unknown} options.allowlist - allowlist as configured
     * @param {() => number} [options.now] - clock, for tests
     */
    constructor(options) {
        this.selfChat = Boolean(options.selfChat);
        this.groups = Boolean(options.groups);
        this.allowlist = parseAllowlist(options.allowlist);
        this.now = options.now || Date.now;
        this.ownPhone = '';
        // privacy ids already looked up: id -> true if it is the own account
        this.knownIds = new Map();
        this.ownIds = new Set();
        this.ownSends = [];
        this.seenIds = [];
    }

    /**
     * @param {unknown} phone - phone number of the session
     */
    setOwnPhone(phone) {
        const digits = phoneDigits(phone);
        if (digits !== this.ownPhone) {
            this.ownPhone = digits;
            this.knownIds.clear();
            this.ownIds.clear();
        }
    }

    /**
     * Returns the privacy id (@lid) of an own message's chat when it still has to be resolved
     * to a phone number before check() can tell whether it is the chat with yourself.
     *
     * @param {OpenWaMessage} msg - message object from Open-WA
     * @returns {string} id to resolve, or ''
     */
    idToResolve(msg) {
        if (!this.selfChat || !this.ownPhone || !msg || !msg.fromMe || msg.isGroup) {
            return '';
        }
        const chat = String(msg.chatId || msg.to || '').toLowerCase();
        if (!chat.endsWith('@lid') || this.knownIds.has(chat)) {
            return '';
        }
        return chat;
    }

    /**
     * Stores the phone number Open-WA returned for a privacy id.
     *
     * @param {string} id - privacy id
     * @param {unknown} phone - phone number, or null if unknown
     */
    setIdPhone(id, phone) {
        const key = String(id).toLowerCase();
        const own = Boolean(this.ownPhone) && phoneDigits(phone) === this.ownPhone;
        this.knownIds.set(key, own);
        if (own) {
            this.ownIds.add(key);
        }
    }

    /**
     * Remembers a text or caption the adapter is about to send.
     *
     * @param {unknown} text - message text or caption
     */
    rememberOwnSend(text) {
        const value = String(text === undefined || text === null ? '' : text).trim();
        if (value) {
            this.ownSends.push({ text: value, time: this.now() });
        }
    }

    /**
     * @param {string} text - text of an own message
     * @returns {boolean} true if the adapter sent this text recently (the entry is used up)
     */
    consumeOwnSend(text) {
        const limit = this.now() - OWN_SEND_MEMORY;
        this.ownSends = this.ownSends.filter(entry => entry.time >= limit);
        const value = String(text || '').trim();
        const index = this.ownSends.findIndex(entry => entry.text === value);
        if (index === -1) {
            return false;
        }
        this.ownSends.splice(index, 1);
        return true;
    }

    /**
     * @param {unknown} id - message id
     * @returns {boolean} true if this id was already handled
     */
    alreadySeen(id) {
        if (!id) {
            return false;
        }
        const key = String(id);
        if (this.seenIds.includes(key)) {
            return true;
        }
        this.seenIds.push(key);
        if (this.seenIds.length > SEEN_IDS_MAX) {
            this.seenIds.shift();
        }
        return false;
    }

    /**
     * Decides whether a message event is passed to ioBroker.
     *
     * @param {string} event - "message.received" or "message.sent"
     * @param {OpenWaMessage} msg - message object from Open-WA
     * @returns {{accept: boolean, reason: string}} decision and reason (for the debug log)
     */
    check(event, msg) {
        if (!msg || typeof msg !== 'object') {
            return { accept: false, reason: 'no message data' };
        }
        if (msg.isStatusBroadcast || String(msg.from || msg.chatId || '').startsWith('status@')) {
            return { accept: false, reason: 'status update' };
        }
        if (msg.fromMe || event === 'message.sent') {
            if (!this.selfChat) {
                return { accept: false, reason: 'own message, chat with yourself is not enabled' };
            }
            if (!isSelfChat({ ...msg, fromMe: true }, this.ownPhone, this.ownIds)) {
                return { accept: false, reason: 'own message to another chat' };
            }
            const text = String(msg.body || (msg.media && msg.media.caption) || '');
            if (this.consumeOwnSend(text)) {
                return { accept: false, reason: 'message sent by this adapter' };
            }
            if (this.alreadySeen(msg.id)) {
                return { accept: false, reason: 'repeated delivery' };
            }
            return { accept: true, reason: 'chat with yourself' };
        }
        if (msg.isGroup && !this.groups) {
            return { accept: false, reason: 'group message, groups are not enabled' };
        }
        if (!isAllowedSender(msg, this.allowlist)) {
            return { accept: false, reason: `sender ${senderOf(msg)} is not in the allowlist` };
        }
        if (this.alreadySeen(msg.id)) {
            return { accept: false, reason: 'repeated delivery' };
        }
        return { accept: true, reason: 'sender in allowlist' };
    }
}

/**
 * Converts a message object into the values of the "received" states.
 *
 * @param {OpenWaMessage} msg - message object from Open-WA
 * @returns {{text: string, from: string, fromName: string, chatId: string, timestamp: number, type: string, isGroup: boolean, fromMe: boolean, messageId: string}} state values
 */
function toStateValues(msg) {
    const sender = senderOf(msg);
    const contact = msg.contact || {};
    const seconds = Number(msg.timestamp);
    return {
        text: String(msg.body || ''),
        from: phoneDigits(sender) || phoneDigits(msg.senderPhone) || sender,
        fromName: String(contact.name || contact.pushName || ''),
        chatId: String(msg.chatId || (msg.fromMe ? msg.to : msg.from) || ''),
        timestamp: Number.isFinite(seconds) && seconds > 0 ? seconds * 1000 : Date.now(),
        type: String(msg.type || 'text'),
        isGroup: Boolean(msg.isGroup),
        fromMe: Boolean(msg.fromMe),
        messageId: String(msg.id || ''),
    };
}

/**
 * Copy of the message for the JSON state, without inline media data (can be megabytes).
 *
 * @param {OpenWaMessage} msg - message object from Open-WA
 * @returns {OpenWaMessage} message without media.data
 */
function withoutMediaData(msg) {
    if (!msg.media || !msg.media.data) {
        return msg;
    }
    const { data, ...media } = msg.media;
    return { ...msg, media: { ...media, sizeBytes: media.sizeBytes || Math.floor((String(data).length * 3) / 4) } };
}

/**
 * Keeps a Socket.IO connection to Open-WA and subscribes to the events of one session.
 * The socket.io client handles reconnects by itself.
 */
class EventClient {
    /**
     * @param {object} options - connection options
     * @param {string} options.serverUrl - normalized Open-WA URL
     * @param {string} options.apiToken - Open-WA API key
     * @param {string} options.sessionId - Open-WA session id (not the name)
     * @param {string[]} options.events - events to subscribe to
     * @param {(event: string, data: OpenWaMessage & {status?: string}) => void} options.onEvent - called for every event
     * @param {(connected: boolean, reason?: string) => void} options.onConnection - called on connect / disconnect
     * @param {(text: string) => void} options.onError - called for errors reported by Open-WA
     * @param {typeof import('socket.io-client').io} [options.io] - socket.io client factory, for tests
     */
    constructor(options) {
        this.options = options;
        this.socket = null;
    }

    /**
     * Connects and subscribes; reconnects are handled by socket.io.
     */
    start() {
        const io = this.options.io || require('socket.io-client').io;
        const socket = io(`${this.options.serverUrl}/events`, {
            auth: { apiKey: this.options.apiToken },
            transports: ['websocket'],
            reconnection: true,
            reconnectionDelay: 2000,
            reconnectionDelayMax: 60000,
        });
        this.socket = socket;

        socket.on('connect', () => {
            socket.emit('message', {
                type: 'subscribe',
                sessionId: this.options.sessionId,
                events: this.options.events,
                requestId: 'iobroker-subscribe',
            });
        });
        socket.on('disconnect', reason => this.options.onConnection(false, String(reason)));
        socket.on('connect_error', error => this.options.onConnection(false, maskPhone(error && error.message)));
        socket.on('message', msg => {
            if (!msg || typeof msg !== 'object') {
                return;
            }
            if (msg.type === 'subscribed') {
                this.options.onConnection(true);
            } else if (msg.type === 'event' && msg.payload) {
                if (msg.payload.sessionId && msg.payload.sessionId !== this.options.sessionId) {
                    return;
                }
                this.options.onEvent(String(msg.payload.event), msg.payload.data || {});
            } else if (msg.type === 'error') {
                // texts of Open-WA may quote a phone number or chat id
                this.options.onError(maskPhone(`${msg.code}: ${msg.message}`));
            }
        });
    }

    /**
     * Closes the connection.
     */
    stop() {
        if (this.socket) {
            this.socket.removeAllListeners();
            this.socket.disconnect();
            this.socket = null;
        }
    }
}

module.exports = {
    EventClient,
    MessageFilter,
    phoneDigits,
    parseAllowlist,
    isAllowedSender,
    isSelfChat,
    toStateValues,
    withoutMediaData,
    OWN_SEND_MEMORY,
};
