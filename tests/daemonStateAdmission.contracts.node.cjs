// Authored, NOT RUN. Production pure parser directly, not a daemon integration test.
const test = require('node:test');
const assert = require('node:assert/strict');
const load = () => import('../services/daemon/daemonStateAdmission.js');
const counters = n => ({lastRun: n, runCount: n, errCount: n});
const document = tasks => JSON.stringify({tasks, updatedAt: 0});
test('complete legacy metadata is admitted without format-only migration', async () => {
    const {admitDaemonState} = await load();
    const result = admitDaemonState(document({First: counters(7), NewTask: counters(0)}), ['First', 'NewTask']);
    assert.equal(result.format, 'LEGACY');
    assert.deepEqual(result.updates, [{name: 'First', ...counters(7)}, {name: 'NewTask', ...counters(0)}]);
    assert.ok(Object.isFrozen(result) && Object.isFrozen(result.updates) && Object.isFrozen(result.updates[0]));
});
test('legacy and internally consistent versioned subsets including empty refuse RAM fill', async () => {
    const {admitDaemonState} = await load();
    for (const tasks of [{First: counters(7)}, {}]) {
        assert.throws(() => admitDaemonState(document(tasks), ['First', 'NewTask']), /CURRENT_ROSTER_INCOMPLETE/);
        assert.throws(() => admitDaemonState(JSON.stringify({tasks, updatedAt: 0, schemaVersion: 1,
            roster: Object.keys(tasks)}), ['First', 'NewTask']), /CURRENT_ROSTER_INCOMPLETE/);
    }
});
test('invalid late entry refuses the whole admission without mutating caller roster', async () => {
    const {admitDaemonState} = await load();
    const roster = ['First', 'Last'];
    assert.throws(() => admitDaemonState(document({First: counters(7), Last: {...counters(0), errCount: -1}}), roster), /DAEMON_STATE_TASK_METADATA_INVALID/);
    assert.deepEqual(roster, ['First', 'Last']);
});
test('unknown persisted task and unknown metadata refuse silent data loss', async () => {
    const {admitDaemonState} = await load();
    assert.throws(() => admitDaemonState(document({Retired: counters(1)}), ['First']), /UNKNOWN_PERSISTED_TASK/);
    assert.throws(() => admitDaemonState(document({First: {...counters(1), future: 1}}), ['First']), /METADATA_INVALID/);
});
test('versioned roster must match persisted names and reject duplicate membership', async () => {
    const {admitDaemonState} = await load();
    const base = {tasks: {First: counters(0)}, updatedAt: 0, schemaVersion: 1};
    assert.equal(admitDaemonState(JSON.stringify({...base, roster: ['First']}), ['First']).format, 'SCHEMA_V1');
    for (const roster of [[], ['Other'], ['First', 'First']])
        assert.throws(() => admitDaemonState(JSON.stringify({...base, roster}), ['First']), /VERSION_OR_ROSTER_INVALID/);
});
test('malformed documents and non-integer counters are rejected, not coerced', async () => {
    const {admitDaemonState} = await load();
    for (const text of ['', 'null', '[]', '{', JSON.stringify({tasks: [], updatedAt: 0})])
        assert.throws(() => admitDaemonState(text, ['First']));
    for (const value of [-1, 0.1, '2', null, Number.MAX_SAFE_INTEGER + 1])
        assert.throws(() => admitDaemonState(document({First: {...counters(0), runCount: value}}), ['First']), /METADATA_INVALID/);
});
