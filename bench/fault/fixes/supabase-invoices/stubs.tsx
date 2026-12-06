// Stand-ins for what InvoicesSettings imports and this mount does not install: the UI kit (@supabase/ui 0.35), the
// store hook, the API address and two helpers of the fetch wrapper. None of them holds the state under test.
import type { ReactNode } from 'react'

// @supabase/ui
export const Button = ({ children, icon, disabled, onClick, htmlType }: any) => (
  <button type={htmlType ?? 'button'} disabled={disabled} onClick={onClick}>{icon}{children}</button>
)
export const Loading = ({ active, children }: { active: boolean; children: ReactNode }) => <div className={active ? 'sbui-loading' : ''}>{children}</div>
export const Typography = { Text: ({ children }: any) => <span>{children}</span> }
const icon = (name: string) => () => <svg data-icon={name} width="14" height="14" />
export const IconFileText = icon('file-text')
export const IconDownload = icon('download')
export const IconChevronLeft = icon('chevron-left')
export const IconChevronRight = icon('chevron-right')

// hooks
export const useStore = () => ({ ui: { setNotification: (n: { message: string }) => { document.getElementById('notice')!.textContent = n.message } } })

// lib/constants
export const API_URL = 'http://api.sm-fault.test/platform'

// lib/helpers
export const uuidv4 = () => crypto.randomUUID()
export const tryParseJson = (text: string) => { try { return JSON.parse(text) } catch { return undefined } }
export const getParameterByName = () => null
