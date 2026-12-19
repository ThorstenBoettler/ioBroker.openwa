'use strict';

/**
 * Privacy filter for error reports sent by the ioBroker Sentry plugin.
 *
 * The adapter handles WhatsApp phone numbers, chat ids and message texts. None of them may reach
 * the error reports. The code itself keeps them out of error messages and the log; this filter is
 * the second line of defence: it masks every phone number / chat id left in a report and drops the
 * log lines Sentry collects as breadcrumbs, because they may contain the start of a message text.
 * Kept separate from main.js so it can be unit tested without ioBroker.
 */

const { maskPhone } = require('./send');

/** Breadcrumb categories that are removed from reports (log lines may contain parts of message texts) */
const DROPPED_BREADCRUMB_CATEGORIES = ['console'];

/** Nesting depth up to which objects of a report are scrubbed */
const MAX_DEPTH = 8;

/**
 * Masks phone numbers and chat ids in all strings of a value, also in nested objects and arrays.
 *
 * @param {unknown} value - any value of a report
 * @param {number} [depth] - current nesting depth
 * @returns {unknown} the value with masked strings
 */
function scrubValue(value, depth = 0) {
    if (typeof value === 'string') {
        return maskPhone(value);
    }
    if (!value || typeof value !== 'object' || depth >= MAX_DEPTH) {
        return value;
    }
    if (Array.isArray(value)) {
        return value.map(item => scrubValue(item, depth + 1));
    }
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, scrubValue(item, depth + 1)]));
}

/**
 * The parts of a Sentry event that may carry personal data.
 *
 * @typedef {object} SentryEvent
 * @property {unknown} [message] - message of captureMessage
 * @property {unknown} [logentry] - formatted message
 * @property {{values?: Array<{value?: unknown, stacktrace?: {frames?: Array<Record<string, unknown>>}}>}} [exception] - exceptions with their message and stack trace
 * @property {Array<{category?: string, message?: unknown, data?: unknown}>} [breadcrumbs] - log lines, HTTP requests, ... before the error
 * @property {unknown} [extra] - additional data
 * @property {unknown} [request] - HTTP request
 * @property {unknown} [contexts] - additional contexts
 */

/**
 * Removes personal data from a Sentry event before it is sent.
 * Stack frames (file names, line numbers, function names) are kept, they are needed to find the bug.
 *
 * @param {SentryEvent} event - Sentry event
 * @returns {SentryEvent} the same event, scrubbed
 */
function scrubSentryEvent(event) {
    if (!event || typeof event !== 'object') {
        return event;
    }
    if (event.message !== undefined) {
        event.message = scrubValue(event.message);
    }
    if (event.logentry !== undefined) {
        event.logentry = scrubValue(event.logentry);
    }
    const exceptions = event.exception && Array.isArray(event.exception.values) ? event.exception.values : [];
    for (const exception of exceptions) {
        if (typeof exception.value === 'string') {
            exception.value = maskPhone(exception.value);
        }
        if (exception.stacktrace && Array.isArray(exception.stacktrace.frames)) {
            for (const frame of exception.stacktrace.frames) {
                // local variables could hold a message; Node does not send them by default, but be sure
                delete frame.vars;
            }
        }
    }
    if (Array.isArray(event.breadcrumbs)) {
        event.breadcrumbs = event.breadcrumbs
            .filter(crumb => crumb && !DROPPED_BREADCRUMB_CATEGORIES.includes(String(crumb.category)))
            .map(crumb => ({
                ...crumb,
                ...(crumb.message !== undefined ? { message: scrubValue(crumb.message) } : {}),
                ...(crumb.data !== undefined ? { data: scrubValue(crumb.data) } : {}),
            }));
    }
    if (event.extra !== undefined) {
        event.extra = scrubValue(event.extra);
    }
    if (event.request !== undefined) {
        event.request = scrubValue(event.request);
    }
    if (event.contexts !== undefined) {
        event.contexts = scrubValue(event.contexts);
    }
    return event;
}

/**
 * Registers the privacy filter with the Sentry plugin of the adapter, if it is active.
 *
 * @param {Pick<ioBroker.Adapter, 'supportsFeature' | 'getPluginInstance'>} adapter - adapter instance
 * @returns {boolean} true if the filter was registered
 */
function registerSentryFilter(adapter) {
    if (!adapter || typeof adapter.supportsFeature !== 'function' || !adapter.supportsFeature('PLUGINS')) {
        return false;
    }
    const plugin = typeof adapter.getPluginInstance === 'function' ? adapter.getPluginInstance('sentry') : null;
    const Sentry = plugin && typeof plugin.getSentryObject === 'function' ? plugin.getSentryObject() : null;
    if (!Sentry) {
        return false;
    }
    // the global scope applies to every event, also to those of forked scopes
    const scope = typeof Sentry.getGlobalScope === 'function' ? Sentry.getGlobalScope() : null;
    if (scope && typeof scope.addEventProcessor === 'function') {
        scope.addEventProcessor(scrubSentryEvent);
        return true;
    }
    if (typeof Sentry.addEventProcessor === 'function') {
        Sentry.addEventProcessor(scrubSentryEvent);
        return true;
    }
    return false;
}

/**
 * Turns any thrown value into a log text without phone numbers or chat ids.
 *
 * @param {unknown} error - thrown value
 * @returns {string} masked error message
 */
function safeErrorMessage(error) {
    const text = error && typeof error === 'object' && 'message' in error ? error.message : error;
    return maskPhone(text);
}

module.exports = { scrubSentryEvent, registerSentryFilter, safeErrorMessage, scrubValue };
