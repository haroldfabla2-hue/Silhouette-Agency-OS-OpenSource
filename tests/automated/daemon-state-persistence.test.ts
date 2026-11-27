/**
 * Production state helper contracts with real filesystem writes, NOT daemon
 * startup/caller integration. Authored source only, not a test-result claim.
 * No Redis/module mocks or mutation of UnifiedDaemon private fields.
 * Actual daemon load/start/stop preservation remains a separate runtime gate.
 */
import { afterEach, describe, expect, it } from 'vitest';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { SerializedStateWriter } from '../../services/daemon/serializedStateWriter.js';
import { admitDaemonState } from '../../services/daemon/daemonStateAdmission.js';

const directories: string[] = [];
afterEach(async () => {
    // Removes only directories created by this test, not original/user state.
    for (const directory of directories.splice(0))
        await fs.rm(directory, { recursive: true, force: true });
});
async function fixture() {
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'daemon-state-contract-'));
    directories.push(directory);
    const destination = path.join(directory, 'daemon_state.json');
    return {directory, destination, writer: new SerializedStateWriter(destination)};
}
const originalState = () => ({tasks: {ProbeTask: {lastRun: 1729000000000, runCount: 41, errCount: 3}}, updatedAt: 0});

describe('daemon state production helpers (real fs, not daemon integration)', () => {
    it('durable write and complete legacy admission round-trip all metadata', async () => {
        const {writer, destination} = await fixture();
        const state = originalState();
        const receipt = await writer.write(JSON.stringify(state));
        const admitted = admitDaemonState(await fs.readFile(destination, 'utf8'), ['ProbeTask']);
        expect(receipt.fileSynced).toBe(true);
        expect(receipt.directorySynced).toBe(true);
        expect(admitted.updates).toEqual([{name: 'ProbeTask', ...state.tasks.ProbeTask}]);
    });
    it('successful write leaves parseable final state and no own temp residue', async () => {
        const {writer, destination, directory} = await fixture();
        await writer.write(JSON.stringify(originalState()));
        expect(JSON.parse(await fs.readFile(destination, 'utf8')).tasks.ProbeTask.runCount).toBe(41);
        expect(await fs.readdir(directory)).toEqual(['daemon_state.json']);
    });
    it('truncated original rejects admission and stays byte-identical at original path', async () => {
        const {destination, directory} = await fixture();
        const original = '{"tasks":{"ProbeTask":{"lastRun":1729';
        await fs.writeFile(destination, original, {flag: 'wx', mode: 0o600});
        const bytes = await fs.readFile(destination);
        expect(() => admitDaemonState(bytes.toString('utf8'), ['ProbeTask'])).toThrow();
        expect(await fs.readFile(destination)).toEqual(bytes);
        expect(await fs.readdir(directory)).toEqual(['daemon_state.json']);
        // No call to writer after refusal. This proves parser/file preservation
        // only, not the daemon capture fence or its actual caller propagation.
    });
    it('internally consistent subset refuses admission without filling missing state from RAM', async () => {
        const {destination} = await fixture();
        const state = {...originalState(), schemaVersion: 1, roster: ['ProbeTask']};
        await fs.writeFile(destination, JSON.stringify(state), {flag: 'wx', mode: 0o600});
        const original = await fs.readFile(destination);
        expect(() => admitDaemonState(original.toString('utf8'), ['ProbeTask', 'AnotherTask']))
            .toThrow('DAEMON_STATE_CURRENT_ROSTER_INCOMPLETE');
        expect(await fs.readFile(destination)).toEqual(original);
    });
});
