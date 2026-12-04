export function useUserQuery(): { data: { name: string }; isLoading: boolean } {
  return { data: { name: '' }, isLoading: false };
}
export async function post(body: string) {
  return fetch('/save', { method: 'POST', body });
}
export function openModal(options: { content: unknown }) {
  return options;
}
