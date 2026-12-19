'use strict';

/**
 * Send logic for Open-WA. Kept separate from main.js so it can be unit tested
 * without a running ioBroker installation.
 */

/** Message texts in the debug log are cut after this many characters */
const LOG_TEXT_LENGTH = 20;

/**
 * Masks phone numbers (runs of 6 or more digits) for the log, only the last 3 digits stay visible.
 * Users often post debug logs in the forum, so numbers must not appear there in full.
 *
 * @param {unknown} value - phone number, chat id or any text that may contain one
 * @returns {string} masked text
 */
function maskPhone(value) {
    return String(value ?? '').replace(/\d{6,}/g, digits => `${'*'.repeat(digits.length - 3)}${digits.slice(-3)}`);
}

/**
 * Shortens a message text for the log.
 *
 * @param {unknown} value - message text
 * @returns {string} quoted start of the text and its length
 */
function shortenText(value) {
    const text = String(value ?? '');
    if (text.length <= LOG_TEXT_LENGTH) {
        return `'${text}'`;
    }
    return `'${text.slice(0, LOG_TEXT_LENGTH)}…' (${text.length} chars)`;
}

/** Fields of an Open-WA answer that may echo a message text */
const TEXT_FIELDS = ['text', 'body', 'caption', 'content', 'message'];

/**
 * Builds the log text for an answer of Open-WA: phone numbers masked, echoed message texts shortened,
 * media data left out.
 *
 * @param {unknown} data - parsed answer
 * @returns {string} log text
 */
function redactResponse(data) {
    /**
     * @param {unknown} value - part of the answer
     * @param {string} key - name of the field
     * @param {number} depth - nesting depth
     * @returns {unknown} redacted part
     */
    const redact = (value, key, depth) => {
        if (typeof value === 'string') {
            if (key === 'base64' || key === 'data') {
                return `<${value.length} chars>`;
            }
            return TEXT_FIELDS.includes(key) ? shortenText(maskPhone(value)) : maskPhone(value);
        }
        if (!value || typeof value !== 'object' || depth > 5) {
            return value;
        }
        if (Array.isArray(value)) {
            return value.map(item => redact(item, key, depth + 1));
        }
        return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, redact(v, k, depth + 1)]));
    };
    return JSON.stringify(redact(data, '', 0));
}

/** Timeout for every request to Open-WA (ms) */
const REQUEST_TIMEOUT = 30 * 1000;

/** Per media type: Open-WA endpoint, default MIME type and default file name */
const MEDIA_TYPES = {
    image: { endpoint: 'send-image', mime: 'image/png', filename: 'image.png' },
    video: { endpoint: 'send-video', mime: 'video/mp4', filename: 'video.mp4' },
    audio: { endpoint: 'send-audio', mime: 'audio/mpeg', filename: 'audio.mp3' },
    document: { endpoint: 'send-document', mime: 'application/pdf', filename: 'document.pdf' },
};

/** File extensions for common MIME types, used to build a default file name */
const MIME_EXTENSIONS = {
    'image/jpeg': 'jpg',
    'image/png': 'png',
    'image/webp': 'webp',
    'video/mp4': 'mp4',
    'audio/mpeg': 'mp3',
    'audio/ogg': 'ogg',
    'application/pdf': 'pdf',
};

/**
 * Builds the default file name for a media message from its type and MIME type.
 *
 * @param {string} msgType - image, video, audio or document
 * @param {string} mimeType - MIME type of the file
 * @returns {string} file name
 */
function defaultFilename(msgType, mimeType) {
    const ext = MIME_EXTENSIONS[String(mimeType).split(';')[0].trim().toLowerCase()];
    if (!ext) {
        return MEDIA_TYPES[msgType].filename;
    }
    return MEDIA_TYPES[msgType].filename.replace(/\.[^.]+$/, `.${ext}`);
}

/**
 * Normalizes the configured server URL (trims and removes trailing slashes).
 *
 * @param {unknown} url - configured URL
 * @returns {string} normalized URL
 */
function normalizeServerUrl(url) {
    return String(url || '')
        .trim()
        .replace(/\/+$/, '');
}

