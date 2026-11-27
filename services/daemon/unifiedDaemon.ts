import { ownedInterval, ownedTimeout, ownedWork, producerAdmissionOpen, producerScopeBound } from '../../server/desktop/producerScope.js';
/**
 * 🧠 SILHOUETTE AGENCY OS - UNIFIED DAEMON (STATEFUL)
 * ==============================================================================
 * Centralizes all recurring Cognitive and Self-Evolution background processes.
 * Uses a Stateful Task Architecture (persisted to daemon_state.json) to survive
 * restarts, isolated `try/catch` per task, and precise interval-based execution.
 * Utilizes `redlock` (Redis SET NX) to ensure safe, execution-once-per-cluster behavior.
 * ==============================================================================
 */

import fs from 'fs/promises';
import { SerializedStateWriter } from './serializedStateWriter.js';
import { DaemonStateOwner } from './daemonStateOwner.js';
import { admitDaemonState } from './daemonStateAdmission.js';
import path from 'path';
import { redisClient } from '../redisClient';
import { daemonLog } from '../logger';
import { selfHealingTask } from './selfHealingTask';
import { isTaskAllowedByAutonomy, PROACTIVE_TASK_FLAGS, AutonomyFlags } from './autonomyPolicy';

// ─── TYPES ─────────────────────────────────────────────────────────────

export interface DaemonTask {
    name: string;
    intervalMs: number;
    execute: () => Promise<void>;
    enabled?: boolean;
    lastRun?: number;
    runCount?: number;
    errCount?: number;
}

interface DaemonState {
    schemaVersion?: 1;
    roster?: string[];
    tasks: Record<string, { lastRun: number; runCount: number; errCount: number }>;
    updatedAt: number;
}

// ─── CLASS ─────────────────────────────────────────────────────────────

export class UnifiedDaemon {
    private isRunning: boolean = false;
    private checkInterval: NodeJS.Timeout | null = null;
    private readonly TICK_INTERVAL_MS = 10_000; // Check every 10 seconds
    // Lock TTL cap: the Redis lock protects against CONCURRENT execution, not
    // scheduling. A holder that dies (restart/crash) leaves a stale lock; with
    // a TTL near the full task interval (up to 12h) one restart silently
    // deferred every task by a whole interval. Cap the lease so a dead holder
    // blocks for at most LOCK_TTL_CAP_MS. Documented tradeoff: a task that
    // genuinely runs longer than the cap could overlap in a real multi-instance
    // cluster (single-instance deployment today; longest observed run ~1min).
    private readonly LOCK_TTL_CAP_MS = 60 * 60 * 1000; // 1 hour
    private readonly STATE_FILE = path.resolve(process.cwd(), 'data', 'daemon_state.json');

    private readonly stateWriter = new SerializedStateWriter(this.STATE_FILE);
    private readonly stateOwner = new DaemonStateOwner();
    private startTask: Promise<unknown> | null = null;
    private stopTask: Promise<unknown> | null = null;
    private finalFlushTask: Promise<unknown> | null = null;
    private stateLoad: 'NOT_LOADED' | 'LOADING' | 'ADMITTED' | 'MISSING' | 'BLOCKED' = 'NOT_LOADED';
    private tasks: DaemonTask[] = [];

    constructor() {
        this.initializeTasks();
    }

    private initializeTasks() {
        this.tasks = [
            {
                name: 'Heartbeat',
                intervalMs: 15 * 60 * 1000, // 15 mins
                execute: async () => this.runHeartbeatTask()
            },
            {
                name: 'Narrator',
                intervalMs: 30 * 60 * 1000, // 30 mins
                execute: async () => this.runNarratorTask()
            },
            {
                name: 'Evolution_Goals',
                intervalMs: 30 * 60 * 1000, // 30 mins
                execute: async () => this.runEvolutionGoalsTask()
            },
            {
                name: 'Curiosity',
                intervalMs: 3 * 60 * 60 * 1000, // 3 hours
                execute: async () => this.runCuriosityTask()
            },
            {
                name: 'Tool_Evolution',
                intervalMs: 6 * 60 * 60 * 1000, // 6 hours
                execute: async () => this.runToolEvolutionTask()
            },
            {
                name: 'Janitor',
                intervalMs: 12 * 60 * 60 * 1000, // 12 hours
                execute: async () => this.runJanitorTask()
            },
            {
                name: 'SelfDev',
                intervalMs: Number(process.env.SELFDEV_AUTONOMOUS_INTERVAL_MS ?? 6 * 60 * 60 * 1000),
                execute: async () => this.runSelfDevTask()
            },
            {
                name: 'Dreamer',
                intervalMs: 24 * 60 * 60 * 1000, // 24 hours
                execute: async () => this.runDreamerTask()
            },
            {...selfHealingTask}
        ];

        // Init optional fields
        this.tasks.forEach(t => {
            t.enabled = true;
            t.lastRun = 0;
            t.runCount = 0;
            t.errCount = 0;
        });
        this.stateOwner.changed();
    }

