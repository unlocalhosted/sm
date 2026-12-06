// The delete-issue dialog over a one-row issue list. The dialog, the button, the toast hook, its provider and the
// toasts are real. `onSubmit` is a prop in the app too: there it is the issue store's removeIssue, which sends one
// DELETE and rejects with the response body when the server says no. `remove` below does the same.
import { useState } from 'react'
import { createRoot } from 'react-dom/client'
// @ts-ignore resolved by the mount
import { DeleteIssueModal } from '@target'
// @ts-ignore resolved by the mount
import { ToastContextProvider } from '@repo/web/contexts/toast.context'

function Page() {
  const [open, setOpen] = useState(false)
  const [gone, setGone] = useState(false)
  const remove = async () => {
    const r = await fetch('/api/workspaces/acme/projects/7/issues/12/', { method: 'DELETE' })
    if (!r.ok) throw await r.json()
    setGone(true)
  }
  return (
    <ToastContextProvider>
      <main>
        <h1>Issues</h1>
        <ul>{!gone && <li>PLN-12 Fix login redirect <button onClick={() => setOpen(true)}>Delete</button></li>}</ul>
        <DeleteIssueModal isOpen={open} handleClose={() => setOpen(false)} data={{ project_detail: { identifier: 'PLN' }, sequence_id: 12 }} onSubmit={remove} />
      </main>
    </ToastContextProvider>
  )
}

createRoot(document.getElementById('root')!).render(<Page />)