/**
 * Builds the WhatsApp chat id from what the user entered.
 * - an id that already contains "@" (e.g. "...@c.us", "...@g.us", "...@lid") is used as it is
 * - groups: spaces are removed, "@g.us" is appended
 * - private chats: "+", "00", spaces, "-", "/", "(", ")" and "." are removed, "@c.us" is appended
 *
 * @param {unknown} raw - recipient as entered
 * @param {unknown} chatType - 'private' or 'group'
 * @returns {{chatId?: string, error?: string}} chat id or error text
 */
function normalizeChatId(raw, chatType) {
    const input = raw === undefined || raw === null ? '' : String(raw).trim();
    if (!input) {
        return { error: 'Empty recipient' };
    }
    if (input.includes('@')) {
        return { chatId: input.replace(/\s+/g, '') };
    }
    if (chatType === 'group') {
        const groupId = input.replace(/\s+/g, '');
        if (!/^[0-9-]+$/.test(groupId)) {
            return { error: `Invalid group ID '${maskPhone(input)}'` };
        }
        return { chatId: `${groupId}@g.us` };
    }
    let number = input.replace(/[\s\-/().]/g, '');
    if (number.startsWith('+')) {
        number = number.slice(1);
    } else if (number.startsWith('00')) {
        number = number.slice(2);
    }
    if (!/^\d+$/.test(number)) {
        return { error: `Invalid phone number '${maskPhone(input)}'` };
    }
    if (number.startsWith('0')) {
        return {
            error: `Phone number '${maskPhone(input)}' must be in international format with country code, e.g. 4915112345678`,
        };
    }
    return { chatId: `${number}@c.us` };
}

/**
 * Sends one message to Open-WA.
 *
 * @param {object} ctx - connection settings and logger
 * @param {string} ctx.serverUrl - normalized Open-WA URL
 * @param {string} ctx.sessionId - Open-WA session ID
 * @param {string} ctx.apiToken - Open-WA API key
 * @param {ioBroker.Logger} ctx.log - adapter logger
 * @param {Record<string, unknown>} msg - payload of sendTo(..., 'send', msg)
 * @returns {Promise<Record<string, unknown>>} result for the calling script, always an object with `success`
 */
