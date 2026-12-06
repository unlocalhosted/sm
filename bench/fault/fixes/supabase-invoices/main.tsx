// The organization's invoices tab, alone on a page. The component, its table and the app's fetch wrapper are real.
import { createRoot } from 'react-dom/client'
// @ts-ignore resolved by the mount
import InvoicesSettings from '@target'

createRoot(document.getElementById('root')!).render(<InvoicesSettings organization={{ stripe_customer_id: 'cus_demo' }} />)
