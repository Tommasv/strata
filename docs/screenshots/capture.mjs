import { execFileSync } from 'node:child_process'
import process from 'node:process'

import { chromium } from 'playwright'

const url = process.env.STRATA_URL ?? 'http://localhost'
const output = process.env.STRATA_IMAGES ?? '/images'
const only = process.env.STRATA_ONLY ?? ''
const root = '/c/local/db/shop'
const viewport = {
    width: 1280,
    height: 800,
}

const browser = await chromium.launch()

const api = async (page, method, path, body) => page.evaluate(async ({ method, path, body }) => {
    const response = await fetch(path, {
        method,
        headers: {
            'Content-Type': 'application/json',
            'X-Strata': '1',
        },
        body: body === undefined ? undefined : JSON.stringify(body),
    })

    return response.json()
}, {
    method,
    path,
    body,
})

const settle = async (page) => {
    await page.waitForLoadState('networkidle')
    await page.waitForTimeout(400)
}

const typeSql = async (page, sql) => {
    await page.locator('.cm-content').first().click()
    await page.keyboard.press('ControlOrMeta+A')
    await page.keyboard.press('Backspace')
    await page.keyboard.insertText(sql)
}

const scrollMain = async (page, top) => {
    await page.evaluate((value) => {
        document.querySelector('main.scroll').scrollTop = value
    }, top)
    await page.waitForTimeout(300)
}

const stills = {
    states: async (page) => {
        await page.goto(`${url}${root}/states`)
        await settle(page)
    },
    compare: async (page) => {
        await page.goto(`${url}${root}/states`)
        await settle(page)
        await page.getByTitle('Compare with the current database or another state').first().click()
        await settle(page)
        await scrollMain(page, 10000)
    },
    browse: async (page) => {
        await page.goto(`${url}${root}/t/customers`)
        await settle(page)
    },
    advisor: async (page) => {
        await page.goto(`${url}${root}/query`)
        await settle(page)
        await typeSql(page, 'SELECT number, amount, due_at FROM invoices\n'
            + 'WHERE YEAR(due_at) = 2024 AND paid_at IS NULL\nORDER BY due_at')
        await page.getByRole('button', {
            name: 'Advise and measure',
        }).click()
        await page.locator('.finding-head').first().waitFor()
        await page.waitForTimeout(800)

        if (! await page.getByText('Try this index').isVisible()) {
            await page.locator('.finding-head').first().click()
        }

        await page.waitForSelector('text=Try this index')
        await settle(page)
        await scrollMain(page, 130)
    },
    relations: async (page) => {
        await page.goto(`${url}${root}/relations`)
        await settle(page)
        await page.waitForTimeout(800)
    },
    'migration-check': async (page) => {
        await page.goto(`${url}${root}/migration-check`)
        await settle(page)
        await typeSql(page, 'ALTER TABLE orders MODIFY status VARCHAR(20) NOT NULL;\n'
            + 'ALTER TABLE invoices ADD COLUMN reminder_count TINYINT UNSIGNED NOT NULL;\n'
            + 'ALTER TABLE customers DROP INDEX customers_email;')
        await page.getByRole('button', {
            name: 'Check',
            exact: true,
        }).click()
        await page.waitForSelector('text=/statements checked/')
        await settle(page)
        await scrollMain(page, 640)
    },
}

for (const [name, open] of Object.entries(stills)) {
    if (only !== '' && ! only.split(',').includes(name)) {
        continue
    }

    for (const scheme of ['light', 'dark']) {
        const context = await browser.newContext({
            viewport,
            deviceScaleFactor: 2,
            colorScheme: scheme,
        })
        const page = await context.newPage()
        await open(page)
        await page.screenshot({
            path: `${output}/${name}-${scheme}.png`,
        })
        await context.close()
        console.log(`${name}-${scheme}.png`)
    }
}

