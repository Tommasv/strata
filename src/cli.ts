import { createInterface } from 'node:readline/promises'
import { Writable } from 'node:stream'
import { parseArgs } from 'node:util'
import { hashPassword } from './auth.js'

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
  hash-password                     Read a password and print its hash for the users list

Options:
  -c, --connection <id>             Connection id (default: the first one)
  --confirm <database>              Repeat the database name to confirm a restore
  --note <text>                     Note stored with a saved state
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

    const connections = await api('GET', '/api/connections') as Connection[]
    const connection = values.connection ?? connections[0]?.id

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

    throw new CliError(`Unknown command ${command}\n\n${usage}`)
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

const signIn = async (origin: string): Promise<string | null> => {
    const name = process.env.STRATA_USER
    const password = process.env.STRATA_PASSWORD

    if (name === undefined || name === '' || password === undefined) {
        return null
    }

    const response = await fetch(`${origin}/api/login`, {
        method: 'POST',
        headers: {
            'content-type': 'application/json',
            'x-strata': '1',
        },
        body: JSON.stringify({
            name,
            password,
        }),
    })

    if (! response.ok) {
        throw new CliError(`Signing in as ${name} failed: HTTP ${response.status}`)
    }

    return response.headers.get('set-cookie')?.split(';')[0] ?? null
}

const readPassword = async (): Promise<string> => {
    if (! process.stdin.isTTY) {
        const chunks: Buffer[] = []

        for await (const chunk of process.stdin) {
            chunks.push(chunk as Buffer)
        }

        return Buffer.concat(chunks).toString('utf8').replace(/\r?\n$/, '')
    }

    const prompt = createInterface({
        input: process.stdin,
        output: new Writable({
            write: (_chunk, _encoding, callback) => callback(),
        }),
        terminal: true,
    })
    process.stderr.write('Password: ')

    try {
        return await prompt.question('')
    } finally {
        prompt.close()
        process.stderr.write('\n')
    }
}

const main = async (argv: string[]): Promise<void> => {
    if (argv[0] === 'hash-password') {
        console.log(hashPassword(await readPassword()))

        return
    }

    const origin = process.env.STRATA_URL ?? `http://127.0.0.1:${process.env.STRATA_PORT ?? '80'}`

    await run(argv, httpApi(origin, await signIn(origin)), (line) => {
        console.log(line)
    })
}

if (/cli\.m?js$/.test(process.argv[1] ?? '')) {
    main(process.argv.slice(2)).catch((failure: unknown) => {
        console.error(failure instanceof Error ? failure.message : String(failure))
        process.exitCode = 1
    })
}