    public start() {
        if (this.stopTask || this.finalFlushTask) {
            const rejected = Promise.reject(new Error('DAEMON_STOP_STILL_OWNED'));
            void rejected.catch(() => {}); return rejected;
        }
        // All callers observe the same attempt, including a later rejection.
        // In particular, isRunning during LOADING is not startup completion.
        if (this.startTask) return this.startTask;
        if (!this.stateOwner.accepting) this.stateOwner.reopen();
        const operation = ownedWork(() => this.stateOwner.run(() => this.startOwned()));
        this.startTask = operation;
        void operation.then(() => { if (this.startTask === operation) this.startTask = null; },
            () => { if (this.startTask === operation) this.startTask = null; });
        return operation;
    }

    private async startOwned() {
        if (this.isRunning) return;
        this.isRunning = true;

        console.log('[DAEMON] 🔋 Starting Unified Cognitive Daemon...');
        try { await this.loadState(); }
        catch (error) { this.stopAdmission(); throw error; }

        // [SECURITY] Real readers for autonomy config: proactive tasks (the
        // ones that wake agents, evolve the system or narrate) run ONLY when
        // the operator enabled them in silhouette.config.json. Previously
        // autonomy.enabled=false had zero readers and every task ran anyway.
        // Maintenance tasks (Self_Healing, Janitor) are not autonomy and
        // always run. Fail-closed: if the config cannot be read, proactive
        // tasks stay disabled.
        try {
            const { configLoader } = await import('../../server/config/configLoader');
            const autonomy = configLoader.getConfig().autonomy as AutonomyFlags;
            for (const task of this.tasks) {
                if (!isTaskAllowedByAutonomy(task.name, autonomy)) {
                    task.enabled = false; this.stateOwner.changed();
                    console.log(`[DAEMON] ⛔ Task "${task.name}" disabled by config: autonomy.${PROACTIVE_TASK_FLAGS[task.name]}=false`);
                }
            }
        } catch (cfgErr: any) {
            console.error('[DAEMON] ⛔ Could not read autonomy config; proactive tasks DISABLED (fail-closed):', cfgErr?.message || cfgErr);
            for (const task of this.tasks) {
                if (PROACTIVE_TASK_FLAGS[task.name]) { task.enabled = false; this.stateOwner.changed(); }
            }
        }

        if (!this.stateOwner.accepting || !this.isRunning || !producerAdmissionOpen()) { this.isRunning = false; return; }

        // Start internal tick system
        this.checkInterval = ownedInterval(() => this.tick(), this.TICK_INTERVAL_MS);

        // Run first tick immediately
        ownedWork(() => this.tick());

        // [PA-051] OS Dynamic Reload Hook (For Enterprise Plugins)
        ownedWork(() => import('../../services/systemBus').then(({ systemBus }) => {
            return import('../../types').then(({ SystemProtocol }) => {
                systemBus.subscribe(SystemProtocol.SYSTEM_RESTART_REQUEST, async (event: any) => {
                    if (!this.stateOwner.accepting || !producerAdmissionOpen()) return;
                    console.warn('[DAEMON] 🚨 SYSTEM_RESTART_REQUEST RECEIVED!');
                    console.warn(`[DAEMON] ♻️ Initiating Graceful Shutdown (Requested by: ${event.initiator})...`);
                    ownedWork(() => this.stop());

                    // Allow 1 second for immediate async writes to finish natively (like logs)
                    ownedTimeout(() => {
                        console.warn('[DAEMON] 💀 Exiting process to allow Janus Supervisor reboot...');
                        process.exit(0);
                    }, 1000);
                });
            });
        }).catch(err => console.error('[DAEMON] Failed to bind restart hooks', err)));
    }

