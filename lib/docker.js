'use strict';

/**
 * Helpers for the OpenWA container that `@iobroker/plugin-docker` starts from docker-compose.yaml.
 * Kept separate from main.js so it can be unit tested without ioBroker.
 */

const { randomBytes } = require('node:crypto');

/** OpenWA refuses to start in production with an API_MASTER_KEY shorter than this */
const MIN_API_KEY_LENGTH = 32;

/** Port of the container, as published in docker-compose.yaml when nothing is configured */
const DEFAULT_DOCKER_PORT = 2785;

/** First version of `@iobroker/plugin-docker` that decrypts encryptedNative (the API key) for the compose file */
const MIN_PLUGIN_VERSION = '1.5.0';

/**
 * Returns the URL under which the adapter reaches the container: the published port on this host.
 * An address that listens on all interfaces is reached via the loopback address.
 *
 * @param {{dockerBind?: unknown, dockerPort?: unknown}} config - adapter configuration
 * @returns {string} URL without trailing slash
 */
function dockerServerUrl(config) {
    let host = String(config.dockerBind || '').trim();
    if (!host || host === '0.0.0.0' || host === '::' || host === '[::]') {
        host = '127.0.0.1';
    } else if (host.includes(':') && !host.startsWith('[')) {
        host = `[${host}]`;
    }
    const port = parseInt(String(config.dockerPort), 10) || DEFAULT_DOCKER_PORT;
    return `http://${host}:${port}`;
}

/**
 * Creates an API key for the container (64 hex characters).
 *
 * @returns {string} new key
 */
function generateApiKey() {
    return randomBytes(32).toString('hex');
}

/**
 * Compares two versions like "1.4.0" (pre-release suffixes are ignored).
 *
 * @param {string} version - version to check
 * @param {string} minimum - required version
 * @returns {boolean} true if version >= minimum
 */
function isVersionAtLeast(version, minimum) {
    const parse = v =>
        String(v || '')
            .split('-')[0]
            .split('.')
            .map(part => parseInt(part, 10) || 0);
    const a = parse(version);
    const b = parse(minimum);
    for (let i = 0; i < 3; i++) {
        if ((a[i] || 0) !== (b[i] || 0)) {
            return (a[i] || 0) > (b[i] || 0);
        }
    }
    return true;
}

/**
 * Returns the version of `@iobroker/plugin-docker` that js-controller loads for this adapter
 * (it resolves the plugin from the adapter directory first, as done here).
 *
 * @returns {string} version, or '' if the plugin is not installed
 */
function installedPluginVersion() {
    try {
        const path = require.resolve('@iobroker/plugin-docker/package.json', { paths: [`${__dirname}/..`] });
        return String(require(path).version || '');
    } catch {
        return '';
    }
}

module.exports = {
    dockerServerUrl,
    generateApiKey,
    isVersionAtLeast,
    installedPluginVersion,
    MIN_API_KEY_LENGTH,
    MIN_PLUGIN_VERSION,
    DEFAULT_DOCKER_PORT,
};
