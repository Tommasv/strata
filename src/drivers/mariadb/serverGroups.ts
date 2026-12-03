type Rule = [string, string[]]

const variableRules: Rule[] = [
    ['Server', ['version', 'hostname', 'license', 'protocol_version', 'system_versioning', 'server_uid', 'read_only']],
    ['Connections and threads', ['max_connections', 'max_user_connections', 'max_connect_errors', 'back_log',
        'thread_', 'extra_', 'connect_timeout', 'wait_timeout', 'interactive_timeout', 'net_', 'bind_address',
        '=port', '=socket', 'skip_networking', 'skip_name_resolve', 'proxy_protocol', 'tcp_', 'idle_',
        'max_password_errors', 'max_delayed_threads', 'max_insert_delayed_threads', 'session_track_',
        'max_session_mem_used']],
    ['InnoDB', ['innodb_', 'have_innodb']],
    ['Memory and caches', ['key_', 'join_buffer', 'sort_buffer', 'read_buffer', 'read_rnd_buffer', 'tmp_table_size',
        'tmp_memory_table_size', 'tmp_disk_table_size', 'max_heap_table_size', 'max_allowed_packet',
        'table_open_cache', 'table_definition_cache', 'large_', 'bulk_insert_buffer', 'transaction_alloc',
        'transaction_prealloc', 'range_alloc', 'stored_program_cache', 'host_cache_size', 'metadata_locks_cache',
        'max_tmp_tables', 'query_alloc', 'query_prealloc', 'preload_buffer_size', 'locked_in_memory',
        'max_prepared_stmt_count', 'max_digest_length', 'metadata_locks_hash_instances']],
    ['Query cache', ['query_cache_', 'have_query_cache']],
    ['Replication and binary log', ['log_bin', 'binlog_', 'sync_binlog', 'max_binlog', 'expire_logs', 'server_id',
        'gtid_', 'relay_', 'slave_', 'replicate_', 'master_', 'rpl_', 'report_', 'wsrep', 'log_slave', 'sql_log_bin',
        'max_relay_log_size', 'read_binlog_speed_limit', 'sync_master_info', 'sync_relay_log']],
    ['Logging', ['log_', 'general_log', 'slow_', 'long_query_time', 'min_examined_row_limit', '=log', 'sql_log_',
        'debug', 'note_verbosity', 'progress_report_time', 'userstat']],
    ['Character sets', ['character_set', 'collation_', 'lc_']],
    ['Security', ['ssl_', 'tls_', 'have_ssl', 'have_openssl', 'secure_', 'require_secure_transport', 'password_',
        'strict_password', 'default_password', 'disconnect_on_expired', 'old_passwords', 'encrypt', 'aria_encrypt',
        'file_key', 'local_infile', 'automatic_sp_privileges', 'allow_suspicious_udfs', 'skip_grant_tables',
        'skip_show_database']],
    ['Optimizer', ['optimizer_', 'join_cache', 'eq_range', 'max_join_size', 'max_seeks', 'max_sort_length',
        'max_length_for_sort', 'in_predicate', 'expensive_subquery', 'use_stat_tables', 'histogram_', 'analyze_',
        'rowid_merge', 'mrr_', 'max_recursive', 'cte_', 'div_precision', 'max_rowid_filter_size',
        'standard_compliant_cte']],
    ['Performance schema', ['performance_schema']],
    ['Storage engines', ['aria_', 'myisam_', 'concurrent_insert', 'delay_key_write', 'delayed_', 'low_priority',
        'ft_', 'default_storage_engine', 'default_tmp_storage_engine', 'enforce_storage_engine', 'storage_engine',
        'have_', 'rocksdb_', 's3_', 'spider_', 'mroonga_', 'column_compression', 'ignore_builtin_innodb',
        'keep_files_on_create', 'skip_external_locking', 'sync_frm', '=flush', 'flush_time']],
    ['Files and startup', ['datadir', 'basedir', 'tmpdir', 'plugin_', 'pid_file', 'open_files_limit',
        'lower_case_', 'core_file', 'ignore_db_dirs', 'init_']],
    ['SQL behaviour', ['sql_', 'autocommit', 'time_zone', 'system_time_zone', 'timestamp', 'transaction_', 'tx_',
        'lock_wait_timeout', 'completion_type', 'explicit_defaults', 'old_mode', '=old', 'auto_increment',
        'default_week_format', 'date_format', 'datetime_format', 'time_format', 'max_error_count',
        'max_statement_time', 'group_concat', 'updatable_views', 'big_tables', 'unique_checks', 'foreign_key_checks',
        'event_scheduler', 'deadlock_', 'profiling', 'alter_algorithm', 'old_alter_table', 'check_constraint_checks',
        'default_regex_flags', 'max_sp_recursion_depth', 'max_write_lock_count', 'mysql56_temporal_format']],
]

