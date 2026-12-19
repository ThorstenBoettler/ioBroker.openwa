'use strict';

/**
 * Connection check against Open-WA: is the server reachable, is the API key valid
 * and is the WhatsApp session logged in (status "ready")?
 * Kept separate from main.js so it can be unit tested without ioBroker.
 */

const { maskPhone } = require('./send');

/** Timeout for each request of the connection check (ms) */
const CHECK_TIMEOUT = 10 * 1000;

/** Hints for session states that need action from the user */
const STATUS_HINTS = {
    qr_ready: 'scan the QR code in the instance settings or in the Open-WA dashboard',
    action_required: 'open the Open-WA dashboard, the session needs attention',
    disconnected: 'start the session in the instance settings or in the Open-WA dashboard',
    created: 'start the session in the instance settings or in the Open-WA dashboard',
    failed: 'check the session in the Open-WA dashboard',
};

/*
 * Result of a check:
 * - connected: true when messages can be sent
 * - status: WhatsApp session status from Open-WA, or 'unknown'
 * - sessionId: session id to use for sending (may be resolved from a session name)
 * - reason: why connected is false, empty otherwise
 * - notice: optional additional information for the log
 * - phone: phone number of the WhatsApp account, when Open-WA reports it
 * - unreachable: true when Open-WA did not answer at all (not running, wrong URL or port)
 * - noSession: true when Open-WA answers and accepts the key, but no session is configured
 */

/**
 * Turns a fetch error into a readable reason.
 *
 * @param {Error & {cause?: {code?: string, message?: string}}} error - error thrown by fetch
 * @returns {string} reason
 */
function describeFetchError(error) {
    if (error && error.name === 'TimeoutError') {
        return `No answer within ${CHECK_TIMEOUT / 1000} s (is the URL/port correct and Open-WA running?)`;
    }
    const cause = error && error.cause ? ` (${error.cause.code || error.cause.message})` : '';
    return maskPhone(`${error && error.message}${cause}`);
}

/**
 * Sends one request to Open-WA and parses the JSON answer.
 *
 * @param {string} url - full URL
 * @param {string} method - HTTP method
 * @param {string} apiToken - Open-WA API key
 * @param {{body?: unknown, timeout?: number}} [options] - JSON body and timeout in ms (default CHECK_TIMEOUT)
 * @returns {Promise<{status: number, data: Record<string, unknown> | Record<string, unknown>[] | null}>} HTTP status and parsed body (null if not JSON)
 */
async function request(url, method, apiToken, options = {}) {
    const response = await fetch(url, {
        method,
        headers: { 'x-api-key': apiToken, 'Content-Type': 'application/json' },
        body: options.body === undefined ? undefined : JSON.stringify(options.body),
        signal: AbortSignal.timeout(options.timeout || CHECK_TIMEOUT),
    });
    const text = await response.text().catch(() => '');
    let data = null;
    try {
        data = text ? JSON.parse(text) : null;
    } catch {
        data = null;
    }
    return { status: response.status, data };
}

/**
 * Builds the result for a session object returned by Open-WA.
 *
 * @param {Record<string, unknown>} session - session object from Open-WA
 * @returns {{connected: boolean, status: string, sessionId: string, reason: string, notice?: string, phone?: string}} result
 */
function fromSession(session) {
    const status = String((session && session.status) || 'unknown');
    if (status === 'ready') {
        return {
            connected: true,
            status,
            sessionId: String(session.id),
            reason: '',
            phone: String(session.phone || ''),
        };
    }
    const hint = STATUS_HINTS[status] ? `: ${STATUS_HINTS[status]}` : '';
    // lastError is a text of Open-WA / WhatsApp and may contain a phone number
    const lastError = session && session.lastError ? ` (${maskPhone(session.lastError)})` : '';
    return {
        connected: false,
        status,
        sessionId: String(session.id),
        reason: `WhatsApp session is not ready, status '${status}'${hint}${lastError}`,
    };
}

