export type AdmittedDaemonTaskState = Readonly<{name: string; lastRun: number; runCount: number; errCount: number}>;
export function admitDaemonState(text: string, currentRoster: string[]): Readonly<{
    kind: 'DAEMON_STATE_DOCUMENT_ADMITTED'; format: 'SCHEMA_V1' | 'LEGACY';
    updates: readonly AdmittedDaemonTaskState[];
}>;
