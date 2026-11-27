export type DaemonStateCustody = {payload: string; epoch: number; revision: number;
    validate(): void; kind: 'DAEMON_TASK_ROSTER_COMPLETE_STATE_V1'; descendantWorkExhausted: false};
export class DaemonStateOwner {
    accepting: boolean;
    run<T>(task: () => T | Promise<T>): Promise<T | {started: false; reason: 'DAEMON_STATE_ADMISSION_CLOSED'}>;
    changed(): void; close(): void; reopen(): void;
    settle(): Promise<{kind: 'DAEMON_STATE_CALLBACKS_JOINED'; epoch: number;
        revision: number; descendantWorkExhausted: false}>;
    custody(capture: () => string): DaemonStateCustody;
    status(): {accepting: boolean; activeStateCallbacks: number; epoch: number;
        revision: number; descendantWorkExhausted: false};
}
