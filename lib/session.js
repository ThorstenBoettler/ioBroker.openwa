'use strict';

/**
 * Creating and starting the WhatsApp session in OpenWA and reading its QR code,
 * so a session can be linked from the instance settings.
 * Kept separate from main.js so it can be unit tested without ioBroker.
 */

const { request } = require('./connection');
const { maskPhone } = require('./send');

/** Name used when no session is configured */
const DEFAULT_SESSION_NAME = 'iobroker';

/** Session names OpenWA accepts */
const SESSION_NAME_PATTERN = /^[A-Za-z0-9-]{3,50}$/;

/** Starting a session launches the WhatsApp engine (a browser for whatsapp-web.js), which takes a while */
const START_TIMEOUT = 120 * 1000;

/** Session states in which the session has to be started to get a QR code */
const STARTABLE = ['created', 'disconnected', 'failed'];

/** QR codes OpenWA returns: a data URL of an image */
const QR_DATA_URL = /^data:image\/(png|jpeg|gif|webp|svg\+xml);base64,[A-Za-z0-9+/=]+$/;

/**
 * Returns the error text OpenWA sent, or a generic one.
 *
 * @param {{status: number, data: Record<string, unknown> | Record<string, unknown>[] | null}} res - response
 * @returns {string} reason
 */
function errorText(res) {
    const message = res.data && !Array.isArray(res.data) ? res.data.message : undefined;
    const text = Array.isArray(message) ? message.join(', ') : message;
    // texts of Open-WA may quote a phone number or chat id
    return text ? `${maskPhone(text)} (status ${res.status})` : `Open-WA responded with status ${res.status}`;
}

/**
 * Finds a session by id or by name.
 *
 * @param {{serverUrl: string, apiToken: string}} ctx - connection settings
 * @param {string} idOrName - session id or name
 * @returns {Promise<{session?: Record<string, unknown>, error?: string}>} the session, an error, or neither if not found
 */
async function findSession(ctx, idOrName) {
    const res = await request(`${ctx.serverUrl}/api/sessions/${encodeURIComponent(idOrName)}`, 'GET', ctx.apiToken);
    if (res.status === 200 && res.data && !Array.isArray(res.data)) {
        return { session: res.data };
    }
    if (res.status === 401) {
        return { error: 'API key rejected by Open-WA (status 401)' };
    }
    if (res.status !== 400 && res.status !== 404) {
        return { error: errorText(res) };
    }
    const byName = await request(
        `${ctx.serverUrl}/api/sessions?name=${encodeURIComponent(idOrName)}`,
        'GET',
        ctx.apiToken,
    );
    if (byName.status === 200 && Array.isArray(byName.data)) {
        const session = byName.data.find(s => s && s.name === idOrName) || (byName.data.length === 1 && byName.data[0]);
        return session ? { session } : {};
    }
    return byName.status === 401 ? { error: 'API key rejected by Open-WA (status 401)' } : {};
}

/**
 * Makes sure the session exists and runs, so that OpenWA shows a QR code for it.
 * The session is created when no session with this id or name exists.
 *
 * @param {{serverUrl: string, apiToken: string}} ctx - connection settings
 * @param {unknown} idOrName - session id or name as configured, empty for the default name
 * @returns {Promise<{error?: string, session?: Record<string, unknown>, name?: string, created?: boolean, started?: boolean}>} result
 */
async function ensureSessionStarted(ctx, idOrName) {
    const name = String(idOrName || '').trim() || DEFAULT_SESSION_NAME;
    try {
        const found = await findSession(ctx, name);
        if (found.error) {
            return { error: found.error };
        }
        let session = found.session;
        let created = false;
        if (!session) {
            if (!SESSION_NAME_PATTERN.test(name)) {
                return {
                    error: `'${name}' is no valid session name: use 3 to 50 letters, digits or hyphens`,
                };
            }
            const res = await request(`${ctx.serverUrl}/api/sessions`, 'POST', ctx.apiToken, { body: { name } });
            if (res.status !== 200 && res.status !== 201) {
                return { error: `Cannot create session '${name}': ${errorText(res)}` };
            }
            if (!res.data || typeof res.data !== 'object' || Array.isArray(res.data)) {
                return { error: `Cannot create session '${name}': unexpected answer of Open-WA` };
            }
            session = res.data;
            created = true;
        }

        const status = String(session.status || 'created');
        if (!STARTABLE.includes(status)) {
            // already starting, waiting for the QR code or linked
            return { session, name, created, started: false };
        }
        const res = await request(
            `${ctx.serverUrl}/api/sessions/${encodeURIComponent(String(session.id))}/start`,
            'POST',
            ctx.apiToken,
            { timeout: START_TIMEOUT },
        );
        // 400: already started or starting - fine as well
        if ((res.status < 200 || res.status >= 300) && res.status !== 400) {
            return { error: `Cannot start session '${session.name || name}': ${errorText(res)}`, session, name };
        }
        return { session, name, created, started: true };
    } catch (error) {
        if (error && error.name === 'TimeoutError') {
            return { error: 'Open-WA did not answer in time. The session may still be starting, check its status' };
        }
        const cause = error && error.cause ? ` (${error.cause.code || error.cause.message})` : '';
        return { error: maskPhone(`${error && error.message}${cause}`) };
    }
}

/**
 * Reads the current QR code of a session.
 *
 * @param {{serverUrl: string, apiToken: string}} ctx - connection settings
 * @param {string} sessionId - session id
 * @returns {Promise<{qrCode?: string, status?: string, error?: string}>} QR code as data URL; none if the session shows no QR code now
 */
async function fetchQrCode(ctx, sessionId) {
    try {
        const res = await request(
            `${ctx.serverUrl}/api/sessions/${encodeURIComponent(sessionId)}/qr`,
            'GET',
            ctx.apiToken,
        );
        const data = res.data;
        if (res.status === 200 && data && !Array.isArray(data)) {
            const qrCode = typeof data.qrCode === 'string' && QR_DATA_URL.test(data.qrCode) ? data.qrCode : undefined;
            return { qrCode, status: data.status ? String(data.status) : undefined };
        }
        // 400: no QR code right now (still starting, or already linked)
        if (res.status === 400) {
            return {};
        }
        return { error: errorText(res) };
    } catch (error) {
        return { error: maskPhone(error && error.message) };
    }
}

/**
 * Builds the HTML shown in the instance settings for a QR code.
 *
 * @param {string | undefined} qrCode - QR code as data URL
 * @returns {string} HTML, empty without a valid QR code
 */
function qrCodeHtml(qrCode) {
    if (!qrCode || !QR_DATA_URL.test(qrCode)) {
        return '';
    }
    return `<img src="${qrCode}" alt="WhatsApp QR code" style="width:264px;height:264px;background:#fff;padding:8px;border-radius:4px">`;
}

module.exports = {
    ensureSessionStarted,
    fetchQrCode,
    findSession,
    qrCodeHtml,
    DEFAULT_SESSION_NAME,
    SESSION_NAME_PATTERN,
};