    /** Scheduler state, not a claim of thought quality or completed cognition. */
    public getRuntimeStatus() {
        return { running: this.isRunning && this.checkInterval !== null,
            enabledTaskCount: this.tasks.filter(task => task.enabled).length,
            registeredTaskCount: this.tasks.length,
            stateLoad: this.stateLoad, stateOwner: this.stateOwner.status(), persistence: this.stateWriter.status() };
    }

    public stop() {
        if (this.stopTask) return this.stopTask;
        this.stopAdmission();
        const operation = this.flushStoppedState();
        this.stopTask = operation;
        // Clear only this owner, and consume ignored native rejection visibly.
        void operation.then(() => { if (this.stopTask === operation) this.stopTask = null; },
            error => { console.warn('[DAEMON] State stop not settled:', error.message);
                if (this.stopTask === operation) this.stopTask = null; });
        return operation;
    }
    public stopAdmission(): void {
        this.stateOwner.close();
        this.isRunning = false;
        if (this.checkInterval) { clearInterval(this.checkInterval); this.checkInterval = null; }
    }
    public flushStoppedState() {
        if (this.finalFlushTask) return this.finalFlushTask;
        const operation = this.flushStoppedStateOwned();
        this.finalFlushTask = operation;
        void operation.then(() => { if (this.finalFlushTask === operation) this.finalFlushTask = null; },
            () => { if (this.finalFlushTask === operation) this.finalFlushTask = null; });
        return operation;
    }
    private async flushStoppedStateOwned() {
        if (this.isRunning || this.stateOwner.accepting) throw new Error('DAEMON_ADMISSION_OPEN');
        await this.stateOwner.settle();
        const custody = this.stateOwner.custody(() => this.captureState());
        const recovery = await this.stateWriter.recoverAggregate(custody);
        await this.stateWriter.flush();
        return recovery;
    }
    private tick() {
        const operation = this.stateOwner.run(() => this.tickOwned());
        void operation.catch(error => console.warn('[DAEMON] State tick not persisted:', error.message));
        return operation;
    }
    private async tickOwned() {
        const now = Date.now();

        for (const task of this.tasks) {
            if (!this.stateOwner.accepting || !producerAdmissionOpen()) return;
            if (!task.enabled) continue;

            const timeSinceLastRun = now - (task.lastRun || 0);
            if (timeSinceLastRun >= task.intervalMs) {

                // Enforce Redis Lock for Cluster Safety
                const lockKey = `lock:daemon:${task.name.toLowerCase()}`;
                // Lock for almost full interval so other instances don't run it
                let acquired = false;
                try {
                    acquired = await redisClient.acquireLock(
                        lockKey,
                        Math.min(task.intervalMs - 1000, this.LOCK_TTL_CAP_MS)
                    );
                } catch (lockErr: any) {
                    // Lock CHECK failed (redis blip): not a run, not a deferral.
                    // Log visibly and leave the task due for the next tick.
                    console.warn(`[DAEMON: LOCK-ERROR] ⚠️ ${task.name} lock check failed (${lockErr?.message || lockErr}); task stays due.`);
                    continue;
                }

                if (!acquired) {
                    console.log(`[DAEMON: SKIPPED] 🔒 ${task.name} already running in cluster.`);
                    // Do NOT touch lastRun: a held/failed lock is not a run.
                    // The task stays due and retries on the next tick, so a
                    // stale lock from a dead holder only defers execution
                    // until the (capped) lock expires — never a full interval.
                    // Cost is one SET NX per due task per 10s tick: trivial.
                    continue;
                }

                // This task attempt was accepted at the loop admission check
                // BEFORE awaiting Redis. Local stop joins it rather than
                // abandoning its newly acquired lease. Global refusal remains
                // unchanged and is not overridden by local ownership.
                if (!producerAdmissionOpen()) return;
                const t0 = Date.now();
                daemonLog.info({ task: task.name }, '▶ inicio');

                try {
                    await task.execute();
                    task.lastRun = Date.now();
                    task.runCount = (task.runCount || 0) + 1; this.stateOwner.changed();
                    daemonLog.info({ task: task.name, durationMs: Date.now() - t0 }, '✓ completado');
                } catch (error: any) {
                    task.lastRun = Date.now(); // Prevent immediate retry loops
                    task.errCount = (task.errCount || 0) + 1; this.stateOwner.changed();
                    console.error(`[DAEMON: FAULT] ❌ ${task.name} failed (Attempt #${task.errCount}):`, error.message);
                }

                await this.saveState();
            }
        }
    }

