import type { DaemonStateCustody } from './daemonStateOwner.js';
export type DurableDaemonSnapshot = {kind: 'DAEMON_STATE_SNAPSHOT_DURABLE';
    sequence: number; bytes: number; sha256: string; fileSynced: true; directorySynced: true};
export type DaemonRecoveryReceipt = {kind: 'DAEMON_AGGREGATE_RECOVERY_SETTLEMENT';
    recoverySequence: number; coveredThroughSequence: number; failureWatermark: number;
    aggregateKind: string; ownerEpoch: number; ownerRevision: number; bytes: number;
    sha256: string; fileSynced: true; directorySynced: true; readbackVerified: true;
    historyErased: false; descendantWorkExhausted: false};
export class SerializedStateWriter {
    constructor(destination: string);
    write(payload: string): Promise<DurableDaemonSnapshot>;
    recoverAggregate(custody: DaemonStateCustody): Promise<DaemonRecoveryReceipt>;
    status(): {accepted: number; latestDurableSequence: number; firstFailedSequence: number | null;
        lastFailedSequence: number | null; failureCount: number; persistenceDebt: boolean;
        settlement: DaemonRecoveryReceipt | null};
    flush(): Promise<{kind: 'DAEMON_STATE_PREFIX_DURABLE'; upToSequence: number;
        admissionStillOpen: true; persistenceDebt: false; recovery: DaemonRecoveryReceipt | null}>;
}
