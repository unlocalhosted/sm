import { create } from 'zustand';
export const useDoc = create((set, get) => ({
  status: 'idle',
  doc: null,
  open: async (id: string) => {
    set({ status: 'loading' });
    const res = await fetch(`/api/docs/${id}`);
    const doc = await res.json();
    if (get().status !== "loading") return;
    set({ doc, status: "ready" });
  },
  close: () => set({ status: 'closed', doc: null }),
}));