    // ─── STATE PERSISTENCE ────────────────────────────────────────────────

    private async loadState() {
        this.stateLoad = 'LOADING';
        try {
            await fs.mkdir(path.dirname(this.STATE_FILE), { recursive: true });
            let data: string;
            try { data = await fs.readFile(this.STATE_FILE, 'utf-8'); }
            catch (error: any) {
                if (error.code !== 'ENOENT') throw error;
                // A dangling leaf symlink is not an absent state document.
                try { await fs.lstat(this.STATE_FILE); }
                catch (observed: any) {
                    if (observed.code !== 'ENOENT') throw observed;
                    this.stateLoad = 'MISSING';
                    return;
                }
                throw new Error('DAEMON_STATE_UNREADABLE_EXISTING_ENTRY');
            }
            const admitted = admitDaemonState(data, this.tasks.map(task => task.name));
            daemonLog.info({ taskCount: admitted.updates.length }, 'Admitted daemon state for load');
            // Admission validates every persisted entry before any live field
            // changes. No await or external callback during the application.
            for (const update of admitted.updates) {
                const task = this.tasks.find(task => task.name === update.name)!;
                task.lastRun = update.lastRun;
                task.runCount = update.runCount;
                task.errCount = update.errCount;
            }
            if (admitted.updates.length) this.stateOwner.changed();
            this.stateLoad = 'ADMITTED';
        } catch (error) {
            this.stateLoad = 'BLOCKED';
            // Keep original bytes/path and existing in-memory metadata. No
            // quarantine rename, automatic repair or fallback empty snapshot.
            console.error('[DAEMON] State load blocked; original retained.');
            throw error;
        }
    }

    private captureState(): string {
        if (this.stateLoad !== 'ADMITTED' && this.stateLoad !== 'MISSING')
            throw new Error('DAEMON_STATE_LOAD_NOT_ADMITTED');
        // Full authoritative current roster and fields, not caller-supplied
        // coverage or sequence arithmetic. The roster is privately owned.
        const roster = this.tasks.map(task => task.name);
        if (new Set(roster).size !== roster.length) throw new Error('DAEMON_STATE_ROSTER_DUPLICATE');
        const state: DaemonState = {schemaVersion: 1, roster, tasks: {}, updatedAt: Date.now()};
        for (const task of this.tasks) {
            if (![task.lastRun ?? 0, task.runCount ?? 0, task.errCount ?? 0]
                .every(value => Number.isSafeInteger(value) && value >= 0))
                throw new Error('DAEMON_STATE_COUNTER_INVALID');
            state.tasks[task.name] = {lastRun: task.lastRun || 0,
                runCount: task.runCount || 0, errCount: task.errCount || 0};
        }
        return JSON.stringify(state, null, 2);
    }
    private async saveState() {
        try { return await this.stateWriter.write(this.captureState()); }
        catch (error: any) {
            if (producerScopeBound()) throw new Error('DAEMON_STATE_PERSISTENCE_FAILED');
            console.warn(`[DAEMON] Failed to save state: ${error.message}`);
        }
    }

    // ─── TASK IMPLEMENTATIONS ─────────────────────────────────────────────

