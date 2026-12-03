<script setup lang="ts">
import type { Connection } from '../api'

defineProps<{
    environment: Connection['environment']
}>()

const labels: Record<Connection['environment'], string> = {
    local: 'Local',
    staging: 'Staging',
    production: 'Production',
}
</script>

<template>
    <span class="environment" :class="environment" :title="`${labels[environment]} database`">
        <span class="dot" />{{ labels[environment] }}
    </span>
</template>

<style scoped>
.environment {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    height: 22px;
    padding: 0 9px;
    border-radius: 999px;
    font-size: 11px;
    font-weight: 700;
    letter-spacing: 0.04em;
    text-transform: uppercase;
    white-space: nowrap;
}

.dot {
    width: 7px;
    height: 7px;
    border-radius: 50%;
    background: currentcolor;
}

.local {
    background: var(--success-soft);
    color: var(--success-text);
}

.staging {
    background: var(--warning-soft);
    color: var(--warning-text);
}

.production {
    background: var(--error);
    color: #fff;
}
</style>
