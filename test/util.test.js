// @ts-check

const test = require('node:test');
const assert = require('node:assert/strict');

const { jsonResult, errorResult, toToolResult } = require('../src/util.js');

/**
 * Extract the text of the first content block, asserting it is a text block.
 *
 * @param {import('@modelcontextprotocol/sdk/types.js').CallToolResult} result
 * @returns {string}
 */
function firstText(result) {
    const [block] = result.content;
    assert.ok(block, 'expected at least one content block');
    assert.equal(block.type, 'text');
    return block.type === 'text' ? block.text : '';
}

test('jsonResult: serializes the value as a compact text block', () => {
    const result = jsonResult({ a: 1 });
    assert.equal(result.isError, undefined);
    assert.equal(firstText(result), '{"a":1}');
});

test('errorResult: marks the result as an error with the message', () => {
    const result = errorResult(new Error('boom'));
    assert.equal(result.isError, true);
    assert.equal(firstText(result), 'Error: boom');
});

test('errorResult: stringifies non-Error throwables', () => {
    const result = errorResult('plain string');
    assert.equal(result.isError, true);
    assert.equal(firstText(result), 'Error: plain string');
});

test('errorResult: never emits "[object Object]" for a plain object', () => {
    const result = errorResult({ some: 'detail' });
    assert.equal(result.isError, true);
    const text = firstText(result);
    assert.doesNotMatch(text, /\[object Object\]/);
    assert.match(text, /"some": ?"detail"/);
});

test('errorResult: surfaces Elasticsearch ResponseError status and reason', () => {
    const responseError = Object.assign(new Error('search_phase_execution_exception'), {
        statusCode: 400,
        body: { error: { type: 'parsing_exception', reason: 'unknown field [aggz]' } }
    });
    assert.equal(firstText(errorResult(responseError)), 'Error: [400] unknown field [aggz]');
});

test('jsonResult: reports undefined instead of producing an undefined text field', () => {
    const result = jsonResult(undefined);
    assert.equal(firstText(result), '(no content)');
});

test('jsonResult: serializes bigint values instead of throwing', () => {
    const result = jsonResult({ total: 9007199254740993n });
    assert.match(firstText(result), /"total": ?"9007199254740993"/);
});

test('toToolResult: wraps a resolved value', async () => {
    const result = await toToolResult(async () => ({ ok: true }));
    assert.equal(result.isError, undefined);
    assert.equal(firstText(result), '{"ok":true}');
});

test('toToolResult: converts a rejection into an error result', async () => {
    const result = await toToolResult(async () => {
        throw new Error('failed call');
    });
    assert.equal(result.isError, true);
    assert.equal(firstText(result), 'Error: failed call');
});
