// Write an attributed event in its caller's transaction. Pass only approved metadata.
function writeAuditEvent(trx, actorUsername, { action, table, recordKey, field, previous = null, current = null }) {
    return trx('audit_history').insert({
        staff_username: actorUsername,
        action,
        affected_table: table,
        affected_record_key: String(recordKey),
        affected_field: field,
        previous_value: previous === null ? null : JSON.stringify(previous),
        new_value: current === null ? null : JSON.stringify(current),
        timestamp: trx.fn.now(),
    });
}

module.exports = { writeAuditEvent };