    private async runHeartbeatTask() {
        const { continuum } = await import('../continuumMemory');
        const { orchestrator } = await import('../orchestrator');
        const actors = orchestrator.getActiveActors();

        let pendingGoals: string[] = [];
        try {
            const goals = await continuum.retrieve('PROACTIVE_GOAL', 'proactive_goal');
            pendingGoals = goals
                .filter((g: any) => g.content && g.content.includes('PROACTIVE_GOAL:'))
                .map((g: any) => g.content.replace('PROACTIVE_GOAL: ', '').trim())
                .slice(0, 4);
        } catch (_) { }

        let awokenCount = 0;
        const MAX_PER_CYCLE = 2;

        for (const actor of actors) {
            if (awokenCount >= MAX_PER_CYCLE) break;
            if (actor.status === 'IDLE') {
                const mission = pendingGoals.length > 0
                    ? `[CONSCIOUSNESS-DRIVEN MISSION] ${pendingGoals.shift()}`
                    : "PROACTIVE SYSTEM EVALUATION: Review recent memories, system errors, and consciousness epiphanies. If you see a knowledge gap, pending task, or optimization opportunity, take action. Otherwise, conclude stable.";

                console.log(`[DAEMON: HEARTBEAT] 💓 Dispatching to ${actor.name}: "${mission.substring(0, 80)}..."`);
                awokenCount++;

                actor.executeTask(mission).catch(async (e: any) => {
                    console.error(`[DAEMON: HEARTBEAT] ❌ Agent ${actor.name} failed: ${e.message}`);
                    continuum.store(
                        `SYSTEM ERROR: Agent ${actor.name} failed during heartbeat: ${e.message}`,
                        undefined,
                        ['CRITICAL', 'system_error', 'heartbeat_failure'],
                        true
                    ).catch(() => { });
                });
            }
        }

        if (awokenCount > 0) {
            console.log(`[DAEMON: HEARTBEAT] 💓 Awakened ${awokenCount}/${actors.length} agents.`);
        }
    }

    private async runNarratorTask() {
        const { thoughtNarrator } = await import('../cognitive/thoughtNarrator');
        const thought = await thoughtNarrator.generateNarrative();
        try {
            const { consciousness } = await import('../consciousnessEngine');
            const thoughts = thought ? [thought] : [];
            const metrics = await consciousness.tick(thoughts, thoughts.length > 0 ? 70 : 20);
            daemonLog.info({ phi: metrics.phiScore, emergence: metrics.emergenceIndex }, 'Consciousness tick completed.');
        } catch (e: any) {
            console.warn(`[CONSCIOUSNESS] Tick failed: ${e.message}`);
        }
    }

    private async runEvolutionGoalsTask() {
        const { evolutionScheduler } = await import('../evolution/evolutionScheduler');
        try {
            const { introspection } = await import('../introspectionEngine');
            await introspection.runCognitiveCycle();
            console.log('[COGNITIVE: INTROSPECTION] 🧠 OODA cycle completed.');
        } catch (e: any) {
            console.warn(`[COGNITIVE: INTROSPECTION] OODA cycle failed: ${e.message}`);
        }

        // @ts-ignore
        if (typeof evolutionScheduler['executeActiveGoals'] === 'function') {
            await (evolutionScheduler as any)['executeActiveGoals']();
        }
    }

    private async runCuriosityTask() {
        const { graph } = await import('../graphService');
        console.log('[COGNITIVE: CURIOSITY] 🔍 Seeking knowledge gaps from graph...');
        const { curiosity } = await import('../curiosityService');
        const { advancedDiscovery } = await import('../cognitive/advancedDiscovery');

        // 1. Classical Open Triangles
        const gaps = await graph.findOpenTriangles(3);
        if (gaps && gaps.length > 0) {
            for (const gap of gaps) {
                const nodeA = gap.nodeA?.name || gap.nodeA?.id || 'Unknown';
                const nodeB = gap.nodeB?.name || gap.nodeB?.id || 'Unknown';
                const bridge = gap.bridge?.name || gap.bridge?.id || 'Unknown';
                await curiosity.addGap(
                    `${nodeA} ↔ ${nodeB} via ${bridge}`,
                    `"${nodeA}" and "${nodeB}" are both connected to "${bridge}" but not to each other. What is the relationship between them?`,
                    0.7
                );
            }
            console.log(`[COGNITIVE: CURIOSITY] 📝 Fed ${gaps.length} graph triangles as knowledge gaps.`);
        }

        // 2. Advanced Bridges (Small-World Theory)
        const bridges = await advancedDiscovery.discoverBridges(3);
        if (bridges && bridges.length > 0) {
            for (const b of bridges) {
                const nodeName = b.name;
                await curiosity.addGap(
                    `Bridge Concept: ${nodeName}`,
                    `The concept "${nodeName}" acts as a major bridge between different knowledge domains (Clustering: ${b.clustering.toFixed(2)}). What is its foundational nature?`,
                    0.8
                );

                // Tag natively in Neo4j so UI can render it immediately without math
                try {
                    await graph.runQuery(
                        `MATCH (n {id: $nodeId}) SET n.isBridge = true RETURN n`,
                        { nodeId: b.nodeId }
                    );
                } catch (e) {
                    console.warn(`[COGNITIVE: DAEMON] Failed to tag bridge node ${b.nodeId} in DB:`, e);
                }
            }
            console.log(`[COGNITIVE: CURIOSITY] 🌉 Fed ${bridges.length} Small-World Bridges as knowledge gaps.`);
        }

        // 3. Small-World Topology Analysis (Watts-Strogatz σ)
        try {
            const report = await advancedDiscovery.getNetworkTopologyReport();
            const symbol = report.isSmallWorld ? '🌐' : '⚠️';
            console.log(`[COGNITIVE: CURIOSITY] ${symbol} σ=${report.sigma.toFixed(3)} (${report.isSmallWorld ? 'Small-World ✓' : 'Not yet Small-World'}) | C̄=${report.avgClustering.toFixed(3)} L=${report.avgPathLength.toFixed(2)} | N=${report.totalNodes} E=${report.totalEdges}`);

            // If σ < 1, the graph needs more cross-domain connections 
            if (report.sigma > 0 && report.sigma < 1.0 && report.totalNodes > 10) {
                await curiosity.addGap(
                    'Network Topology Optimization',
                    `The knowledge graph has σ=${report.sigma.toFixed(2)} (below 1.0), meaning it lacks the small-world property. We need more cross-domain bridges to improve information flow. What concepts from different domains could be connected?`,
                    0.9
                );
            }
        } catch (e: any) {
            console.warn(`[COGNITIVE: CURIOSITY] σ analysis failed: ${e.message}`);
        }

        await curiosity.triggerResearch();
    }

