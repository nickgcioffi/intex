// Share the three headline metric definitions between the editor and homepage.
const homeOutcomeLabels = {
    students_supported: 'Students supported with school fees',
    wash_stations_built: 'Water and sanitation stations built',
    local_employees: 'Local employees across SR&C',
};

const outcomeDraftKey = metric => ({ page_url: '/', content_section: 'program_outcome_' + metric });

// Require a dated, sourced whole-number report. A zero is a valid reported total.
function readOutcomeDraft(body) {
    const month = typeof body.month === 'string' ? body.month : '';
    const count = typeof body.count === 'string' ? body.count.trim() : '';
    const source = typeof body.source === 'string' ? body.source.trim() : '';
    const today = new Intl.DateTimeFormat('en-CA', { timeZone: 'Pacific/Guadalcanal' }).format(new Date());
    if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(month) || month < '0001-01' || month > today.slice(0, 7)
        || !/^\d{1,10}$/.test(count) || Number(count) > 2147483647 || !source || source.length > 200) return null;
    return JSON.stringify({ month, count: Number(count), source });
}

module.exports = { homeOutcomeLabels, outcomeDraftKey, readOutcomeDraft };
