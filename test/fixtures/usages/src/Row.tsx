import { DeepField } from './fields';

export function Row({ title }: { title: string }) {
  return (
    <li>
      <DeepField label={title} />
    </li>
  );
}
