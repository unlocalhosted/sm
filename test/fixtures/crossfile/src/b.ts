import { ping } from './a';

export async function pong(n: number): Promise<number> {
  return ping(n + 1);
}
