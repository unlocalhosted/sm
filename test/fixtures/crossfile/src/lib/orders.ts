import { postJson } from './http';

// two files from the component: through the barrel, then into http.ts
export function placeOrder(cart: unknown) {
  return postJson('/api/orders', cart);
}