async function sendMessage(ctx, msg) {
    const { serverUrl, sessionId, apiToken, log } = ctx;

    /**
     * @param {string} logText - text for the log
     * @param {string} error - error for the script
     */
    const reject = (logText, error) => {
        log.warn(`Message discarded: ${logText}`);
        return { success: false, error };
    };

    if (!serverUrl) {
        return reject('No Open-WA server URL configured!', 'No server URL configured');
    }
    if (!sessionId) {
        return reject('No Open-WA session ID configured!', 'No session ID configured');
    }

    const messageText = msg.text;
    const rawNumber = msg.to || msg.phone;
    // "chatType" is sent by the Blockly block, "type" is the documented sendTo parameter
    const chatType = msg.chatType || msg.type || 'private';
    const msgType = String(msg.msgType || 'text');
    const mediaUrl = msg.url ? String(msg.url).trim() : '';
    const mediaBase64 = msg.base64 ? String(msg.base64).trim() : '';
    const captionText = msg.caption ? String(msg.caption).trim() : '';
    const filename = msg.filename ? String(msg.filename).trim() : '';

    const recipient = normalizeChatId(rawNumber, chatType);
    if (!recipient.chatId) {
        return reject(`${recipient.error}!`, recipient.error || 'Invalid recipient');
    }
    const targetChatId = recipient.chatId;
    log.debug(`Recipient: ${maskPhone(targetChatId)} (chat type: ${String(chatType)})`);

    const sessionPath = `${serverUrl}/api/sessions/${encodeURIComponent(sessionId)}/messages`;
    let apiUrl;
    let body;

    if (Object.prototype.hasOwnProperty.call(MEDIA_TYPES, msgType)) {
        const media = MEDIA_TYPES[msgType];
        if (!mediaUrl && !mediaBase64) {
            return reject(
                `For ${msgType} messages, either URL or Base64 data must be provided!`,
                `Missing ${msgType} data (URL or Base64)`,
            );
        }
        let mimeType = msg.mimeType ? String(msg.mimeType) : 'auto';
        if (mimeType === 'auto') {
            mimeType = media.mime;
        }

        apiUrl = `${sessionPath}/${media.endpoint}`;
        body = {
            chatId: targetChatId,
            mimetype: mimeType,
            filename: filename || defaultFilename(msgType, mimeType),
            ...(mediaUrl ? { url: mediaUrl } : {}),
            ...(mediaBase64 ? { base64: mediaBase64 } : {}),
            ...(msgType !== 'audio' ? { caption: captionText || (messageText ? String(messageText) : '') } : {}),
        };
        log.info(`Sending WhatsApp ${msgType}`);
    } else if (msgType === 'text') {
        if (!messageText) {
            return reject('The message text is empty!', 'Empty message');
        }
        apiUrl = `${sessionPath}/send-text`;
        body = {
            chatId: targetChatId,
            text: String(messageText),
        };
        log.info('Sending WhatsApp text');
        log.debug(`Message text: ${shortenText(messageText)}`);
    } else {
        return reject(`Unknown message type '${msgType}'!`, `Unknown message type: ${msgType}`);
    }

    // no full phone numbers, message texts or media data in the log
    const logBody = Object.fromEntries(
        Object.entries(body).map(([key, value]) => {
            if (key === 'chatId') {
                return [key, maskPhone(value)];
            }
            if (key === 'text' || key === 'caption') {
                return [key, shortenText(value)];
            }
            if (key === 'base64') {
                return [key, `<${String(value).length} chars>`];
            }
            return [key, value];
        }),
    );
    log.debug(`Request to ${apiUrl}: ${JSON.stringify(logBody)}`);

    try {
        const response = await fetch(apiUrl, {
            method: 'POST',
            headers: {
                'x-api-key': apiToken,
                'Content-Type': 'application/json',
            },
            body: JSON.stringify(body),
            signal: AbortSignal.timeout(REQUEST_TIMEOUT),
        });

        const textResponse = await response.text();
        let data = {};
        try {
            if (textResponse && textResponse.trim()) {
                data = JSON.parse(textResponse);
            }
            log.debug(`Open-WA response (status ${response.status}): ${redactResponse(data)}`);
        } catch {
            // the parser error quotes the start of the answer, which may contain a chat id or message text
            log.warn(`Could not parse API response of Open-WA as JSON (status ${response.status})`);
            log.debug(`Open-WA response (status ${response.status}): ${shortenText(maskPhone(textResponse))}`);
            data = { rawText: textResponse };
        }

        if (response.ok) {
            log.info('Message successfully sent to Open-WA.');
            return {
                success: true,
                status: response.status,
                id: data.messageId || data.id || null,
                timestamp: data.timestamp || null,
            };
        }
        log.error(`Error sending message: Open-WA responded with status ${response.status}`);
        return { success: false, status: response.status, error: data };
    } catch (error) {
        const reason =
            error.name === 'TimeoutError'
                ? `No answer from Open-WA within ${REQUEST_TIMEOUT / 1000} s`
                : maskPhone(`${error.message}${error.cause ? ` (${error.cause.code || error.cause.message})` : ''}`);
        log.error(`Send failed: ${reason}`);
        return { success: false, error: reason };
    }
}

/**
 * Turns the result of sendMessage into the answer for a sendTo button of the instance settings:
 * `{result}` with a text on success, `{error}` with the reason otherwise.
 *
 * @param {Record<string, unknown>} result - result of sendMessage
 * @returns {{result?: string, error?: string}} answer
 */
function toButtonAnswer(result) {
    if (result && result.success) {
        return { result: 'TEXT_TEST_SENT' };
    }
    const error = result && result.error;
    if (typeof error === 'string' && error) {
        return { error };
    }
    if (error && typeof error === 'object' && !Array.isArray(error)) {
        const message = Object.prototype.hasOwnProperty.call(error, 'message') ? Reflect.get(error, 'message') : '';
        const text = Array.isArray(message) ? message.join(', ') : message;
        const status = result.status ? ` (status ${String(result.status)})` : '';
        return { error: `${text ? String(text) : JSON.stringify(error)}${status}` };
    }
    return {
        error: result && result.status ? `Open-WA responded with status ${String(result.status)}` : 'Unknown error',
    };
}

module.exports = {
    sendMessage,
    toButtonAnswer,
    defaultFilename,
    normalizeServerUrl,
    normalizeChatId,
    maskPhone,
    shortenText,
    redactResponse,
    REQUEST_TIMEOUT,
};