const removeStates = async (page, names) => {
    const overview = await api(page, 'GET', `/api${root}/snapshots`)

    for (const snapshot of overview.snapshots) {
        if (names(snapshot)) {
            await api(page, 'POST', `/api${root}/snapshots/${snapshot.id}/delete`, {
                confirmed: true,
            })
        }
    }
}

const pause = (page, ms) => page.waitForTimeout(ms)

const tab = (page, name) => page.locator('nav.tabs').getByRole('link', {
    name,
    exact: true,
})

const waitForOperation = (page) => page.waitForResponse(async (response) => response.url().includes('/api/operations/')
    && (await response.json()).state !== 'running', {
    timeout: 60000,
})

const animate = async (scheme) => {
    const context = await browser.newContext({
        viewport,
        colorScheme: scheme,
        recordVideo: {
            dir: `/tmp/video-${scheme}`,
            size: viewport,
        },
    })
    const page = await context.newPage()
    const recording = Date.now()
    await page.goto(`${url}${root}/states`)
    await settle(page)
    await removeStates(page, (snapshot) => snapshot.name === 'Before cleanup' || snapshot.kind === 'auto')
    await page.reload()
    await settle(page)
    const started = Date.now()
    const steps = []
    const step = (name) => steps.push(`${name} ${((Date.now() - started) / 1000).toFixed(1)}`)
    await pause(page, 400)

    await page.getByPlaceholder('Name, e.g. before migration 42').pressSequentially('Before cleanup', {
        delay: 30,
    })
    const saved = waitForOperation(page)
    await page.getByRole('button', {
        name: 'Save current state',
    }).click()
    await saved
    await page.waitForSelector('.state-title >> text=Before cleanup')
    step('saved')
    await pause(page, 500)

    await tab(page, 'Query').click()
    await settle(page)
    await typeSql(page, 'DELETE FROM invoices WHERE paid_at IS NOT NULL;')
    await pause(page, 500)
    await page.getByRole('button', {
        name: 'Run',
        exact: true,
    }).click()
    await pause(page, 400)
    await page.locator('.dialog .btn.primary').click()
    await page.waitForSelector('text=/affected/')
    step('deleted')
    await pause(page, 900)

    await tab(page, 'States').click()
    await settle(page)
    await pause(page, 300)
    await page.locator('.state', {
        hasText: 'Before cleanup',
    }).getByRole('button', {
        name: 'Restore',
    }).click()
    await pause(page, 300)
    await page.locator('.dialog input').pressSequentially('shop', {
        delay: 60,
    })
    const restored = waitForOperation(page)
    await page.locator('.dialog .btn.primary').click()
    await restored
    step('restored')
    await pause(page, 700)

    await tab(page, 'Query').click()
    await settle(page)
    await typeSql(page, 'SELECT COUNT(*) AS invoices FROM invoices;')
    await page.getByRole('button', {
        name: 'Run',
        exact: true,
    }).click()
    await page.waitForSelector('text=/^43,?200$/')
    step('counted')
    await pause(page, 1100)
    const offset = (started - recording) / 1000
    const length = (Date.now() - started) / 1000
    console.log(`animation ${scheme}: ${length.toFixed(1)} s (${steps.join(', ')})`)
    const video = page.video()
    await context.close()
    const webm = `/tmp/states-demo-${scheme}.webm`
    await video.saveAs(webm)
    execFileSync('ffmpeg', ['-loglevel', 'error', '-y', '-ss', offset.toFixed(2), '-t', length.toFixed(2), '-i', webm,
        '-vf', 'fps=10,scale=880:-1:flags=lanczos,split[a][b];[a]palettegen=max_colors=64:stats_mode=diff[p];'
            + '[b][p]paletteuse=dither=bayer:bayer_scale=4:diff_mode=rectangle',
        `${output}/states-demo-${scheme}.gif`])
}

if (only === '' || only.split(',').includes('animation')) {
    for (const scheme of ['light', 'dark']) {
        await animate(scheme)
    }
}

await browser.close()
