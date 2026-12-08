import { atLeast, type ServerTarget, type Version } from './target.js'

export type Algorithm = 'instant' | 'inplace' | 'copy'

export type Lock = 'none' | 'shared' | 'exclusive'

export type Behavior = {
    algorithm: Algorithm
    lock: Lock
    rebuild: boolean
}

export type OperationKind =
    | 'add-column'
    | 'add-column-positioned'
    | 'add-column-virtual'
    | 'add-column-stored'
    | 'add-column-auto-increment'
    | 'drop-column'
    | 'drop-column-indexed'
    | 'rename-column'
    | 'reorder-column'
    | 'varchar-extend-same-bytes'
    | 'varchar-extend-cross-bytes'
    | 'type-change'
    | 'enum-append'
    | 'enum-change'
    | 'make-nullable'
    | 'make-not-null'
    | 'set-default'
    | 'drop-default'
    | 'column-comment'
    | 'column-charset'
    | 'convert-charset'
    | 'add-index'
    | 'add-unique'
    | 'add-fulltext'
    | 'add-spatial'
    | 'drop-index'
    | 'rename-index'
    | 'add-primary-key'
    | 'drop-primary-key'
    | 'add-foreign-key'
    | 'add-foreign-key-unchecked'
    | 'drop-foreign-key'
    | 'add-check'
    | 'drop-check'
    | 'table-option'
    | 'auto-increment'
    | 'rebuild'
    | 'rename-table'
    | 'unknown'

type Step = [Version, Behavior]

type KindRule = {
    mariadb: Step[]
    mysql: Step[]
    probes: string[]
}

const instant: Behavior = {
    algorithm: 'instant',
    lock: 'none',
    rebuild: false,
}

const metadata: Behavior = {
    algorithm: 'inplace',
    lock: 'none',
    rebuild: false,
}

const rebuild: Behavior = {
    algorithm: 'inplace',
    lock: 'none',
    rebuild: true,
}

const copy: Behavior = {
    algorithm: 'copy',
    lock: 'shared',
    rebuild: true,
}

const onlineCopy: Behavior = {
    ...copy,
    lock: 'none',
}

const always = (behavior: Behavior): Step[] => [[[0, 0, 0], behavior]]

const from = (...steps: Array<[string, Behavior]>): Step[] => steps.map(([version, behavior]) => [
    version.split('.').map(Number).concat([0, 0, 0]).slice(0, 3) as Version,
    behavior,
])

const copySince112 = from(['0', copy], ['11.2', onlineCopy])

