// Wrap the email provider's send and delivery status requests for other modules.
const endpoint = 'https://api.resend.com/emails';

// Send the message and tell the caller whether a failed request can be retried.
async function sendEmail(fetcher, apiKey, { email, subject, text, idempotencyKey }) {
    const headers = { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' };
    if (idempotencyKey) headers['Idempotency-Key'] = idempotencyKey;
    try {
        const response = await fetcher(endpoint, {
            method: 'POST', headers, redirect: 'error', signal: AbortSignal.timeout(5000),
            body: JSON.stringify({ from: 'INTEX <admin@solomonrc.org>', to: [email], subject, text }),
        });
        if (!response.ok) {
            const status = response.status;
            return { error: `resend_http_${status}`, retryable: [408, 409, 429].includes(status) || status >= 500,
                uncertain: [408, 409].includes(status) || status >= 500 };
        }
        const receipt = await response.json();
        if (typeof receipt?.id === 'string' && /^[\w-]{1,100}$/.test(receipt.id)) return { id: receipt.id };
    } catch {
        // The provider may have accepted the request before the connection failed.
    }
    return { error: 'resend_unconfirmed', retryable: true, uncertain: true };
}

// Read the provider's latest event for an accepted email.
async function deliveryEvent(fetcher, apiKey, id) {
    try {
        const response = await fetcher(`${endpoint}/${encodeURIComponent(id)}`, {
            headers: { Authorization: `Bearer ${apiKey}` }, redirect: 'error', signal: AbortSignal.timeout(5000),
        });
        if (response.ok) {
            const { last_event: event } = await response.json();
            if (['queued', 'sent', 'delivery_delayed', 'delivered', 'bounced', 'complained', 'failed',
                'suppressed', 'canceled', 'opened', 'clicked'].includes(event)) return event;
        }
    } catch {
        // Keep the previously known delivery status.
    }
    return null;
}

module.exports = { sendEmail, deliveryEvent };
