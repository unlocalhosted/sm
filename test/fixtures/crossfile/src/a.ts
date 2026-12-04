import { pong } from './b';

export async function ping(n: number): Promise<number> {
  return pong(n);
}
