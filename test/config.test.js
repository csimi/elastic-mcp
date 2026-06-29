// @ts-check

const test = require('node:test');
const assert = require('node:assert/strict');

const { readConfig, splitOriginAndPrefix } = require('../src/es-client.js');

test('splitOriginAndPrefix: bare origin has no prefix', () => {
    assert.deepEqual(splitOriginAndPrefix('https://host:9200'), {
        origin: 'https://host:9200',
        pathPrefix: ''
    });
});

test('splitOriginAndPrefix: trailing slash only is not a prefix', () => {
    assert.deepEqual(splitOriginAndPrefix('https://host:9200/'), {
        origin: 'https://host:9200',
        pathPrefix: ''
    });
});

test('splitOriginAndPrefix: sub-path becomes a normalized prefix', () => {
    assert.deepEqual(splitOriginAndPrefix('https://host/elasticsearch/'), {
        origin: 'https://host',
        pathPrefix: '/elasticsearch'
    });
});

test('splitOriginAndPrefix: nested sub-path is preserved', () => {
    assert.deepEqual(splitOriginAndPrefix('http://host:8080/a/b/c'), {
        origin: 'http://host:8080',
        pathPrefix: '/a/b/c'
    });
});

test('readConfig: requires ELASTICSEARCH_URL', () => {
    assert.throws(() => readConfig({}), /ELASTICSEARCH_URL/);
    assert.throws(() => readConfig({ ELASTICSEARCH_URL: '   ' }), /ELASTICSEARCH_URL/);
});

test('readConfig: trims values and maps empty strings to undefined', () => {
    const config = readConfig({
        ELASTICSEARCH_URL: '  http://localhost:9200  ',
        ELASTICSEARCH_API_KEY: '',
        ELASTICSEARCH_USERNAME: '  elastic  ',
        ELASTICSEARCH_PASSWORD: 'secret'
    });
    assert.equal(config.url, 'http://localhost:9200');
    assert.equal(config.apiKey, undefined);
    assert.equal(config.username, 'elastic');
    assert.equal(config.password, 'secret');
});

test('readConfig: TLS verification defaults to on and "false" disables it', () => {
    assert.equal(readConfig({ ELASTICSEARCH_URL: 'http://x' }).rejectUnauthorized, true);
    assert.equal(
        readConfig({ ELASTICSEARCH_URL: 'http://x', ELASTICSEARCH_TLS_VERIFY: 'FALSE' }).rejectUnauthorized,
        false
    );
    assert.equal(
        readConfig({ ELASTICSEARCH_URL: 'http://x', ELASTICSEARCH_TLS_VERIFY: 'true' }).rejectUnauthorized,
        true
    );
});
