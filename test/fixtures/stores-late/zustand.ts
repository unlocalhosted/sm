import { create } from 'zustand';
export const useDoc = create((set) => ({
  status: 'idle',
  doc: null,
  open: async (id: string) => {
    set({ status: 'loading' });
    const res = await fetch(`/api/docs/${id}`);
    const doc = await res.json();
    set({ doc, status: 'ready' });
  },
  close: () => set({ status: 'closed', doc: null }),
}));
