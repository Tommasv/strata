import { readFile } from 'node:fs/promises'
import { createInterface } from 'node:readline/promises'
import { Writable } from 'node:stream'
import { parseArgs } from 'node:util'
import { hashPassword } from './auth.js'
import { analyzeMigration, type MigrationReport, type Severity } from './migrationCheck/analyze.js'
import { failed, failsOn, formatReport, readSources } from './migrationCheck/report.js'
import { parseTarget } from './migrationCheck/target.js'
import { statementsOf } from './migrationCheck/tokens.js'

export type Api = (method: 'GET' | 'POST', path: string, body?: unknown) => Promise<unknown>

type Connection = {
    id: string
}

type Snapshot = {
    id: string
    name: string
    kind: string
    createdAt: string
    sizeBytes: number
}

type Operation = {
    state: string
    step: string
    error: string | null
}

export class CliError extends Error {
}

const usage = `Usage: strata <command> [options]

Commands:
  databases                         List databases
  states <database>                 List saved states of a database
  save <database> [name]            Save the current state and wait until it is done
  restore <database> <state>        Restore a state (id or name); needs --confirm <database>
  switch <database> <branch>        Keep the data of the current git branch and switch to the data of
                                    <branch>; needs --confirm <database>
  hook <database>...                Print a git post-checkout hook that runs switch for the databases
  check <database> --baseline       Measure the queries of the database before a migration
  check <database>                  Measure them again and list the ones that got slower, use a worse plan
                                    or fail; exits with 1 when there is one
  migration-check <database> <path>...
                                    Say what every statement of the migrations (SQL files, folders of
                                    them, - for standard input) does to the tables of the database:
                                    instant, rebuild or a copy that blocks writes, with safer forms;
                                    exits with 1 on an error or warning
  migration-check --server <server> <path>...
                                    The same without Strata running and without table sizes, for
                                    a server such as mariadb:10.11 or mysql:8.4
  hash-password                     Read a password and print its hash for the users list

Options:
  -c, --connection <id>             Connection id (default: the first one)
  --confirm <database>              Repeat the database name to confirm a restore
  --note <text>                     Note stored with a saved state
  --from <branch>                   Branch that was checked out before, for switch when Strata does not
                                    know it yet
  --container <name>                Container that runs Strata, for hook (default: strata)
  --queries <file>                  SELECT queries to measure for check --baseline, separated by ;
                                    (- reads them from standard input; default: favourites and history)
  --threshold <ratio>               How many times slower counts as slower for check (default: 1.5)
  --min-ms <ms>                     Smallest slow-down in ms that counts for check (default: 5)
  --fail-on <level>                 error or warning: what fails migration-check (default: warning)
  --json                            Print the migration-check report as JSON
  -h, --help                        Show this help`

const megabytes = (bytes: number): string => `${(bytes / 1024 / 1024).toFixed(1)} MB`

const sleep = (milliseconds: number): Promise<void> => new Promise((resolve) => {
    setTimeout(resolve, milliseconds)
})

const waitFor = async (api: Api, operationId: string, print: (line: string) => void): Promise<Operation> => {
    let lastStep = ''

    for (;;) {
        const operation = await api('GET', `/api/operations/${encodeURIComponent(operationId)}`) as Operation

        if (operation.step !== lastStep) {
            lastStep = operation.step
            print(`  ${operation.step}`)
        }

        if (operation.state !== 'running') {
            return operation
        }

        await sleep(300)
    }
}

