// Run inquiry triage against labeled examples and report how the suggestions compare.
const path = require('node:path');
const assert = require('node:assert/strict');
const examples = require('../test/fixtures/inquiry-evaluation.json');
const sanitizedReference = require('../test/fixtures/inquiry-evaluation-sanitized.json');
const { assess, config, fields: triageFields, privateInput } = require('../lib/inquiry-ai');

const fields = ['type', 'pillar', 'value', 'spam', 'owner_category'];

// Check that the evaluation rows agree with their expected data shape and labels.
function checkedCases() {
    assert.deepEqual(Object.keys(sanitizedReference).sort(), examples.map(([id]) => id).sort(),
        'Sanitized labels must cover exactly the original fixture cases.');
    const labelsByPayload = new Map();
    const cases = examples.map(([id, message, ...original]) => {
        const { input, expected, value_basis } = sanitizedReference[id];
        assert.deepEqual(input, privateInput({ message }), `Sanitized payload changed for ${id}. Review its label before running.`);
        assert.ok(value_basis?.trim(), `Missing sanitized value rationale for ${id}.`);
        assert.deepEqual(Object.keys(expected).sort(), [...fields].sort(), `Unexpected fields for ${id}.`);
        for (const field of fields) {
            const value = expected[field];
            assert.ok(field === 'spam' ? typeof value === 'boolean' : Object.hasOwn(triageFields[field].choices, value),
                `Invalid sanitized label for ${id}.${field}.`);
        }
        const key = JSON.stringify(input);
        if (labelsByPayload.has(key)) {
            assert.deepEqual(expected, labelsByPayload.get(key), `Conflicting labels for identical sanitized input at ${id}.`);
        }
        labelsByPayload.set(key, expected);
        const fullMessageExpected = Object.fromEntries(fields.map((field, index) => [field, original[index]]));
        return { id, message, input, fullMessageExpected, sanitizedExpected: expected };
    });
    return { cases, distinctPayloads: labelsByPayload.size };
}

// Evaluate the checked examples using the configured model and summarize the results.
async function main() {
    const { cases, distinctPayloads } = checkedCases();
    if (process.argv.includes('--check-fixture')) {
        console.log(`Verified ${cases.length} labeled cases with ${distinctPayloads} distinct sanitized payloads.`);
        return;
    }
    require('dotenv').config({ path: [path.join(__dirname, '../.env'), path.join(__dirname, '../local.env')] });
    const settings = config(process.env);
    if (!settings.key || !settings.valid) throw new Error('Set a valid OpenAI key, model, and reasoning level.');
    const details = [];
    // The labeled fixture contains fictional text and no contacts.
    for (let start = 0; start < cases.length; start += 3) {
        const results = await Promise.all(cases.slice(start, start + 3)
            .map(async ({ id, message, input, fullMessageExpected, sanitizedExpected }) => {
                const result = await assess({ message }, settings);
                const predicted = Object.fromEntries(fields.map(field => [field, result.output?.[field] ?? null]));
                return {
                    id, input, predicted, full_message_expected: fullMessageExpected, sanitized_expected: sanitizedExpected,
                    mismatches: fields.filter(field => predicted[field] !== fullMessageExpected[field]),
                    sanitized_mismatches: fields.filter(field => predicted[field] !== sanitizedExpected[field]),
                    error: result.error, ...result.metadata,
                };
            }));
        details.push(...results);
    }
    const score = mismatchField => ({
        exact_matches: details.filter(row => row[mismatchField].length === 0).length,
        correct: Object.fromEntries(fields.map(field =>
            [field, details.filter(row => !row[mismatchField].includes(field)).length])),
    });
    const sum = field => details.reduce((total, row) => total + (row[field] || 0), 0);
    const count = details.length;
    const errors = details.filter(row => row.error).length;
    console.log(JSON.stringify({
        model: settings.model, reasoning_effort: settings.effort, count, errors,
        ...score('mismatches'),
        sanitized_reference: score('sanitized_mismatches'),
        input_tokens: sum('input_tokens'), output_tokens: sum('output_tokens'), estimated_cost_usd: sum('cost_usd'),
        mean_latency_ms: Math.round(sum('latency_ms') / count),
        median_latency_ms: details.map(row => row.latency_ms).sort((a, b) => a - b)[Math.floor(count / 2)],
        details,
    }, null, 2));
    if (errors) process.exitCode = 1;
}

if (require.main === module) {
    main().catch(error => { console.error(error.message); process.exitCode = 1; });
}

module.exports = { checkedCases };