export const kindRules: Record<OperationKind, KindRule> = {
    'add-column': {
        mariadb: from(['0', rebuild], ['10.3', instant]),
        mysql: from(['0', rebuild], ['8.0.12', instant]),
        probes: ['add-column-nullable', 'add-column-default', 'add-column-not-null-no-default'],
    },
    'add-column-positioned': {
        mariadb: from(['0', rebuild], ['10.4', instant]),
        mysql: from(['0', rebuild], ['8.0.29', instant]),
        probes: ['add-column-after', 'add-column-first'],
    },
    'add-column-virtual': {
        mariadb: from(['0', metadata], ['10.3', instant]),
        mysql: from(['0', metadata], ['8.0.12', instant]),
        probes: ['add-column-virtual'],
    },
    'add-column-stored': {
        mariadb: copySince112,
        mysql: always(copy),
        probes: ['add-column-stored'],
    },
    'add-column-auto-increment': {
        mariadb: always({
            ...rebuild,
            lock: 'shared',
        }),
        mysql: always({
            ...rebuild,
            lock: 'shared',
        }),
        probes: ['add-column-auto-increment'],
    },
    'drop-column': {
        mariadb: from(['0', rebuild], ['10.4', instant]),
        mysql: from(['0', rebuild], ['8.0.29', instant]),
        probes: ['drop-column'],
    },
    'drop-column-indexed': {
        mariadb: from(['0', rebuild], ['10.4', metadata]),
        mysql: always(rebuild),
        probes: ['drop-column-indexed'],
    },
    'rename-column': {
        mariadb: from(['0', metadata], ['10.3', instant]),
        mysql: from(['0', metadata], ['8.0.28', instant]),
        probes: ['rename-column', 'change-rename-column'],
    },
    'reorder-column': {
        mariadb: from(['0', rebuild], ['10.4', instant]),
        mysql: always(rebuild),
        probes: ['reorder-column'],
    },
    'varchar-extend-same-bytes': {
        mariadb: from(['0', metadata], ['10.4', instant]),
        mysql: always(metadata),
        probes: ['varchar-extend-same-bytes'],
    },
    'varchar-extend-cross-bytes': {
        mariadb: copySince112,
        mysql: always(copy),
        probes: ['varchar-extend-cross-bytes'],
    },
    'type-change': {
        mariadb: copySince112,
        mysql: always(copy),
        probes: ['varchar-shrink', 'int-to-bigint', 'int-signedness', 'decimal-widen'],
    },
    'enum-append': {
        mariadb: from(['0', metadata], ['10.3', instant]),
        mysql: from(['0', metadata], ['8.0.12', instant]),
        probes: ['enum-append'],
    },
    'enum-change': {
        mariadb: copySince112,
        mysql: always(copy),
        probes: ['enum-insert'],
    },
    'make-nullable': {
        mariadb: always(rebuild),
        mysql: always(rebuild),
        probes: ['make-nullable'],
    },
    'make-not-null': {
        mariadb: always(rebuild),
        mysql: always(rebuild),
        probes: ['make-not-null'],
    },
    'set-default': {
        mariadb: from(['0', metadata], ['10.3', instant]),
        mysql: from(['0', metadata], ['8.0.12', instant]),
        probes: ['set-default'],
    },
    'drop-default': {
        mariadb: from(['0', metadata], ['10.3', instant]),
        mysql: from(['0', metadata], ['8.0.12', instant]),
        probes: ['drop-default'],
    },
    'column-comment': {
        mariadb: from(['0', metadata], ['10.3', instant]),
        mysql: from(['0', metadata], ['8.0.12', instant]),
        probes: ['column-comment'],
    },
    'column-charset': {
        mariadb: copySince112,
        mysql: always(copy),
        probes: ['column-charset'],
    },
    'convert-charset': {
        mariadb: copySince112,
        mysql: always(copy),
        probes: ['convert-charset'],
    },
    'add-index': {
        mariadb: always(metadata),
        mysql: always(metadata),
        probes: ['add-index'],
    },
    'add-unique': {
        mariadb: always(metadata),
        mysql: always(metadata),
        probes: ['add-unique'],
    },
    'add-fulltext': {
        mariadb: always({
            ...rebuild,
            lock: 'shared',
        }),
        mysql: always({
            ...rebuild,
            lock: 'shared',
        }),
        probes: ['add-fulltext'],
    },
    'add-spatial': {
        mariadb: always({
            ...metadata,
            lock: 'shared',
        }),
        mysql: always({
            ...metadata,
            lock: 'shared',
        }),
        probes: [],
    },
    'drop-index': {
        mariadb: always(metadata),
        mysql: always(metadata),
        probes: ['drop-index'],
    },
    'rename-index': {
        mariadb: from(['0', metadata], ['10.5', instant]),
        mysql: always(metadata),
        probes: ['rename-index'],
    },
    'add-primary-key': {
        mariadb: always(rebuild),
        mysql: always(rebuild),
        probes: ['change-primary-key'],
    },
    'drop-primary-key': {
        mariadb: copySince112,
        mysql: always(copy),
        probes: [],
    },
    'add-foreign-key': {
        mariadb: copySince112,
        mysql: always(copy),
        probes: ['add-foreign-key'],
    },
    'add-foreign-key-unchecked': {
        mariadb: always(metadata),
        mysql: always(metadata),
        probes: ['add-foreign-key-unchecked'],
    },
    'drop-foreign-key': {
        mariadb: from(['0', metadata], ['10.3', instant]),
        mysql: always(metadata),
        probes: ['drop-foreign-key'],
    },
    'add-check': {
        mariadb: copySince112,
        mysql: always(copy),
        probes: ['add-check'],
    },
    'drop-check': {
        mariadb: always(instant),
        mysql: always(instant),
        probes: [],
    },
    'table-option': {
        mariadb: from(['0', metadata], ['10.3', instant]),
        mysql: always(metadata),
        probes: ['table-comment'],
    },
    'auto-increment': {
        mariadb: from(['0', metadata], ['10.3', instant]),
        mysql: always(metadata),
        probes: ['auto-increment'],
    },
    'rebuild': {
        mariadb: always(rebuild),
        mysql: always(rebuild),
        probes: ['force-rebuild', 'row-format'],
    },
    'rename-table': {
        mariadb: always({
            ...instant,
            lock: 'exclusive',
        }),
        mysql: always(instant),
        probes: ['rename-table'],
    },
    'unknown': {
        mariadb: always(copy),
        mysql: always(copy),
        probes: [],
    },
}

export const behaviorOf = (kind: OperationKind, target: ServerTarget): Behavior => {
    const steps = kindRules[kind][target.flavor]

    return steps.filter(([since]) => atLeast(target.version, since)).at(-1)?.[1] ?? steps[0][1]
}

const algorithmRank: Record<Algorithm, number> = {
    instant: 0,
    inplace: 1,
    copy: 2,
}

const lockRank: Record<Lock, number> = {
    none: 0,
    shared: 1,
    exclusive: 2,
}

export const combine = (behaviors: Behavior[]): Behavior => behaviors.reduce((worst, behavior) => ({
    algorithm: algorithmRank[behavior.algorithm] > algorithmRank[worst.algorithm]
        ? behavior.algorithm
        : worst.algorithm,
    lock: lockRank[behavior.lock] > lockRank[worst.lock] ? behavior.lock : worst.lock,
    rebuild: worst.rebuild || behavior.rebuild,
}), instant)

export const algorithmAllowed = (needed: Behavior, algorithm: string): boolean => {
    const asked = algorithm.toLowerCase()

    if (asked === 'default' || asked === 'copy') {
        return true
    }

    if (asked === 'instant') {
        return needed.algorithm === 'instant'
    }

    if (asked === 'nocopy') {
        return needed.algorithm !== 'copy' && ! needed.rebuild
    }

    return needed.algorithm !== 'copy'
}

export const lockAllowed = (needed: Behavior, lock: string): boolean => {
    const asked = lock.toLowerCase()

    return asked === 'default' || asked === 'exclusive' || lockRank[needed.lock] <= lockRank[asked as Lock]
}
