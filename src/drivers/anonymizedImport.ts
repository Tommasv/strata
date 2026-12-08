import type { Readable } from 'node:stream'
import { findSuspects, sampledColumns, type RuleResolver } from './anonymize.js'
import type { AnonymizedImport, Engine } from './engine.js'
import type { ImportProgress } from './types.js'

export const importThenAnonymize = async (
    engine: Engine,
    database: string,
    input: Readable,
    onProgress: (progress: ImportProgress) => void,
    resolve: RuleResolver,
): Promise<AnonymizedImport> => {
    const result = await engine.importSql(database, input, onProgress)
    onProgress({
        bytes: result.bytes,
        table: null,
        tables: result.tables,
        anonymizing: true,
    })
    const columns = await engine.listColumns(database)
    const samples = await engine.sampleColumns(database, sampledColumns(columns))
    const { rules, missing, kept } = resolve(columns, samples)
    const applied = await engine.anonymize(database, rules)

    return {
        ...result,
        anonymized: {
            ...applied,
            suspects: findSuspects(columns, samples, [...rules, ...kept]),
            missing,
            kept,
        },
    }
}
