import vue from '@vitejs/plugin-vue'
import { defineConfig } from 'vite'

export default defineConfig({
    root: 'ui',
    plugins: [vue()],
    build: {
        outDir: '../dist/ui',
        emptyOutDir: true,
        chunkSizeWarningLimit: 1500,
    },
    server: {
        host: '0.0.0.0',
        port: 5173,
        proxy: {
            '/api': 'http://localhost:80',
        },
    },
})
