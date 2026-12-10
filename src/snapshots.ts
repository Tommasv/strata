import { randomUUID } from 'node:crypto'
import { AccessError, assertTypedConfirmation, assertWritable, ConfirmationRequired } from './access.js'
import type {
    AnonymizeColumnRule,
    Engine,
    Session,
    StateSummary,
    StateTask,
    TableComparison,
} from './drivers/engine.js'
import { newSnapshotId, SnapshotError } from './drivers/mariadb/snapshots.js'
import type { AnonymizeReport } from './drivers/anonymize.js'
import type { RowDiff } from './drivers/types.js'
import type { Operation, Store } from './store.js'

export type ProgressState = {
    step: string
    table: string | null
    done: number
    total: number
}

export type OperationView = Operation & {
    progress: ProgressState | null
}

export type { Session }

export type SnapshotOverview = {
    snapshots: Array<StateSummary & {
        suggestCleanup: boolean
    }>
    branch: string | null
    databaseSizeBytes: number
    instantRestoreBytes: number
    totalSizeBytes: number
    operations: OperationView[]
}

export type BranchSwitch = {
    branch: string
    previous: string | null
    action: 'unchanged' | 'recorded' | 'saved' | 'restored'
    operationId: string | null
}

type Running = {
    progress: ProgressState
    cancelled: boolean
    done: Promise<void>
}

export const migrationTrialNote = 'Saved by the migration check before a trial run'

export class NotFound extends Error {
    readonly statusCode = 404
}

