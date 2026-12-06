// Stand-ins for what UtilityTabResults imports and this mount does not install: the UI kit, the editor's own state
// (one snippet whose last run failed), flags, the selected organization, and the auth client the fetch wrapper asks
// for a token. The button's `disabled`, the mutation and its request are the app's own.
import { useSyncExternalStore } from 'react'

// ui
export const Button = ({ children, icon, disabled, loading, onClick }: any) => (
  <button type="button" disabled={disabled || loading} onClick={onClick}>{icon}{children}</button>
)
export const AiIconAnimation = ({ loading }: { loading: boolean }) => <svg data-icon="ai" data-loading={loading} width="12" height="12" />

// hooks
export const useStore = () => ({ ui: { setNotification: (n: { message: string }) => { document.getElementById('notice')!.textContent = n.message } } })
export const useLocalStorageQuery = (_key: string, initial: unknown) => [initial, () => {}]
export const useSelectedOrganization = () => ({ slug: 'acme', opt_in_tags: [] as string[] })
export const useSelectedProject = () => ({ ref: 'demo', connectionString: '' })
export const useFlag = () => true

// common
export const useParams = () => ({ slug: 'acme', ref: 'demo' })

// lib/constants
export const IS_PLATFORM = true
export const BASE_PATH = ''

// lib/helpers
export const uuidv4 = () => crypto.randomUUID()
export const tryParseJson = (text: string) => { try { return JSON.parse(text) } catch { return undefined } }

// lib/gotrue: signed out, so the fetch wrapper sends no token
export const auth = { onAuthStateChange: () => {}, getSession: async () => ({ data: { session: null } }) }

// state/sql-editor
const snap = {
  snippets: { 'snippet-1': { splitSizes: [50, 50], snippet: { content: { sql: 'select * form users' } } } },
  results: { 'snippet-1': [{ error: { message: 'syntax error at or near "form"' } }] },
}
export const useSqlEditorStateSnapshot = () => snap as any

// data/database/entity-definitions-query, data/subscriptions/org-subscription-query
export const useEntityDefinitionsQuery = () => ({ data: undefined as any })
export const useOrgSubscriptionQuery = () => ({ data: { plan: { id: 'pro' } } })

// components/interfaces/SQLEditor/SQLEditor: the editor's context, kept as one small store
let editor: { sqlDiff?: unknown; solution?: string } = {}
const listeners = new Set<() => void>()
const set = (patch: object) => { editor = { ...editor, ...patch }; listeners.forEach(l => l()) }
export const useSqlEditor = () => {
  const state = useSyncExternalStore(l => { listeners.add(l); return () => listeners.delete(l) }, () => editor)
  return { sqlDiff: state.sqlDiff, setSqlDiff: (sqlDiff: unknown) => set({ sqlDiff }), setDebugSolution: (solution: string) => set({ solution }), setAiInput: () => {} }
}
