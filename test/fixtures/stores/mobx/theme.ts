import { useState } from 'react';

export function useTheme() {
  const [count] = useState(0);
  return { count };
}