/**
 * Checks Open-WA and the configured WhatsApp session.
 *
 * @param {object} ctx - connection settings
 * @param {string} ctx.serverUrl - normalized Open-WA URL
 * @param {string} ctx.sessionId - session id to check (or session name)
 * @param {string} ctx.apiToken - Open-WA API key
 * @param {string} [ctx.sessionName] - session id or name from the settings, looked up by name if sessionId is not found
 * @returns {Promise<{connected: boolean, status: string, sessionId: string, reason: string, notice?: string, phone?: string, unreachable?: boolean, noSession?: boolean}>} result
 */
async function checkSession(ctx) {
    const { serverUrl, sessionId, apiToken } = ctx;
    // the configured value: after a name was resolved, sessionId holds the id, which changes when the session is recreated
    const sessionName = ctx.sessionName || sessionId;
    const base = { connected: false, status: 'unknown', sessionId };

    try {
        if (!sessionId) {
            const validate = await request(`${serverUrl}/api/auth/validate`, 'POST', apiToken);
            if (validate.status >= 200 && validate.status < 300) {
                return { ...base, reason: 'No session ID configured', noSession: true };
            }
            return { ...base, reason: `API key rejected by Open-WA (status ${validate.status})` };
        }

        const res = await request(`${serverUrl}/api/sessions/${encodeURIComponent(sessionId)}`, 'GET', apiToken);

        if (res.status === 200 && res.data && !Array.isArray(res.data)) {
            return fromSession(res.data);
        }
        if (res.status === 401) {
            return { ...base, reason: 'API key rejected by Open-WA (status 401)' };
        }
        if (res.status === 400 || res.status === 404) {
            // maybe the session name was entered instead of the id
            const byName = await request(
                `${serverUrl}/api/sessions?name=${encodeURIComponent(sessionName)}`,
                'GET',
                apiToken,
            );
            if (byName.status === 200 && Array.isArray(byName.data) && byName.data.length === 1) {
                const result = fromSession(byName.data[0]);
                result.notice = `Session name '${sessionName}' resolved to session id '${result.sessionId}'`;
                return result;
            }
            return {
                ...base,
                reason: `Session '${sessionName}' not found in Open-WA (use the session id or name from the Open-WA dashboard)`,
            };
        }
        if (res.status === 403) {
            // the key may send but not read sessions: fall back to validating the key only
            const validate = await request(`${serverUrl}/api/auth/validate`, 'POST', apiToken);
            if (validate.status >= 200 && validate.status < 300) {
                return {
                    connected: true,
                    status: 'unknown',
                    sessionId,
                    reason: '',
                    notice: 'The API key may not read the session status (403), only the key itself was checked',
                };
            }
            return { ...base, reason: `API key rejected by Open-WA (status ${validate.status})` };
        }
        return { ...base, reason: `Open-WA responded with status ${res.status}` };
    } catch (error) {
        return { ...base, reason: describeFetchError(error), unreachable: true };
    }
}

/**
 * Asks Open-WA for the phone number behind a contact id, e.g. a privacy id "...@lid".
 *
 * @param {object} ctx - connection settings
 * @param {string} ctx.serverUrl - normalized Open-WA URL
 * @param {string} ctx.sessionId - session id
 * @param {string} ctx.apiToken - Open-WA API key
 * @param {string} contactId - contact id to resolve
 * @returns {Promise<string | null>} phone digits, or null if Open-WA does not know it (throws on network errors)
 */
async function resolveContactPhone(ctx, contactId) {
    const url = `${ctx.serverUrl}/api/sessions/${encodeURIComponent(ctx.sessionId)}/contacts/${encodeURIComponent(contactId)}/phone`;
    const res = await request(url, 'GET', ctx.apiToken);
    if (res.status !== 200 || !res.data || Array.isArray(res.data)) {
        throw new Error(`Open-WA responded with status ${res.status}`);
    }
    return res.data.phone ? String(res.data.phone) : null;
}

module.exports = { checkSession, resolveContactPhone, describeFetchError, request, CHECK_TIMEOUT };