export const run = async (argv: string[], api: Api, print: (line: string) => void): Promise<void> => {
    const { values, positionals } = parseArgs({
        args: argv,
        allowPositionals: true,
        options: {
            connection: {
                type: 'string',
                short: 'c',
            },
            confirm: {
                type: 'string',
            },
            note: {
                type: 'string',
            },
            container: {
                type: 'string',
            },
            from: {
                type: 'string',
            },
            baseline: {
                type: 'boolean',
            },
            queries: {
                type: 'string',
            },
            threshold: {
                type: 'string',
            },
            'min-ms': {
                type: 'string',
            },
            server: {
                type: 'string',
            },
            'fail-on': {
                type: 'string',
            },
            json: {
                type: 'boolean',
            },
            help: {
                type: 'boolean',
                short: 'h',
            },
        },
    })
    const [command, database, argument] = positionals

    if (values.help === true || command === undefined) {
        print(usage)

        return
    }

    if (command === 'hook') {
        if (database === undefined) {
            throw new CliError('Name the databases the hook switches')
        }

        print(hookScript(positionals.slice(1), values.container ?? 'strata', values.connection ?? null))

        return
    }

    if (command === 'migration-check' && values.server !== undefined) {
        const failOn = failsOn(values['fail-on'])
        const sources = await readSources(positionals.slice(1), () => readQueries('-'))

        if (sources.length === 0) {
            throw new CliError('Name the migration files or folders to check, or - for standard input')
        }

        report(await analyzeMigration(sources.flatMap((source) => statementsOf(source.sql, source.file)), {
            target: parseTarget(values.server),
            source: 'given',
            database: null,
            lookup: async () => null,
            indexUse: async () => null,
        }), values.json === true, failOn, print)

        return
    }

    const connections = await api('GET', '/api/connections') as Connection[]
    const connection = values.connection ?? connections[0]?.id

    if (connections.length === 0) {
        throw new CliError('Strata has no connections yet: add a server in Settings (the gear in the top bar) '
            + 'or in the connections file')
    }

    if (connection === undefined || ! connections.some((item) => item.id === connection)) {
        throw new CliError(`Unknown connection ${connection ?? ''}; available: ${connections.map((item) => item.id)
            .join(', ')}`)
    }

    const root = `/api/c/${encodeURIComponent(connection)}`

    if (command === 'databases') {
        const databases = await api('GET', `${root}/databases`) as Array<{
            name: string
            tables: number
            sizeBytes: number
            system: boolean
        }>

        for (const item of databases.filter((entry) => ! entry.system)) {
            print(`${item.name.padEnd(40)} ${String(item.tables).padStart(5)} tables  ${megabytes(item.sizeBytes)}`)
        }

        return
    }

    if (database === undefined) {
        throw new CliError(`Missing database\n\n${usage}`)
    }

    const base = `${root}/db/${encodeURIComponent(database)}`
    const listStates = async (): Promise<Snapshot[]> =>
        ((await api('GET', `${base}/snapshots`)) as {
            snapshots: Snapshot[]
        }).snapshots

    if (command === 'states') {
        const states = await listStates()

        if (states.length === 0) {
            print(`No saved states of ${database}`)
        }

        for (const state of states) {
            const size = megabytes(state.sizeBytes).padStart(10)
            print(`${state.id}  ${state.createdAt}  ${state.kind.padEnd(6)} ${size}  ${state.name}`)
        }

        return
    }

    if (command === 'save') {
        const name = argument ?? `Saved from the command line ${new Date().toISOString().slice(0, 16)
            .replace('T', ' ')}`
        print(`Saving ${database} as "${name}"`)
        const response = await api('POST', `${base}/snapshots`, {
            name,
            note: values.note ?? '',
        }) as {
            operationId: string
        }
        const result = await waitFor(api, response.operationId, print)

        if (result.state !== 'done') {
            throw new CliError(`Saving failed: ${result.error ?? result.state}`)
        }

        print('Saved')

        return
    }

    if (command === 'restore') {
        if (argument === undefined) {
            throw new CliError('Missing the state to restore (id or name)')
        }

        const states = await listStates()
        const matches = states.filter((state) => state.id === argument || state.name === argument)

        if (matches.length !== 1) {
            throw new CliError(matches.length === 0
                ? `No state ${argument} of ${database}`
                : `More states are named ${argument}; use the id`)
        }

        if (values.confirm !== database) {
            throw new CliError(`Restoring replaces the current data of ${database}; add --confirm ${database}`)
        }

        print(`Restoring ${database} to "${matches[0].name}"`)
        const response = await api('POST', `${base}/snapshots/${encodeURIComponent(matches[0].id)}/restore`, {
            confirmText: values.confirm,
        }) as {
            operationId: string
        }
        const result = await waitFor(api, response.operationId, print)

        if (result.state !== 'done') {
            throw new CliError(`Restoring failed: ${result.error ?? result.state}`)
        }

        print('Restored; the previous data is kept as an automatic state')

        return
    }

    if (command === 'switch') {
        if (argument === undefined) {
            throw new CliError('Missing the branch to switch to')
        }

        if (argument.trim() === '') {
            print('No branch is checked out; nothing to switch')

            return
        }

        const response = await api('POST', `${base}/branch`, {
            branch: argument,
            from: values.from,
            confirmText: values.confirm,
        }) as {
            branch: string
            previous: string | null
            action: 'unchanged' | 'recorded' | 'saved' | 'restored'
            operationId: string | null
        }

        if (response.operationId !== null) {
            print(response.action === 'restored'
                ? `Switching ${database} from branch ${response.previous ?? '(unknown)'} to ${response.branch}`
                : `Keeping the data of branch ${response.previous ?? ''}`)
            const result = await waitFor(api, response.operationId, print)

            if (result.state !== 'done') {
                throw new CliError(`Switching failed: ${result.error ?? result.state}`)
            }
        }

        print({
            unchanged: `${database} is already on branch ${response.branch}`,
            recorded: `${database} is on branch ${response.branch}; its data is kept when you switch to another branch`,
            saved: `${database} keeps its current data on branch ${response.branch}; the data of branch `
                + `${response.previous ?? ''} is saved`,
            restored: `${database} has the data of branch ${response.branch}; the data of branch `
                + `${response.previous ?? '(unknown)'} is saved`,
        }[response.action])

        return
    }

    if (command === 'migration-check') {
        const failOn = failsOn(values['fail-on'])
        const sources = await readSources(positionals.slice(2), () => readQueries('-'))

        if (sources.length === 0) {
            throw new CliError('Name the migration files or folders to check, or - for standard input')
        }

        report(await api('POST', `${base}/migration-check`, {
            sources,
        }) as MigrationReport, values.json === true, failOn, print)

        return
    }

    if (command === 'check') {
        await check(api, base, database, values, print)

        return
    }

    throw new CliError(`Unknown command ${command}\n\n${usage}`)
}

