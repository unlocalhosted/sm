import { useMutation } from '@tanstack/react-query';
import { Confirm } from './plain';
export function Remove({ id }: { id: number }) {
  const deleteMutation = useMutation({ mutationFn: (n: number) => api.deleteThing(n) });
  return <Confirm onConfirm={() => deleteMutation.mutate(id)}>Sure?</Confirm>;
}
declare const api: any;
