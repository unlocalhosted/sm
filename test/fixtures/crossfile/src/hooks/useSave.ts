import { useCallback } from 'react';
import { postJson } from '../lib';

// a hook hands back the function that makes the request
export function useSave() {
  const save = useCallback(async (body: unknown) => {
    await postJson('/api/save', body);
  }, []);
  const saveQuietly = useCallback(async (body: unknown) => {
    try {
      await postJson('/api/save', body);
    } catch {
      // shown elsewhere
    }
  }, []);
  return { save, saveQuietly };
}