type Measurement = {
    sql: string
    durationMs: number | null
    examinedRows: number | null
    error: string | null
}

type Checked = {
    sql: string
    verdict: string
    ratio: number | null
    planChanges: string[]
    before: Measurement
    after: Measurement
    advice: {
        indexSql: string | null
    } | null
}

type StateBefore = {
    id: string
    name: string
    createdAt: string
} | null

const shortSql = (sql: string): string => {
    const line = sql.replace(/\s+/g, ' ').trim()

    return line.length > 90 ? `${line.slice(0, 89)}…` : line
}

const milliseconds = (value: number | null): string => {
    if (value === null) {
        return '—'
    }

    return value < 1 ? '< 1 ms' : `${value} ms`
}

const readQueries = async (path: string): Promise<string> => {
    if (path !== '-') {
        return readFile(path, 'utf8')
    }

    const chunks: Buffer[] = []

    for await (const chunk of process.stdin) {
        chunks.push(chunk as Buffer)
    }

    return Buffer.concat(chunks).toString('utf8')
}

const check = async (
    api: Api,
    base: string,
    database: string,
    values: {
        baseline?: boolean
        queries?: string
        threshold?: string
        'min-ms'?: string
    },
    print: (line: string) => void,
): Promise<void> => {
    if (values.baseline === true) {
        const response = await api('POST', `${base}/query-check/baseline`, values.queries === undefined
            ? {}
            : {
                queries: [await readQueries(values.queries)],
            }) as {
            baseline: {
                queries: Measurement[]
            }
        }
        const queries = response.baseline.queries
        print(`Measured ${queries.length} ${queries.length === 1 ? 'query' : 'queries'} of ${database}`)

        for (const query of queries) {
            print(`  ${(query.error === null ? milliseconds(query.durationMs) : 'fails').padEnd(9)} `
                + `${shortSql(query.sql)}${query.error === null ? '' : `\n            ${query.error}`}`)
        }

        return
    }

    const response = await api('POST', `${base}/query-check/compare`, {
        threshold: values.threshold === undefined ? undefined : Number(values.threshold),
        minMs: values['min-ms'] === undefined ? undefined : Number(values['min-ms']),
    }) as {
        report: {
            regressions: number
            queries: Checked[]
        }
        stateBefore: StateBefore
    }
    const { report, stateBefore } = response
    const changed = report.queries.filter((query) => query.verdict !== 'same')
    const describe = (query: Checked): string => {
        if (query.verdict === 'broken' || query.verdict === 'failing') {
            return query.after.error ?? ''
        }

        const timing = `${milliseconds(query.before.durationMs)} → ${milliseconds(query.after.durationMs)}`

        return [
            query.verdict === 'slower' || query.verdict === 'faster' ? `${timing} (${query.ratio}×)` : timing,
            ...query.planChanges,
        ].join(', ')
    }

    for (const query of changed) {
        print(`${query.verdict.padEnd(8)} ${describe(query)}\n         ${shortSql(query.sql)}`)

        if (query.advice?.indexSql) {
            print(`         try: ${query.advice.indexSql}`)
        }
    }

    const same = report.queries.length - changed.length
    print(`${report.queries.length} queries of ${database} checked: ${report.regressions} got worse, ${same} `
        + 'unchanged')

    if (report.regressions > 0) {
        const back = stateBefore === null
            ? ''
            : `\nTo go back to "${stateBefore.name}", saved ${stateBefore.createdAt}: strata restore ${database} `
                + `${stateBefore.id} --confirm ${database}`

        throw new CliError(`${report.regressions} ${report.regressions === 1 ? 'query' : 'queries'} of ${database} `
            + `got worse${back}`)
    }
}

