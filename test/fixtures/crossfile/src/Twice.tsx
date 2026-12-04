import { newThing, createLabel } from './api';

// pressing twice posts twice: newThing is a POST in api.ts
export function Add() {
  return <button onClick={async () => { await newThing('a'); }}>Add</button>;
}

// the name says "create"; the function only reads
export function Label() {
  return <button onClick={async () => { await createLabel('a'); }}>Label</button>;
}
