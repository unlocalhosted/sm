// The SQL editor's results panel after a query failed, alone on a page. The panel, the debug mutation (TanStack
// Query), the error check and the app's fetch wrapper are real.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { createRoot } from 'react-dom/client'
// @ts-ignore resolved by the mount
import UtilityTabResults from '@target'

createRoot(document.getElementById('root')!).render(
  <QueryClientProvider client={new QueryClient()}>
    <UtilityTabResults id="snippet-1" />
  </QueryClientProvider>
)
