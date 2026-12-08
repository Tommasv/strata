export const keepRule = 'keep'

export const rulesFileName = 'strata-anonymize.yaml'

export type RuleSource = 'name' | 'data' | 'file' | 'manual'

export type ColumnName = {
    table: string
    column: string
}

export type ColumnRule = ColumnName & {
    rule: string
}

export type SourcedRule = ColumnRule & {
    source: RuleSource
}

export type SuspectColumn = ColumnName & {
    reason: 'name' | 'data'
    matches: number
    sampled: number
}

export type AnonymizeReport = {
    columns: Array<SourcedRule & {
        values: number
        uniqueSuffix: boolean
    }>
    tables: Array<{
        table: string
        rows: number
    }>
    suspects: SuspectColumn[]
    missing: ColumnRule[]
    kept: ColumnName[]
}

export const ruleLabels: Record<string, string> = {
    email: 'E-mail',
    phone: 'Phone',
    firstName: 'First name',
    lastName: 'Last name',
    fullName: 'Full name',
    street: 'Street',
    city: 'City',
    zip: 'Postcode',
    ip: 'IP address',
    birthDate: 'Birth date',
    password: 'Password hash',
    token: 'Token or secret',
    iban: 'IBAN',
    bankAccount: 'Bank account',
    companyId: 'Company ID (IČO)',
    vatId: 'VAT ID (DIČ)',
    clear: 'Empty text',
    keep: 'Keep, not personal',
}

export const sourceLabels: Record<RuleSource, string> = {
    name: 'by name',
    data: 'by data',
    file: 'from file',
    manual: 'added',
}

const yamlKey = (value: string): string => /^[A-Za-z_][\w$-]*$/.test(value) ? value : JSON.stringify(value)

export const rulesFileText = (rules: ColumnRule[], database: string): string => {
    const tables = new Map<string, ColumnRule[]>()

    for (const rule of [...rules].sort((a, b) => a.table.localeCompare(b.table) || a.column.localeCompare(b.column))) {
        tables.set(rule.table, [...tables.get(rule.table) ?? [], rule])
    }

    const lines = [
        `# Strata anonymization rules (made from ${database}). Keep this file in the project repository.`,
        '# Rules: email, phone, firstName, lastName, fullName, street, city, zip, ip, birthDate, password, token,',
        '# iban, bankAccount, companyId, vatId, clear. keep = checked, not personal data.',
        'tables:',
    ]

    for (const [table, items] of tables) {
        lines.push(`  ${yamlKey(table)}:`)

        for (const item of items) {
            lines.push(`    ${yamlKey(item.column)}: ${item.rule}`)
        }
    }

    return `${lines.join('\n')}\n`
}

export const downloadText = (name: string, text: string): void => {
    const url = URL.createObjectURL(new Blob([text], {
        type: 'application/yaml',
    }))
    const link = document.createElement('a')
    link.href = url
    link.download = name
    link.click()
    URL.revokeObjectURL(url)
}

export const count = (value: number): string => value.toLocaleString('en')
