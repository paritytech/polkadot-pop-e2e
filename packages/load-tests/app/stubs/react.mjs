const identity = (value) => value;
export const useEffect = () => {}, useLayoutEffect = () => {}, useState = (value) => [value, () => {}], useRef = (value) => ({ current: value });
export const useCallback = identity, useMemo = (build) => build(), createContext = () => ({}), useContext = () => undefined, useSyncExternalStore = (_subscribe, read) => read();
export default { useEffect, useLayoutEffect, useState, useRef, useCallback, useMemo, createContext, useContext, useSyncExternalStore };