const report = (
    result: MigrationReport,
    json: boolean,
    failOn: Severity,
    print: (line: string) => void,
): void => {
    if (json) {
        print(JSON.stringify(result, null, 2))
    } else {
        for (const line of formatReport(result)) {
            print(line)
        }
    }

    if (failed(result, failOn)) {
        throw new CliError(json ? '' : `The migration check found ${result.counts.error} errors and `
            + `${result.counts.warning} warnings`)
    }
}

const shellQuote = (value: string): string => `'${value.replaceAll('\'', '\'\\\'\'')}'`

export const hookScript = (databases: string[], container: string, connection: string | null): string => {
    const options = connection === null ? '' : ` --connection ${shellQuote(connection)}`
    const lines = databases.map((database) => {
        const name = shellQuote(database)
        const failed = shellQuote(`Strata did not switch ${database}`)

        return `docker exec ${shellQuote(container)} strata switch ${name} "$branch" --from "$from"${options}`
            + ` --confirm ${name} || echo ${failed} >&2`
    })

    return [
        '#!/bin/sh',
        '# Switches the Strata database states with the git branch.',
        '[ "$3" = 1 ] || exit 0',
        'branch=$(git branch --show-current)',
        '[ -n "$branch" ] || exit 0',
        'from=$(git rev-parse --abbrev-ref \'@{-1}\' 2>/dev/null)',
        'git show-ref --verify --quiet "refs/heads/$from" || from=\'\'',
        ...lines,
        'exit 0',
    ].join('\n')
}

const httpApi = (origin: string, cookie: string | null): Api => async (method, path, body) => {
    const response = await fetch(`${origin}${path}`, {
        method,
        headers: {
            ...cookie === null ? {} : {
                cookie,
            },
            ...body === undefined ? {} : {
                'content-type': 'application/json',
                'x-strata': '1',
            },
        },
        body: body === undefined ? undefined : JSON.stringify(body),
    })
    const payload = await response.json() as {
        error?: string
        message?: string
    }

    if (! response.ok) {
        throw new CliError(payload.error ?? payload.message ?? `HTTP ${response.status}`)
    }

    return payload
}

type SignInAnswer = {
    error?: string
    level?: 'full' | 'enroll'
    secondFactor?: {
        token: string
        totp: boolean
    }
}

