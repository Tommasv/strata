export type RuleId =
    | 'blocking-copy'
    | 'table-rebuild'
    | 'not-null-without-default'
    | 'not-null-existing-column'
    | 'lossy-type-change'
    | 'drop-column'
    | 'drop-used-index'
    | 'foreign-key'
    | 'rename'
    | 'unique-index'
    | 'repeated-alter'
    | 'unbatched-dml'
    | 'drop-table'
    | 'refused-hint'
    | 'missing-hint'
    | 'unrecognized'

export const ruleTitles: Record<RuleId, string> = {
    'blocking-copy': 'Blocks writes to the table',
    'table-rebuild': 'Long rebuild of the table',
    'not-null-without-default': 'New NOT NULL column without a default',
    'not-null-existing-column': 'Column becomes NOT NULL',
    'lossy-type-change': 'Change can lose data',
    'drop-column': 'Drops a column',
    'drop-used-index': 'Drops an index queries may need',
    'foreign-key': 'Adds a foreign key',
    'rename': 'Renames what the application uses',
    'unique-index': 'Unique index can fail on duplicates',
    'repeated-alter': 'Same table rebuilt more than once',
    'unbatched-dml': 'Changes many rows in one transaction',
    'drop-table': 'Deletes a whole table',
    'refused-hint': 'Server refuses the requested ALGORITHM or LOCK',
    'missing-hint': 'No ALGORITHM to keep it cheap',
    'unrecognized': 'Not understood',
}

export const ruleIds = Object.keys(ruleTitles) as RuleId[]
