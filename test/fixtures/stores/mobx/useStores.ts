import { createContext, useContext } from 'react';
import { RootStore } from './store';

const StoreContext = createContext(new RootStore());
export function useStores(): RootStore { return useContext(StoreContext); }