const postJson = async (url: string, body: object): Promise<{
    response: Response
    payload: SignInAnswer
}> => {
    const response = await fetch(url, {
        method: 'POST',
        headers: {
            'content-type': 'application/json',
            'x-strata': '1',
        },
        body: JSON.stringify(body),
    })

    return {
        response,
        payload: await response.json() as SignInAnswer,
    }
}

const sessionOf = (response: Response, payload: SignInAnswer, name: string): string => {
    if (payload.level === 'enroll') {
        throw new CliError(`${name} has to set up a passkey or an authenticator app first; open Strata in a browser`)
    }

    const cookie = response.headers.get('set-cookie')?.split(';')[0] ?? ''

    if (cookie === '') {
        throw new CliError(`Signing in as ${name} failed: Strata did not start a session`)
    }

    return cookie
}

export const signIn = async (
    origin: string,
    env: Record<string, string | undefined> = process.env,
    askCode: (() => Promise<string>) | null = null,
): Promise<string | null> => {
    const name = env.STRATA_USER
    const password = env.STRATA_PASSWORD

    if (name === undefined || name === '' || password === undefined) {
        return null
    }

    const login = await postJson(`${origin}/api/login`, {
        name,
        password,
    })

    if (! login.response.ok) {
        throw new CliError(`Signing in as ${name} failed: ${login.payload.error ?? `HTTP ${login.response.status}`}`)
    }

    const second = login.payload.secondFactor

    if (second === undefined) {
        return sessionOf(login.response, login.payload, name)
    }

    if (! second.totp) {
        throw new CliError(`${name} confirms signing in with a passkey, which works only in a browser; add an `
            + 'authenticator app on the account page to use the command line')
    }

    const code = env.STRATA_TOTP ?? (askCode === null ? '' : await askCode())

    if (code.trim() === '') {
        throw new CliError(`${name} signs in with a second step; set STRATA_TOTP to a code from the authenticator `
            + 'app or to a recovery code')
    }

    const confirmed = await postJson(`${origin}/api/login/second-factor`, {
        token: second.token,
        code,
    })

    if (! confirmed.response.ok) {
        throw new CliError(`Signing in as ${name} failed: ${confirmed.payload.error
            ?? `HTTP ${confirmed.response.status}`}`)
    }

    return sessionOf(confirmed.response, confirmed.payload, name)
}

const askLine = async (label: string, hidden: boolean): Promise<string> => {
    const prompt = createInterface({
        input: process.stdin,
        output: hidden
            ? new Writable({
                write: (_chunk, _encoding, callback) => callback(),
            })
            : process.stderr,
        terminal: true,
    })

    if (hidden) {
        process.stderr.write(label)
    }

    try {
        return await prompt.question(hidden ? '' : label)
    } finally {
        prompt.close()

        if (hidden) {
            process.stderr.write('\n')
        }
    }
}

const readPassword = async (): Promise<string> => {
    if (! process.stdin.isTTY) {
        const chunks: Buffer[] = []

        for await (const chunk of process.stdin) {
            chunks.push(chunk as Buffer)
        }

        return Buffer.concat(chunks).toString('utf8').replace(/\r?\n$/, '')
    }

    return askLine('Password: ', true)
}

const main = async (argv: string[]): Promise<void> => {
    if (argv[0] === 'hash-password') {
        console.log(hashPassword(await readPassword()))

        return
    }

    if (argv[0] === 'migration-check' && argv.some((item) => item === '--server' || item.startsWith('--server='))) {
        await run(argv, async () => {
            throw new CliError('The check with --server works without Strata')
        }, (line) => {
            console.log(line)
        })

        return
    }

    const origin = process.env.STRATA_URL ?? `http://127.0.0.1:${process.env.STRATA_PORT ?? '80'}`
    const askCode = process.stdin.isTTY ? () => askLine('Code from the authenticator app: ', false) : null

    await run(argv, httpApi(origin, await signIn(origin, process.env, askCode)), (line) => {
        console.log(line)
    })
}

if (/cli\.m?js$/.test(process.argv[1] ?? '')) {
    main(process.argv.slice(2)).catch((failure: unknown) => {
        const message = failure instanceof Error ? failure.message : String(failure)

        if (message !== '') {
            console.error(message)
        }

        process.exitCode = 1
    })
}