    private async runToolEvolutionTask() {
        const { evolutionScheduler } = await import('../evolution/evolutionScheduler');
        // @ts-ignore 
        if (typeof evolutionScheduler['runToolEvolutionCycle'] === 'function') {
            await (evolutionScheduler as any)['runToolEvolutionCycle']();
        }

        try {
            const { learningLoop } = await import('../learningLoop');
            const insights = await learningLoop.analyzeFailures(24 * 60 * 60 * 1000);
            for (const insight of insights) {
                if (insight.autoApplicable && insight.confidence > 0.75) {
                    const outcome = await learningLoop.routeInsight(insight);
                    console.log(`[COGNITIVE: LEARNING] ${outcome.stage}: ${insight.pattern} (applied=${outcome.applied})`);
                }
            }
        } catch (e: any) {
            console.warn(`[COGNITIVE: LEARNING] Analysis failed: ${e.message}`);
        }
    }

    private async runJanitorTask() {
        // Janitor Truth Evaluation Engine v2 (services/janitor/janitorService.ts).
        // Eternal-memory safe: the engine has no delete path. DRY-RUN by default
        // (JANITOR_DRY_RUN=true): it records verified proposals to the ledger
        // and modifies nothing until explicitly enabled.
        console.log('[COGNITIVE: JANITOR] 🧹 Running truth evaluation cycle...');
        try {
            const { getJanitorService } = await import('../janitor/janitorService');
            const janitor = await getJanitorService();
            const report = await janitor.runCycle();
            console.log(`[COGNITIVE: JANITOR] ✅ Cycle done (dryRun=${report.dryRun}): ${report.candidates} candidates, ${report.clusters} clusters, ${report.applied} applied, ${report.proposed} proposed, ${report.abstained} abstained, ${report.errors} errors${report.abortedByCircuitBreaker ? ' [CIRCUIT BREAKER]' : ''} in ${report.durationMs}ms.`);
        } catch (e: any) {
            console.warn(`[COGNITIVE: JANITOR] Cycle aborted safely (memory untouched): ${e.message}`);
        }

        // [LEDGER-INTEGRITY] Same-process stale ledger sweep, RUNNING rows
        // only: a legit plan executes its steps sequentially in-process, so
        // its future steps sit 'pending' as valid waits - reaping those
        // would falsify live work. A 'running' row older than the step
        // bound (SILHOUETTE_STEP_TIMEOUT_MS + margin) is genuinely
        // abandoned: withStepTimeout settles every live step within the
        // bound. Dead-executor 'pending' rows are the boot sweep's job.
        // Never deletes; the mission can be re-run.
        try {
            const { reapStaleTasks } = await import('../execution/taskLedger');
            const stepTimeoutMs = Number(process.env.SILHOUETTE_STEP_TIMEOUT_MS ?? 30 * 60 * 1000);
            const staleMs = Number(process.env.TASK_LEDGER_STALE_MS ?? stepTimeoutMs + 15 * 60 * 1000);
            reapStaleTasks(Date.now() - staleMs, `stale: running step older than step-timeout bound (${Math.round(staleMs / 60000)}min), executor abandoned it`, ['running']);
        } catch (e: any) {
            console.warn(`[COGNITIVE: JANITOR] stale task sweep failed (non-blocking): ${e?.message}`);
        }
    }

