// Pure admission of persisted scheduling metadata. No product imports or effects.
const record = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const counter = value => Number.isSafeInteger(value) && value >= 0;
export function admitDaemonState(text, currentRoster) {
    const fail = code => { throw Error(code); };
    const state = JSON.parse(text);
    if (!record(state) || !record(state.tasks) || !counter(state.updatedAt))
        fail('DAEMON_STATE_DOCUMENT_INVALID');
    const fields = ['tasks', 'updatedAt', 'schemaVersion', 'roster'];
    if (Object.keys(state).some(key => !fields.includes(key)))
        fail('DAEMON_STATE_DOCUMENT_FIELDS_UNSUPPORTED');
    if (!Array.isArray(currentRoster) || currentRoster.some(name => typeof name !== 'string' || !name)
        || new Set(currentRoster).size !== currentRoster.length)
        fail('DAEMON_STATE_CURRENT_ROSTER_INVALID');
    const names = Object.keys(state.tasks);
    if (names.some(name => !currentRoster.includes(name)))
        fail('DAEMON_STATE_UNKNOWN_PERSISTED_TASK');
    const versioned = Object.hasOwn(state, 'schemaVersion') || Object.hasOwn(state, 'roster');
    if (versioned && (state.schemaVersion !== 1 || !Array.isArray(state.roster)
        || state.roster.some(name => typeof name !== 'string' || !name)
        || new Set(state.roster).size !== state.roster.length
        || state.roster.length !== names.length
        || state.roster.some(name => !Object.hasOwn(state.tasks, name))))
        fail('DAEMON_STATE_VERSION_OR_ROSTER_INVALID');
    // A legacy subset is indistinguishable from omitted historical state.
    // Never fill an absent durable entry from RAM or constructor defaults.
    // Complete legacy documents do not need migration just for lacking version.
    if (names.length !== currentRoster.length
        || currentRoster.some(name => !Object.hasOwn(state.tasks, name)))
        fail('DAEMON_STATE_CURRENT_ROSTER_INCOMPLETE');
    const updates = names.map(name => {
        const value = state.tasks[name];
        if (!record(value) || Object.keys(value).length !== 3
            || !['lastRun', 'runCount', 'errCount'].every(key => Object.hasOwn(value, key) && counter(value[key])))
            fail('DAEMON_STATE_TASK_METADATA_INVALID');
        return Object.freeze({name, lastRun: value.lastRun, runCount: value.runCount, errCount: value.errCount});
    });
    return Object.freeze({kind: 'DAEMON_STATE_DOCUMENT_ADMITTED',
        format: versioned ? 'SCHEMA_V1' : 'LEGACY', updates: Object.freeze(updates)});
}
