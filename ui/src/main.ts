import '@fontsource-variable/inter'
import { createApp } from 'vue'
import { createRouter, createWebHistory } from 'vue-router'
import App from './App.vue'
import AccountView from './views/AccountView.vue'
import DatabaseView from './views/DatabaseView.vue'
import CompareView from './views/CompareView.vue'
import HomeView from './views/HomeView.vue'
import LiveView from './views/LiveView.vue'
import LoginView from './views/LoginView.vue'
import QueryView from './views/QueryView.vue'
import RelationsView from './views/RelationsView.vue'
import SearchView from './views/SearchView.vue'
import SettingsView from './views/SettingsView.vue'
import ServerView from './views/ServerView.vue'
import ObjectsView from './views/ObjectsView.vue'
import MigrationView from './views/MigrationView.vue'
import SlowView from './views/SlowView.vue'
import StatesView from './views/StatesView.vue'
import TablesView from './views/TablesView.vue'
import TableView from './views/TableView.vue'
import TransferView from './views/TransferView.vue'
import { loadSession } from './state'
import './style.css'
import './theme'

const router = createRouter({
    history: createWebHistory(),
    routes: [
        {
            path: '/',
            component: HomeView,
        },
        {
            path: '/login',
            component: LoginView,
        },
        {
            path: '/settings',
            component: SettingsView,
        },
        {
            path: '/account',
            component: AccountView,
        },
        {
            path: '/c/:connection',
            component: HomeView,
        },
        {
            path: '/c/:connection/server',
            component: ServerView,
        },
        {
            path: '/c/:connection/db/:database',
            component: DatabaseView,
            children: [
                {
                    path: '',
                    component: TablesView,
                },
                {
                    path: 't/:table',
                    component: TableView,
                },
                {
                    path: 'query',
                    component: QueryView,
                },
                {
                    path: 'states',
                    component: StatesView,
                },
                {
                    path: 'relations',
                    component: RelationsView,
                },
                {
                    path: 'objects',
                    component: ObjectsView,
                },
                {
                    path: 'compare',
                    component: CompareView,
                },
                {
                    path: 'live',
                    component: LiveView,
                },
                {
                    path: 'slow',
                    component: SlowView,
                },
                {
                    path: 'migration-check',
                    component: MigrationView,
                },
                {
                    path: 'search',
                    component: SearchView,
                },
                {
                    path: 'transfer',
                    component: TransferView,
                },
            ],
        },
    ],
})

await loadSession().catch(() => undefined)
createApp(App).use(router).mount('#app')