export const createSnapshotService = (
    store: Store,
    keepAutoSnapshots: () => number,
    instantRestoreMiB: () => number,
) => {
    const running = new Map<string, Running>()
    const busy = new Set<string>()
    const preparing = new Map<string, {
        cancelled: boolean
        done: Promise<void>
    }>()
    store.markInterrupted()

    const view = (operation: Operation): OperationView => ({
        ...operation,
        progress: running.get(operation.id)?.progress ?? null,
    })

    const findSnapshot = async (engine: Engine, database: string, id: string): Promise<StateSummary> => {
        const snapshot = (await engine.states.list())
            .find((item) => item.id === id && item.sourceDatabase === database)

        if (snapshot === undefined) {
            throw new NotFound(`Saved state ${id} of ${database} does not exist`)
        }

        return snapshot
    }

    const undoesTrial = async (engine: Engine, snapshot: StateSummary): Promise<boolean> => {
        if (snapshot.note !== migrationTrialNote || snapshot.kind !== 'manual') {
            return false
        }

        const newest = (await engine.states.list())
            .filter((item) => item.sourceDatabase === snapshot.sourceDatabase && item.kind === 'manual')
            .sort((a, b) => b.createdAt.localeCompare(a.createdAt))[0]

        return newest?.id === snapshot.id
    }

    const run = (
        engine: Engine,
        operation: Pick<Operation, 'kind' | 'database' | 'snapshotId'>,
        work: (id: string, state: Running) => Promise<void>,
        undo: (id: string) => Promise<void>,
    ): string => {
        const key = `${engine.config.id}/${operation.database}`

        if (busy.has(key)) {
            throw new SnapshotError(`Another state operation is running on ${operation.database}`)
        }

        const id = randomUUID()
        store.startOperation({
            id,
            connectionId: engine.config.id,
            ...operation,
        })
        busy.add(key)
        const state: Running = {
            progress: {
                step: 'starting',
                table: null,
                done: 0,
                total: 0,
            },
            cancelled: false,
            done: Promise.resolve(),
        }
        running.set(id, state)
        state.done = (async () => {
            try {
                await work(id, state)
                store.updateOperation(id, {
                    state: 'done',
                })
            } catch (error) {
                const message = (error as Error).message

                try {
                    await undo(id)
                    store.updateOperation(id, {
                        state: 'rolled-back',
                        error: message,
                    })
                } catch (undoError) {
                    store.updateOperation(id, {
                        state: 'failed',
                        error: `${message}; rollback failed: ${(undoError as Error).message}`,
                    })
                }
            } finally {
                busy.delete(key)
                running.delete(id)
            }
        })()

        return id
    }

    const taskFor = (id: string, state: Running): StateTask => ({
        journal: (step, detail) => store.updateOperation(id, {
            step,
            detail,
        }),
        progress: (step, table, done, total) => {
            state.progress = {
                step,
                table,
                done,
                total,
            }
        },
        isCancelled: () => state.cancelled,
    })

    const prepare = (engine: Engine, snapshot: StateSummary): void => {
        const key = `${engine.config.id}/${snapshot.id}`
        const limit = instantRestoreMiB() * 1048576

        if (
            engine.states.prepare === undefined
            || snapshot.kind === 'auto'
            || ! snapshot.complete
            || snapshot.instant === true
            || limit === 0
            || snapshot.sizeBytes > limit
            || preparing.has(key)
        ) {
            return
        }

        const entry = {
            cancelled: false,
            done: Promise.resolve(),
        }
        preparing.set(key, entry)
        entry.done = engine.states.prepare(snapshot, () => entry.cancelled)
            .catch(() => undefined)
            .finally(() => preparing.delete(key))
    }

    const prepareById = async (engine: Engine, snapshotId: string): Promise<void> => {
        const snapshot = (await engine.states.list()).find((item) => item.id === snapshotId)

        if (snapshot !== undefined) {
            prepare(engine, snapshot)
        }
    }

    const stopPreparing = async (engine: Engine, snapshotId: string): Promise<void> => {
        const entry = preparing.get(`${engine.config.id}/${snapshotId}`)

        if (entry !== undefined) {
            entry.cancelled = true
            await entry.done
        }
    }

    const dropBranchStates = async (engine: Engine, database: string, branch: string, keep: string):
        Promise<void> => {
        const stale = (await engine.states.list()).filter((item) => item.kind === 'branch'
            && item.sourceDatabase === database && item.name === branch && item.id !== keep)

        for (const snapshot of stale) {
            await stopPreparing(engine, snapshot.id)
            await engine.states.drop(snapshot)
        }
    }

    const tidyAfterSwitch = (engine: Engine, database: string, drops: Array<[string, string]>, ready: string):
        Promise<void> => (async () => {
        for (const [branch, keep] of drops) {
            await dropBranchStates(engine, database, branch, keep)
        }

        await prepareById(engine, ready)
    })().catch(() => undefined)

    const undoSave = (engine: Engine) => async (id: string) => {
        const storage = store.getOperation(id)?.detail.storageDatabase

        if (typeof storage !== 'string') {
            return
        }

        await engine.states.undoSave(storage)
    }

    const undoRestore = (engine: Engine, database: string) => async (id: string) => {
        const operation = store.getOperation(id)

        if (operation === null || typeof operation.detail.autoDatabase !== 'string' || operation.step === 'done') {
            return
        }

        await engine.states.undoRestore(database, operation.detail)
    }

    const undoDuplicate = (engine: Engine) => async (id: string) => {
        const operation = store.getOperation(id)
        const target = operation?.detail.targetDatabase

        if (typeof target !== 'string' || operation?.step === 'done') {
            return
        }

        await engine.states.undoDuplicate(target)
    }

    const self = {
        overview: async (engine: Engine, database: string): Promise<SnapshotOverview> => {
            const snapshots = (await engine.states.list()).filter((item) => item.sourceDatabase === database)
            const automatic = snapshots.filter((item) => item.kind === 'auto')
            const stale = new Set(automatic.slice(keepAutoSnapshots()).map((item) => item.id))

            for (const snapshot of snapshots) {
                prepare(engine, snapshot)
            }

            return {
                snapshots: snapshots.map((item) => ({
                    ...item,
                    suggestCleanup: stale.has(item.id),
                })),
                branch: store.readBranch(engine.config.id, database),
                databaseSizeBytes: await engine.states.databaseSize(database),
                instantRestoreBytes: engine.states.prepare === undefined ? 0 : instantRestoreMiB() * 1048576,
                totalSizeBytes: snapshots.reduce((sum, item) => sum + item.sizeBytes, 0),
                operations: store.listOperations(engine.config.id, database).map(view),
            }
        },
        duplicate: (
            engine: Engine,
            source: string,
            target: string,
            rules: AnonymizeColumnRule[] | null,
            extra: Pick<AnonymizeReport, 'suspects' | 'missing' | 'kept'> | null = null,
            stateName: string | null = null,
        ): string => {
            assertWritable(engine.config, target)

            return run(engine, {
                kind: rules === null ? 'duplicate' : 'anonymize',
                database: source,
                snapshotId: null,
            }, async (id, state) => {
                const result = await engine.states.duplicate(source, target, rules, taskFor(id, state))
                const report = result === null ? null : {
                    ...result,
                    suspects: extra?.suspects ?? [],
                    missing: extra?.missing ?? [],
                    kept: extra?.kept ?? [],
                }
                const saved = stateName === null ? null : await self.wait(self.save(engine, target, stateName, ''))
                store.updateOperation(id, {
                    detail: {
                        ...store.getOperation(id)?.detail,
                        report,
                        stateSaved: saved === null ? null : saved.state === 'done',
                        stateError: saved?.error ?? null,
                    },
                })
            }, undoDuplicate(engine))
        },
        rename: async (engine: Engine, source: string, target: string, confirmText: string | undefined):
            Promise<void> => {
            assertWritable(engine.config, source)
            assertWritable(engine.config, target)
            assertTypedConfirmation(source, confirmText, `Renaming moves every table of ${source} to ${target}`)
            const key = `${engine.config.id}/${source}`

            if (busy.has(key)) {
                throw new SnapshotError(`Another operation is running on ${source}`)
            }

            busy.add(key)

            try {
                await engine.states.rename(source, target)
            } finally {
                busy.delete(key)
            }
        },
        saveAndWait: async (engine: Engine, database: string, name: string): Promise<OperationView> => {
            const result = await self.wait(self.save(engine, database, name, ''))

            if (result.state !== 'done') {
                throw new SnapshotError(`Saving the state before the import failed: ${result.error ?? result.state}`)
            }

            return result
        },
        saveBeforeTrial: (engine: Engine, database: string): string => self.save(engine, database,
            `Before trying a migration, ${new Date().toISOString().slice(0, 16).replace('T', ' ')} UTC`,
            migrationTrialNote),
        save: (engine: Engine, database: string, name: string, note: string): string => {
            assertWritable(engine.config, database)
            const snapshotId = newSnapshotId()

            return run(engine, {
                kind: 'save',
                database,
                snapshotId,
            }, async (id, state) => {
                await engine.states.save({
                    database,
                    name: name.trim() === '' ? new Date().toISOString() : name.trim(),
                    note,
                    kind: 'manual',
                    id: snapshotId,
                }, taskFor(id, state))
                await prepareById(engine, snapshotId)
            }, undoSave(engine))
        },
        restore: async (
            engine: Engine,
            database: string,
            snapshotId: string,
            confirmText: string | undefined,
            confirmed = false,
        ): Promise<string> => {
            assertWritable(engine.config, database)
            const snapshot = await findSnapshot(engine, database, snapshotId)

            if (! confirmed || ! await undoesTrial(engine, snapshot)) {
                assertTypedConfirmation(database, confirmText, `Restoring replaces all tables of ${database}`)
            }

            const autoId = newSnapshotId()

            return run(engine, {
                kind: 'restore',
                database,
                snapshotId,
            }, async (id, state) => {
                await engine.states.restore({
                    database,
                    snapshot,
                    autoId,
                    autoName: `Before restoring "${snapshot.name}"`,
                    autoKind: 'auto',
                }, taskFor(id, state))
                await prepareById(engine, snapshotId)
            }, undoRestore(engine, database))
        },
        switchBranch: async (
            engine: Engine,
            database: string,
            branch: string,
            from: string | null,
            confirmText: string | undefined,
        ): Promise<BranchSwitch> => {
            assertWritable(engine.config, database)

            if (engine.config.environment !== 'local') {
                throw new AccessError(`Branch states only work on local connections; ${engine.config.label} is `
                    + engine.config.environment)
            }

            const name = branch.trim()

            if (name === '') {
                throw new SnapshotError('Name the branch to switch to')
            }

            const previous = store.readBranch(engine.config.id, database) ?? from
            const result = (action: BranchSwitch['action'], operationId: string | null): BranchSwitch => ({
                branch: name,
                previous,
                action,
                operationId,
            })

            if (previous === name) {
                store.writeBranch(engine.config.id, database, name)

                return result('unchanged', null)
            }

            const target = (await engine.states.list()).find((item) => item.kind === 'branch'
                && item.sourceDatabase === database && item.name === name && item.complete)

            if (target === undefined) {
                if (previous === null) {
                    store.writeBranch(engine.config.id, database, name)

                    return result('recorded', null)
                }

                const snapshotId = newSnapshotId()

                return result('saved', run(engine, {
                    kind: 'save',
                    database,
                    snapshotId,
                }, async (id, state) => {
                    await engine.states.save({
                        database,
                        name: previous,
                        note: '',
                        kind: 'branch',
                        id: snapshotId,
                    }, taskFor(id, state))
                    store.writeBranch(engine.config.id, database, name)
                    await tidyAfterSwitch(engine, database, [[previous, snapshotId]], snapshotId)
                }, undoSave(engine)))
            }

            assertTypedConfirmation(database, confirmText, `Switching to branch ${name} replaces all tables of `
                + database)
            const autoId = newSnapshotId()

            return result('restored', run(engine, {
                kind: 'restore',
                database,
                snapshotId: target.id,
            }, async (id, state) => {
                await engine.states.restore({
                    database,
                    snapshot: target,
                    autoId,
                    autoName: previous ?? `Before switching to ${name}`,
                    autoKind: previous === null ? 'auto' : 'branch',
                }, taskFor(id, state))
                store.writeBranch(engine.config.id, database, name)
                await tidyAfterSwitch(engine, database, previous === null ? [[name, '']] : [[name, ''],
                    [previous, autoId]], autoId)
            }, undoRestore(engine, database)))
        },
        recover: async (engine: Engine, operationId: string): Promise<OperationView> => {
            const operation = store.getOperation(operationId)

            if (operation === null || operation.connectionId !== engine.config.id) {
                throw new NotFound(`Operation ${operationId} does not exist`)
            }

            if (operation.state !== 'interrupted' && operation.state !== 'failed') {
                throw new SnapshotError(`Operation ${operationId} does not need recovery`)
            }

            assertWritable(engine.config, operation.database)

            if (operation.kind === 'save') {
                await undoSave(engine)(operationId)
            } else if (operation.kind === 'restore') {
                await undoRestore(engine, operation.database)(operationId)
            } else {
                await undoDuplicate(engine)(operationId)
            }

            store.updateOperation(operationId, {
                state: 'rolled-back',
            })

            return view(store.getOperation(operationId) as Operation)
        },
        cancel: (operationId: string): void => {
            const state = running.get(operationId)

            if (state === undefined) {
                throw new NotFound(`Operation ${operationId} is not running`)
            }

            state.cancelled = true
        },
        operation: (operationId: string): OperationView => {
            const operation = store.getOperation(operationId)

            if (operation === null) {
                throw new NotFound(`Operation ${operationId} does not exist`)
            }

            return view(operation)
        },
        preparations: async (): Promise<void> => {
            await Promise.all([...preparing.values()].map((entry) => entry.done))
        },
        wait: async (operationId: string): Promise<OperationView> => {
            await running.get(operationId)?.done

            return view(store.getOperation(operationId) as Operation)
        },
        remove: async (engine: Engine, database: string, snapshotId: string, confirmed: boolean): Promise<void> => {
            assertWritable(engine.config, database)
            const snapshot = await findSnapshot(engine, database, snapshotId)

            if (! confirmed) {
                throw new ConfirmationRequired(`Delete saved state "${snapshot.name}" for good?`, 'click', null)
            }

            await stopPreparing(engine, snapshotId)
            await engine.states.drop(snapshot)
        },
        removeById: async (engine: Engine, snapshotId: string, confirmed: boolean): Promise<void> => {
            const snapshot = (await engine.states.list()).find((item) => item.id === snapshotId)

            if (snapshot === undefined) {
                throw new NotFound(`Saved state ${snapshotId} does not exist`)
            }

            await self.remove(engine, snapshot.sourceDatabase, snapshotId, confirmed)
        },
        compare: async (engine: Engine, database: string, snapshotId: string, againstId: string | null):
            Promise<TableComparison[]> => engine.states.compare(await findSnapshot(engine, database, snapshotId),
            againstId === null ? null : await findSnapshot(engine, database, againstId)),
        compareRows: async (engine: Engine, database: string, snapshotId: string, againstId: string | null,
            table: string, limit: number): Promise<RowDiff> => {
            const snapshot = await findSnapshot(engine, database, snapshotId)
            const against = againstId === null ? null : await findSnapshot(engine, database, againstId)

            return engine.diffRows(snapshot.storageDatabase, against?.storageDatabase ?? database, table, limit)
        },
        sessions: (engine: Engine, database: string): Promise<Session[]> => engine.states.sessions(database),
    }

    return self
}

export type SnapshotService = ReturnType<typeof createSnapshotService>