const statusRules: Rule[] = [
    ['Server', ['uptime', 'memory_used', 'cpu_time', 'busy_time']],
    ['Queries and commands', ['questions', 'queries', 'slow_queries', 'com_', 'executed_', 'prepared_stmt',
        'empty_queries', 'last_query_cost', 'max_statement_time_exceeded']],
    ['Connections and threads', ['threads_', 'connections', 'aborted_', 'max_used_connections', 'connection_errors',
        'threadpool_', 'access_denied', 'slow_launch_threads']],
    ['Traffic', ['bytes_', 'compression']],
    ['InnoDB', ['innodb_']],
    ['Handlers', ['handler_']],
    ['Joins, sorts and temporary tables', ['select_', 'sort_', 'created_tmp', 'rows_', 'subquery_', 'update_scan',
        'delete_scan', 'optimizer_', 'resultset']],
    ['Tables and files', ['open_', 'opened_', 'table_', 'tc_', 'not_flushed', 'syncs']],
    ['Query cache', ['qcache_']],
    ['Storage engines', ['key_', 'aria_', 'delayed_', 'column_compressions', 'column_decompressions']],
    ['Replication and binary log', ['binlog_', 'slave_', 'slaves_', 'master_', 'rpl_', 'wsrep', 'gtid_']],
    ['Security', ['ssl_', 'acl_']],
    ['Performance schema', ['performance_schema']],
    ['Feature usage', ['feature_', 'transactions_']],
]

const matches = (name: string, pattern: string): boolean => pattern.startsWith('=')
    ? name === pattern.slice(1)
    : name.startsWith(pattern)

const grouper = (rules: Rule[]) => {
    const order = [...rules.map(([group]) => group), 'Other']
    const groupOf = (name: string): string => rules.find(([, patterns]) => patterns
        .some((pattern) => matches(name.toLowerCase(), pattern)))?.[0] ?? 'Other'

    return <T extends {
        name: string
    }>(items: T[]): Array<T & {
        group: string
    }> => items
        .map((item) => ({
            ...item,
            group: groupOf(item.name),
        }))
        .sort((a, b) => order.indexOf(a.group) - order.indexOf(b.group) || a.name.localeCompare(b.name))
}

export const groupVariables = grouper(variableRules)

export const groupStatus = grouper(statusRules)

const sources: Record<string, string> = {
    'COMPILE-TIME': 'default',
    AUTO: 'automatic',
    CONFIG: 'config file',
    'COMMAND-LINE': 'command line',
    SQL: 'SET GLOBAL',
    ENVIRONMENT: 'environment',
}

export const variableSource = (origin: string | null): {
    source: string | null
    changed: boolean | null
} => origin === null
    ? {
        source: null,
        changed: null,
    }
    : {
        source: sources[origin] ?? origin.toLowerCase(),
        changed: origin !== 'COMPILE-TIME' && origin !== 'AUTO',
    }
