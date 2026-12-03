import { execFileSync } from 'node:child_process'
import { copyFileSync, cpSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import process from 'node:process'
import { build } from 'esbuild'

const root = process.cwd()
const { version } = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'))
const name = `strata-${version}`
const target = join(root, 'dist', 'standalone', name)
const require = createRequire(import.meta.url)
const prebuilds = join(dirname(require.resolve('better-sqlite3/package.json')), 'prebuilds')

rmSync(join(root, 'dist', 'standalone'), {
    recursive: true,
    force: true,
})
mkdirSync(join(target, 'server'), {
    recursive: true,
})

await build({
    entryPoints: {
        main: join(root, 'src', 'main.ts'),
        cli: join(root, 'src', 'cli.ts'),
    },
    outdir: join(target, 'server'),
    outExtension: {
        '.js': '.mjs',
    },
    bundle: true,
    platform: 'node',
    format: 'esm',
    target: 'node24',
    external: ['pg-native', '*.node'],
    banner: {
        js: 'import { createRequire as strataRequire } from \'node:module\';\n'
            + 'import { dirname as strataDirname } from \'node:path\';\n'
            + 'import { fileURLToPath as strataPath } from \'node:url\';\n'
            + 'const require = strataRequire(import.meta.url);\n'
            + 'const __filename = strataPath(import.meta.url);\n'
            + 'const __dirname = strataDirname(__filename);',
    },
    legalComments: 'none',
    logLevel: 'warning',
})

cpSync(prebuilds, join(target, 'server', 'prebuilds'), {
    recursive: true,
})
cpSync(join(root, 'dist', 'ui'), join(target, 'ui'), {
    recursive: true,
})

for (const file of ['connections.example.yaml', 'LICENSE']) {
    copyFileSync(join(root, file), join(target, file))
}

writeFileSync(join(target, 'strata'), '#!/bin/sh\nexec node "$(dirname "$0")/server/cli.mjs" "$@"\n', {
    mode: 0o755,
})
execFileSync('tar', ['-czf', `${name}.tar.gz`, name], {
    cwd: join(root, 'dist', 'standalone'),
})

process.stdout.write(`dist/standalone/${name}.tar.gz\n`)