    // [AUTONOMOUS-SCHEDULER] Self-improvement cycles. The scheduler owns
    // every gate (master switch SELFDEV_AUTONOMOUS, memory-first quota
    // deferral, daily cap, one active cycle, human PR gate); this task is
    // only the timer. It never throws into the daemon loop.
    private async runSelfDevTask() {
        try {
            const { runSelfDevSchedulerOnce } = await import('../selfdev/scheduler');
            const decision = await runSelfDevSchedulerOnce();
            if (decision.ran || !decision.reason.startsWith('disabled')) {
                console.log(`[COGNITIVE: SELFDEV] ${decision.reason}`);
            }
        } catch (e: any) {
            console.warn(`[COGNITIVE: SELFDEV] scheduler error (contained): ${e?.message}`);
        }
    }

    private async runDreamerTask() {
        const { graph } = await import('../graphService');
        const { continuum } = await import('../continuumMemory');
        console.log('[COGNITIVE: DREAMER] 🌙 Starting deep memory consolidation...');

        // 1. Sync recent concepts to vector store
        const conceptsToSync = await graph.runQuery(`
            MATCH (c:Concept)
            RETURN c.id as id, c.name as name, c.description as description
            ORDER BY c.lastUpdated DESC
            LIMIT 10
        `);

        if (conceptsToSync && conceptsToSync.length > 0) {
            for (const record of conceptsToSync) {
                await graph.syncConceptToVectorStore({
                    id: record.id,
                    name: record.name,
                    description: record.description
                });
            }
        }

        // 2. Decay old relationship weights (simulate memory fading)
        try {
            await graph.runQuery(`
                MATCH ()-[r]->()
                WHERE r.weight IS NOT NULL AND r.weight > 0.05
                  AND r.lastUpdated IS NOT NULL
                  AND r.lastUpdated < timestamp() - 7 * 24 * 60 * 60 * 1000
                SET r.weight = r.weight * 0.95
                RETURN count(r) as decayed
            `);
            console.log('[COGNITIVE: DREAMER] 📉 Decayed old relationship weights by 5%.');
        } catch (e: any) {
            console.warn(`[COGNITIVE: DREAMER] Weight decay failed: ${e.message}`);
        }

        // 3. Archive low-importance Working memories to Deep storage
        try {
            const workingMemories = await continuum.retrieve('', 'working');
            const oldMemories = workingMemories.filter((m: any) => {
                const age = Date.now() - (m.timestamp || 0);
                return age > 48 * 60 * 60 * 1000; // Older than 48 hours
            });

            if (oldMemories.length > 0) {
                const { MemoryTier } = await import('../../types');
                for (const mem of oldMemories.slice(0, 20)) {
                    await continuum.store(
                        mem.content,
                        MemoryTier.DEEP,
                        mem.tags || ['consolidated'],
                        false
                    );
                }
                console.log(`[COGNITIVE: DREAMER] 💾 Consolidated ${Math.min(oldMemories.length, 20)} working memories to deep storage.`);
            }
        } catch (e: any) {
            console.warn(`[COGNITIVE: DREAMER] Memory consolidation failed: ${e.message}`);
        }

        // 4. Clean stale bridge tags (nodes no longer meeting criteria)
        try {
            await graph.runQuery(`
                MATCH (n {isBridge: true})
                OPTIONAL MATCH (n)-[r]-()
                WITH n, count(r) as degree
                WHERE degree <= 3
                SET n.isBridge = null
                RETURN count(n) as cleaned
            `);
            console.log('[COGNITIVE: DREAMER] 🧹 Cleaned stale bridge tags.');
        } catch (e: any) {
            console.warn(`[COGNITIVE: DREAMER] Bridge cleanup failed: ${e.message}`);
        }

        console.log('[COGNITIVE: DREAMER] 🌙 Deep consolidation complete.');
    }
}

export const unifiedDaemon = new UnifiedDaemon();
